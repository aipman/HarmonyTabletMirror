#include "protocol.h"

#include <multimedia/player_framework/native_avbuffer.h>
#include <multimedia/player_framework/native_avcapability.h>
#include <multimedia/player_framework/native_avcodec_videoencoder.h>
#include <multimedia/player_framework/native_avformat.h>
#include <multimedia/player_framework/native_avscreen_capture.h>
#include <napi/native_api.h>
#include <native_window/external_window.h>
#include <window_manager/oh_display_manager.h>

#include <arpa/inet.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

constexpr uint16_t STREAM_PORT = 28711;
constexpr int32_t FRAME_RATE = 30;
constexpr std::size_t MAX_PACKET = 8 * 1024 * 1024;
constexpr std::size_t MAX_QUEUED_PACKETS = 12;
constexpr std::size_t MAX_QUEUED_BYTES = 12 * 1024 * 1024;

class Socket {
public:
    explicit Socket(int fd) : fd_(fd) {}
    ~Socket() { Close(); }
    Socket(const Socket &) = delete;
    Socket &operator=(const Socket &) = delete;

    int Get() const { return fd_; }
    void Close()
    {
        if (fd_ >= 0) {
            close(fd_);
            fd_ = -1;
        }
    }

private:
    int fd_;
};

struct Display {
    int32_t width = 0;
    int32_t height = 0;
    NativeDisplayManager_Rotation rotation{};

    bool Read()
    {
        return OH_NativeDisplayManager_GetDefaultDisplayWidth(&width) == DISPLAY_MANAGER_OK &&
            OH_NativeDisplayManager_GetDefaultDisplayHeight(&height) == DISPLAY_MANAGER_OK &&
            OH_NativeDisplayManager_GetDefaultDisplayRotation(&rotation) == DISPLAY_MANAGER_OK &&
            width > 0 && height > 0;
    }

    bool Matches(const Display &other) const
    {
        return width == other.width && height == other.height && rotation == other.rotation;
    }
};

struct Packet {
    uint32_t flags = 0;
    uint64_t pts = 0;
    std::vector<uint8_t> data;
};

class Capture {
public:
    ~Capture()
    {
        Stop();
        if (worker_.joinable()) {
            worker_.join();
        }
    }

    bool Start()
    {
        if (active_) {
            return false;
        }
        if (worker_.joinable()) {
            worker_.join();
        }
        stopping_ = false;
        active_ = true;
        SetStatus("正在启动 USB 投屏监听");
        worker_ = std::thread([this] {
            Run();
            Cleanup();
            active_ = false;
        });
        return true;
    }

    void Stop()
    {
        if (active_) {
            Finish("已停止投屏");
        }
    }

    bool IsActive() const { return active_; }

    std::string Status()
    {
        std::lock_guard lock(mutex_);
        return status_;
    }

private:
    void SetStatus(std::string message)
    {
        std::lock_guard lock(mutex_);
        if (!stopping_) {
            status_ = std::move(message);
        }
    }

    void Finish(std::string reason)
    {
        std::lock_guard lock(mutex_);
        if (!stopping_) {
            status_ = std::move(reason);
            stopping_ = true;
        }
    }

    void Run()
    {
        Socket listener(socket(AF_INET, SOCK_STREAM, 0));
        if (listener.Get() < 0) {
            Finish("无法创建 USB 投屏监听");
            return;
        }
        int enabled = 1;
        setsockopt(listener.Get(), SOL_SOCKET, SO_REUSEADDR, &enabled, sizeof(enabled));
        sockaddr_in address{};
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = htons(STREAM_PORT);
        if (bind(listener.Get(), reinterpret_cast<sockaddr *>(&address), sizeof(address)) != 0 ||
            listen(listener.Get(), 1) != 0) {
            Finish("无法监听 USB 投屏端口 28711");
            return;
        }

        SetStatus("请在 Mac 上点击连接");
        Socket peer(Accept(listener.Get()));
        listener.Close();
        if (peer.Get() < 0 || stopping_) {
            return;
        }

        setsockopt(peer.Get(), IPPROTO_TCP, TCP_NODELAY, &enabled, sizeof(enabled));
        Display display;
        if (!display.Read()) {
            Finish("无法读取设备屏幕尺寸");
            return;
        }
        if (!StartEncoder(display)) {
            return;
        }
        const auto hello = hmt::Hello(width_, height_, display.width, display.height);
        if (!Send(peer.Get(), hello.data(), hello.size())) {
            Finish("USB 视频连接已断开");
            return;
        }

        SetStatus("请在设备上确认系统录屏授权");
        if (StartCapture()) {
            Stream(peer.Get(), display);
        }
    }

    int Accept(int listener)
    {
        const auto deadline = Clock::now() + 90s;
        while (!stopping_ && Clock::now() < deadline) {
            pollfd event{listener, POLLIN, 0};
            if (poll(&event, 1, 100) > 0 && (event.revents & POLLIN)) {
                const int client = accept(listener, nullptr, nullptr);
                if (client >= 0) {
                    return client;
                }
                if (errno != EINTR) {
                    Finish("无法接收 USB 视频连接");
                    return -1;
                }
            }
        }
        Finish("等待电脑连接超时，请重试");
        return -1;
    }

    bool StartEncoder(const Display &display)
    {
        auto *capability = OH_AVCodec_GetCapabilityByCategory(OH_AVCODEC_MIMETYPE_VIDEO_AVC, true, HARDWARE);
        const char *name = capability ? OH_AVCapability_GetName(capability) : nullptr;
        if (!name) {
            Finish("本机未提供 H.264 硬件编码器");
            return false;
        }

        int32_t widthAlignment = 2;
        int32_t heightAlignment = 2;
        OH_AVCapability_GetVideoWidthAlignment(capability, &widthAlignment);
        OH_AVCapability_GetVideoHeightAlignment(capability, &heightAlignment);
        widthAlignment = std::max(2, widthAlignment);
        heightAlignment = std::max(2, heightAlignment);
        const int32_t displayEdge = std::max(display.width, display.height);
        for (const int32_t limit : {1920, 1280, 960}) {
            const int32_t edge = std::min(displayEdge, limit);
            const auto width = static_cast<int32_t>(static_cast<int64_t>(display.width) * edge / displayEdge);
            const auto height = static_cast<int32_t>(static_cast<int64_t>(display.height) * edge / displayEdge);
            width_ = width / widthAlignment * widthAlignment;
            height_ = height / heightAlignment * heightAlignment;
            if (width_ > 0 && height_ > 0 &&
                OH_AVCapability_AreVideoSizeAndFrameRateSupported(capability, width_, height_, FRAME_RATE)) {
                if (ConfigureEncoder(name)) {
                    return true;
                }
                DestroyEncoder();
            }
        }
        Finish("H.264 硬件编码器无法启动 30 FPS Surface 编码");
        return false;
    }

    bool ConfigureEncoder(const char *name)
    {
        encoder_ = OH_VideoEncoder_CreateByName(name);
        if (!encoder_) {
            return false;
        }

        auto *format = OH_AVFormat_Create();
        if (!format) {
            return false;
        }
        OH_AVFormat_SetIntValue(format, OH_MD_KEY_WIDTH, width_);
        OH_AVFormat_SetIntValue(format, OH_MD_KEY_HEIGHT, height_);
        OH_AVFormat_SetDoubleValue(format, OH_MD_KEY_FRAME_RATE, FRAME_RATE);
        OH_AVFormat_SetLongValue(format, OH_MD_KEY_BITRATE, 5'000'000);
        OH_AVFormat_SetIntValue(format, OH_MD_KEY_PROFILE, AVC_PROFILE_BASELINE);
        OH_AVFormat_SetIntValue(format, OH_MD_KEY_PIXEL_FORMAT, AV_PIXEL_FORMAT_SURFACE_FORMAT);
        OH_AVFormat_SetIntValue(format, OH_MD_KEY_I_FRAME_INTERVAL, 1000);
        if (__builtin_available(ohos 18.0, *)) {
            // Supply a few extra frames when the tablet is still, so the desktop decoder can emit its first picture.
            OH_AVFormat_SetIntValue(format, OH_MD_KEY_VIDEO_ENCODER_REPEAT_PREVIOUS_FRAME_AFTER, 50);
            OH_AVFormat_SetIntValue(format, OH_MD_KEY_VIDEO_ENCODER_REPEAT_PREVIOUS_MAX_COUNT, 6);
        }
        const auto result = OH_VideoEncoder_Configure(encoder_, format);
        OH_AVFormat_Destroy(format);
        if (result != AV_ERR_OK) {
            return false;
        }

        const OH_AVCodecCallback callbacks{OnEncoderError, OnEncoderFormat, OnEncoderInput, OnEncoderOutput};
        if (OH_VideoEncoder_RegisterCallback(encoder_, callbacks, this) != AV_ERR_OK ||
            OH_VideoEncoder_GetSurface(encoder_, &surface_) != AV_ERR_OK || !surface_ ||
            OH_VideoEncoder_Prepare(encoder_) != AV_ERR_OK ||
            OH_VideoEncoder_Start(encoder_) != AV_ERR_OK) {
            return false;
        }
        encoderStarted_ = true;
        return true;
    }

    bool StartCapture()
    {
        capture_ = OH_AVScreenCapture_Create();
        if (!capture_) {
            Finish("系统无法创建 AVScreenCapture");
            return false;
        }
        OH_AVScreenCapture_SetErrorCallback(capture_, OnCaptureError, this);
        OH_AVScreenCapture_SetStateCallback(capture_, OnCaptureState, this);

        OH_AVScreenCaptureConfig config{};
        config.captureMode = OH_CAPTURE_HOME_SCREEN;
        config.dataType = OH_ORIGINAL_STREAM;
        config.videoInfo.videoCapInfo.videoFrameWidth = width_;
        config.videoInfo.videoCapInfo.videoFrameHeight = height_;
        config.videoInfo.videoCapInfo.videoSource = OH_VIDEO_SOURCE_SURFACE_RGBA;
        const auto init = OH_AVScreenCapture_Init(capture_, config);
        if (init != AV_SCREEN_CAPTURE_ERR_OK) {
            Finish("AVScreenCapture 初始化失败，错误码 " + std::to_string(init));
            return false;
        }
        OH_AVScreenCapture_SetMicrophoneEnabled(capture_, false);
        OH_AVScreenCapture_SetCanvasRotation(capture_, true);
        const auto start = OH_AVScreenCapture_StartScreenCaptureWithSurface(capture_, surface_);
        if (start != AV_SCREEN_CAPTURE_ERR_OK) {
            Finish("无法开始 Surface 录屏，错误码 " + std::to_string(start));
            return false;
        }
        captureStarted_ = true;
        return true;
    }

    bool Send(int fd, const uint8_t *data, std::size_t size)
    {
        const auto deadline = Clock::now() + 2s;
        while (size > 0 && !stopping_ && Clock::now() < deadline) {
            const ssize_t sent = send(fd, data, size, MSG_DONTWAIT | MSG_NOSIGNAL);
            if (sent > 0) {
                data += sent;
                size -= static_cast<std::size_t>(sent);
                continue;
            }
            if (sent == 0 || (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK)) {
                return false;
            }
            pollfd event{fd, POLLOUT, 0};
            if (poll(&event, 1, 100) > 0 && (event.revents & (POLLHUP | POLLERR | POLLNVAL))) {
                return false;
            }
        }
        return size == 0;
    }

    void Stream(int fd, const Display &display)
    {
        auto nextCheck = Clock::now() + 300ms;
        const auto firstFrameDeadline = Clock::now() + 75s;
        bool firstFrameSent = false;
        while (!stopping_) {
            if (Clock::now() >= nextCheck) {
                Display current;
                if (current.Read() && !display.Matches(current)) {
                    Finish("屏幕方向已变化，请重新连接");
                    return;
                }
                nextCheck = Clock::now() + 300ms;
            }
            if (!firstFrameSent && Clock::now() >= firstFrameDeadline) {
                Finish("未收到录屏画面，请确认授权并重新连接");
                return;
            }

            Packet packet;
            {
                std::lock_guard lock(mutex_);
                if (!queue_.empty()) {
                    packet = std::move(queue_.front());
                    queue_.pop_front();
                    queueBytes_ -= packet.data.size();
                }
            }
            if (!packet.data.empty()) {
                const auto header = hmt::FrameHeader(static_cast<uint32_t>(packet.data.size()), packet.flags, packet.pts);
                if (!Send(fd, header.data(), header.size()) || !Send(fd, packet.data.data(), packet.data.size())) {
                    Finish("USB 视频连接已断开或接收速度过慢");
                    return;
                }
                firstFrameSent = firstFrameSent || (packet.flags & hmt::KEY);
                continue;
            }

            pollfd event{fd, POLLIN, 0};
            if (poll(&event, 1, 8) > 0 && event.revents != 0) {
                Finish("电脑已结束投屏连接");
                return;
            }
        }
    }

    void PushOutput(OH_AVCodec *encoder, uint32_t index, OH_AVBuffer *buffer)
    {
        OH_AVCodecBufferAttr attr{};
        Packet packet;
        std::string error;
        if (!stopping_ && buffer && OH_AVBuffer_GetBufferAttr(buffer, &attr) == AV_ERR_OK &&
            attr.size > 0 && !(attr.flags & AVCODEC_BUFFER_FLAGS_DISCARD)) {
            const auto *data = OH_AVBuffer_GetAddr(buffer);
            const auto capacity = OH_AVBuffer_GetCapacity(buffer);
            if (!data || attr.offset < 0 || attr.offset > capacity || attr.size > capacity - attr.offset ||
                static_cast<std::size_t>(attr.size) > MAX_PACKET) {
                error = "H.264 编码返回无效缓冲区";
            } else if (attr.flags & AVCODEC_BUFFER_FLAGS_INCOMPLETE_FRAME) {
                error = "H.264 编码器未返回完整帧";
            } else {
                packet.flags = ((attr.flags & AVCODEC_BUFFER_FLAGS_SYNC_FRAME) ? hmt::KEY : 0) |
                    ((attr.flags & AVCODEC_BUFFER_FLAGS_CODEC_DATA) ? hmt::CONFIG : 0);
                packet.pts = static_cast<uint64_t>(std::max<int64_t>(0, attr.pts));
                packet.data.assign(data + attr.offset, data + attr.offset + attr.size);
            }
        }
        OH_VideoEncoder_FreeOutputBuffer(encoder, index);
        if (!error.empty()) {
            Finish(error);
            return;
        }
        if (packet.data.empty()) {
            return;
        }

        bool overflow;
        {
            std::lock_guard lock(mutex_);
            overflow = queue_.size() >= MAX_QUEUED_PACKETS || queueBytes_ + packet.data.size() > MAX_QUEUED_BYTES;
            if (!stopping_ && !overflow) {
                queueBytes_ += packet.data.size();
                queue_.push_back(std::move(packet));
            }
        }
        if (overflow) {
            Finish("USB 视频队列已满，请重新连接");
        }
    }

    void DestroyEncoder()
    {
        if (encoder_) {
            if (encoderStarted_) {
                OH_VideoEncoder_Stop(encoder_);
            }
            OH_VideoEncoder_Destroy(encoder_);
            encoder_ = nullptr;
            encoderStarted_ = false;
        }
        if (surface_) {
            OH_NativeWindow_DestroyNativeWindow(surface_);
            surface_ = nullptr;
        }
    }

    void Cleanup()
    {
        if (capture_) {
            if (captureStarted_) {
                OH_AVScreenCapture_StopScreenCapture(capture_);
            }
            OH_AVScreenCapture_Release(capture_);
            capture_ = nullptr;
            captureStarted_ = false;
        }
        DestroyEncoder();
        std::lock_guard lock(mutex_);
        queue_.clear();
        queueBytes_ = 0;
    }

    static void OnEncoderError(OH_AVCodec *, int32_t error, void *context)
    {
        static_cast<Capture *>(context)->Finish("H.264 编码失败，错误码 " + std::to_string(error));
    }

    static void OnEncoderFormat(OH_AVCodec *, OH_AVFormat *, void *) {}
    static void OnEncoderInput(OH_AVCodec *, uint32_t, OH_AVBuffer *, void *) {}

    static void OnEncoderOutput(OH_AVCodec *encoder, uint32_t index, OH_AVBuffer *buffer, void *context)
    {
        static_cast<Capture *>(context)->PushOutput(encoder, index, buffer);
    }

    static void OnCaptureError(OH_AVScreenCapture *, int32_t error, void *context)
    {
        static_cast<Capture *>(context)->Finish("系统录屏失败，错误码 " + std::to_string(error));
    }

    static void OnCaptureState(OH_AVScreenCapture *, OH_AVScreenCaptureStateCode state, void *context)
    {
        auto *session = static_cast<Capture *>(context);
        switch (state) {
            case OH_SCREEN_CAPTURE_STATE_STARTED:
                session->SetStatus("USB 投屏运行中 · H.264 硬件编码");
                break;
            case OH_SCREEN_CAPTURE_STATE_CANCELED:
                session->Finish("录屏授权已取消");
                break;
            case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER:
            case OH_SCREEN_CAPTURE_STATE_INTERRUPTED_BY_OTHER:
            case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_CALL:
            case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER_SWITCHES:
                session->Finish("系统已停止录屏");
                break;
            default:
                break;
        }
    }

    std::mutex mutex_;
    std::thread worker_;
    std::atomic_bool active_{false};
    std::atomic_bool stopping_{true};
    std::string status_ = "等待开始";
    std::deque<Packet> queue_;
    std::size_t queueBytes_ = 0;
    int32_t width_ = 0;
    int32_t height_ = 0;
    OH_AVCodec *encoder_ = nullptr;
    OHNativeWindow *surface_ = nullptr;
    OH_AVScreenCapture *capture_ = nullptr;
    bool encoderStarted_ = false;
    bool captureStarted_ = false;
};

Capture capture;

napi_value Start(napi_env env, napi_callback_info)
{
    napi_value result = nullptr;
    napi_get_boolean(env, capture.Start(), &result);
    return result;
}

napi_value Stop(napi_env env, napi_callback_info)
{
    capture.Stop();
    napi_value result = nullptr;
    napi_get_undefined(env, &result);
    return result;
}

napi_value GetStatus(napi_env env, napi_callback_info)
{
    const auto message = capture.Status();
    napi_value result = nullptr;
    napi_create_string_utf8(env, message.c_str(), message.size(), &result);
    return result;
}

napi_value IsActive(napi_env env, napi_callback_info)
{
    napi_value result = nullptr;
    napi_get_boolean(env, capture.IsActive(), &result);
    return result;
}

napi_value Init(napi_env env, napi_value exports)
{
    const napi_property_descriptor descriptors[] = {
        {"start", nullptr, Start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, Stop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getStatus", nullptr, GetStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"isActive", nullptr, IsActive, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(descriptors) / sizeof(descriptors[0]), descriptors);
    return exports;
}

napi_module module = {1, 0, nullptr, Init, "capture", nullptr, {nullptr, nullptr, nullptr, nullptr}};

} // namespace

extern "C" __attribute__((constructor)) void RegisterCaptureModule()
{
    napi_module_register(&module);
}
