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
#include <optional>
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
constexpr std::size_t MAX_AUDIO_PACKETS = 8;

int64_t MonotonicMicros()
{
    return std::chrono::duration_cast<std::chrono::microseconds>(Clock::now().time_since_epoch()).count();
}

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

struct CaptureStatus {
    std::string key;
    std::optional<int32_t> errorCode;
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

    bool Start(bool continuousFrames, bool captureAudio)
    {
        if (active_) {
            return false;
        }
        if (worker_.joinable()) {
            worker_.join();
        }
        captureAudio_ = captureAudio;
        continuousFrames_ = continuousFrames || captureAudio;
        stopping_ = false;
        active_ = true;
        SetStatus("capture_starting");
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
            Finish("capture_stopped");
        }
    }

    bool IsActive() const { return active_; }

    CaptureStatus Status()
    {
        std::lock_guard lock(mutex_);
        return status_;
    }

private:
    void SetStatus(std::string key)
    {
        std::lock_guard lock(mutex_);
        if (!stopping_) {
            status_ = {std::move(key), std::nullopt};
        }
    }

    void Finish(std::string key, std::optional<int32_t> errorCode = std::nullopt)
    {
        std::lock_guard lock(mutex_);
        if (!stopping_) {
            status_ = {std::move(key), errorCode};
            stopping_ = true;
        }
    }

    void Run()
    {
        Socket listener(socket(AF_INET, SOCK_STREAM, 0));
        if (listener.Get() < 0) {
            Finish("capture_listener_failed");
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
            Finish("capture_port_failed");
            return;
        }

        SetStatus("capture_waiting_for_client");
        Socket peer(Accept(listener.Get()));
        listener.Close();
        if (peer.Get() < 0 || stopping_) {
            return;
        }

        setsockopt(peer.Get(), IPPROTO_TCP, TCP_NODELAY, &enabled, sizeof(enabled));
        Display display;
        if (!display.Read()) {
            Finish("capture_dimensions_failed");
            return;
        }
        if (!StartEncoder(display)) {
            return;
        }
        const auto hello = hmt::Hello(width_, height_, display.width, display.height, captureAudio_);
        if (!Send(peer.Get(), hello.data(), hello.size())) {
            Finish("capture_video_disconnected");
            return;
        }

        SetStatus("capture_permission_required");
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
                    Finish("capture_accept_failed");
                    return -1;
                }
            }
        }
        Finish("capture_client_timeout");
        return -1;
    }

    bool StartEncoder(const Display &display)
    {
        auto *capability = OH_AVCodec_GetCapabilityByCategory(OH_AVCODEC_MIMETYPE_VIDEO_AVC, true, HARDWARE);
        const char *name = capability ? OH_AVCapability_GetName(capability) : nullptr;
        if (!name) {
            Finish("capture_no_encoder");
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
        Finish("capture_encoder_start_failed");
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
            // A late media receiver needs a fresh IDR and enough frames for
            // probing even on a static screen. Keep ordinary preview power use unchanged.
            OH_AVFormat_SetIntValue(format, OH_MD_KEY_VIDEO_ENCODER_REPEAT_PREVIOUS_FRAME_AFTER,
                continuousFrames_ ? 34 : 50);
            OH_AVFormat_SetIntValue(format, OH_MD_KEY_VIDEO_ENCODER_REPEAT_PREVIOUS_MAX_COUNT,
                continuousFrames_ ? -1 : 6);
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
            Finish("capture_api_unavailable");
            return false;
        }
        OH_AVScreenCapture_SetErrorCallback(capture_, OnCaptureError, this);
        OH_AVScreenCapture_SetStateCallback(capture_, OnCaptureState, this);

        OH_AVScreenCaptureConfig config{};
        config.captureMode = OH_CAPTURE_HOME_SCREEN;
        config.dataType = OH_ORIGINAL_STREAM;
        if (captureAudio_) {
            config.audioInfo.innerCapInfo = {hmt::AUDIO_SAMPLE_RATE, hmt::AUDIO_CHANNELS, OH_ALL_PLAYBACK};
            const auto callback = OH_AVScreenCapture_SetDataCallback(capture_, OnCaptureData, this);
            if (callback != AV_SCREEN_CAPTURE_ERR_OK) {
                Finish("capture_audio_failed", callback);
                return false;
            }
        }
        config.videoInfo.videoCapInfo.videoFrameWidth = width_;
        config.videoInfo.videoCapInfo.videoFrameHeight = height_;
        config.videoInfo.videoCapInfo.videoSource = OH_VIDEO_SOURCE_SURFACE_RGBA;
        const auto init = OH_AVScreenCapture_Init(capture_, config);
        if (init != AV_SCREEN_CAPTURE_ERR_OK) {
            Finish(captureAudio_ ? "capture_audio_failed" : "capture_initialization_failed", init);
            return false;
        }
        const auto mic = OH_AVScreenCapture_SetMicrophoneEnabled(capture_, false);
        if (captureAudio_ && mic != AV_SCREEN_CAPTURE_ERR_OK) {
            Finish("capture_audio_failed", mic);
            return false;
        }
        OH_AVScreenCapture_SetCanvasRotation(capture_, true);
        const auto start = OH_AVScreenCapture_StartScreenCaptureWithSurface(capture_, surface_);
        if (start != AV_SCREEN_CAPTURE_ERR_OK) {
            Finish(captureAudio_ ? "capture_audio_failed" : "capture_surface_start_failed", start);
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
        auto audioDeadline = Clock::time_point::max();
        bool missingAudio = false;
        while (!stopping_) {
            if (Clock::now() >= nextCheck) {
                Display current;
                if (current.Read() && !display.Matches(current)) {
                    Finish("capture_orientation_changed");
                    return;
                }
                if (captureAudio_ && !missingAudio && Clock::now() >= audioDeadline) {
                    SetStatus("capture_audio_missing");
                    missingAudio = true;
                }
                nextCheck = Clock::now() + 300ms;
            }
            if (!firstFrameSent && Clock::now() >= firstFrameDeadline) {
                Finish("capture_no_frames");
                return;
            }

            Packet packet;
            {
                std::lock_guard lock(mutex_);
                if (!queue_.empty()) {
                    packet = std::move(queue_.front());
                    queue_.pop_front();
                    queueBytes_ -= packet.data.size();
                } else if (firstFrameSent && !audioQueue_.empty()) {
                    packet = std::move(audioQueue_.front());
                    audioQueue_.pop_front();
                }
            }
            if (!packet.data.empty()) {
                const auto header = hmt::FrameHeader(static_cast<uint32_t>(packet.data.size()), packet.flags, packet.pts);
                if (!Send(fd, header.data(), header.size()) || !Send(fd, packet.data.data(), packet.data.size())) {
                    Finish(captureAudio_ && !firstFrameSent ? "capture_audio_disconnected" : "capture_usb_too_slow");
                    return;
                }
                if (!firstFrameSent && (packet.flags & hmt::KEY)) {
                    firstFrameSent = true;
                    if (captureAudio_) {
                        audioDeadline = Clock::now() + 3s;
                        std::lock_guard lock(mutex_);
                        while (!audioQueue_.empty() && audioQueue_.front().pts < packet.pts) {
                            audioQueue_.pop_front();
                        }
                    }
                } else if (packet.flags == hmt::AUDIO) {
                    audioDeadline = Clock::now() + 3s;
                    if (missingAudio) {
                        SetStatus("capture_active_audio");
                        missingAudio = false;
                    }
                }
                continue;
            }

            pollfd event{fd, POLLIN, 0};
            if (poll(&event, 1, 8) > 0 && event.revents != 0) {
                Finish(captureAudio_ && !firstFrameSent ? "capture_audio_disconnected" : "capture_client_disconnected");
                return;
            }
        }
    }

    void PushAudio(OH_AVBuffer *buffer, int64_t timestampNs)
    {
        OH_AVCodecBufferAttr attr{};
        if (stopping_ || !captureAudio_ || !buffer || OH_AVBuffer_GetBufferAttr(buffer, &attr) != AV_ERR_OK ||
            !hmt::ValidAudioBuffer(attr.offset, attr.size, OH_AVBuffer_GetCapacity(buffer)) ||
            (attr.flags & AVCODEC_BUFFER_FLAGS_DISCARD)) {
            return;
        }
        const auto *data = OH_AVBuffer_GetAddr(buffer);
        if (!data) {
            return;
        }
        // AVScreenCapture owns this buffer only for the callback. Copy the
        // valid samples now and leave release to the callback implementation.
        Packet packet;
        packet.flags = hmt::AUDIO;
        packet.data.assign(data + attr.offset, data + attr.offset + attr.size);
        std::lock_guard lock(mutex_);
        if (stopping_) {
            return;
        }
        packet.pts = audioClock_.FromNanoseconds(timestampNs, MonotonicMicros());
        if (audioQueue_.size() >= MAX_AUDIO_PACKETS) {
            audioQueue_.pop_front();
        }
        audioQueue_.push_back(std::move(packet));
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
                error = "capture_encoder_buffer_invalid";
            } else if (attr.flags & AVCODEC_BUFFER_FLAGS_INCOMPLETE_FRAME) {
                error = "capture_encoder_frame_incomplete";
            } else {
                packet.flags = ((attr.flags & AVCODEC_BUFFER_FLAGS_SYNC_FRAME) ? hmt::KEY : 0) |
                    ((attr.flags & AVCODEC_BUFFER_FLAGS_CODEC_DATA) ? hmt::CONFIG : 0);
                if (!captureAudio_) {
                    packet.pts = static_cast<uint64_t>(std::max<int64_t>(0, attr.pts));
                }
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
                // Config-only packets have no presentation time. A combined
                // key/config packet does carry a picture and advances the clock.
                if (captureAudio_ && packet.flags != hmt::CONFIG) {
                    packet.pts = videoClock_.FromMicroseconds(attr.pts, MonotonicMicros());
                }
                queueBytes_ += packet.data.size();
                queue_.push_back(std::move(packet));
            }
        }
        if (overflow) {
            Finish("capture_queue_full");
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
        audioQueue_.clear();
        audioClock_ = {};
        videoClock_ = {};
    }

    static void OnEncoderError(OH_AVCodec *, int32_t error, void *context)
    {
        static_cast<Capture *>(context)->Finish("capture_encoder_failed", error);
    }

    static void OnEncoderFormat(OH_AVCodec *, OH_AVFormat *, void *) {}
    static void OnEncoderInput(OH_AVCodec *, uint32_t, OH_AVBuffer *, void *) {}

    static void OnEncoderOutput(OH_AVCodec *encoder, uint32_t index, OH_AVBuffer *buffer, void *context)
    {
        static_cast<Capture *>(context)->PushOutput(encoder, index, buffer);
    }

    static void OnCaptureError(OH_AVScreenCapture *, int32_t error, void *context)
    {
        auto *session = static_cast<Capture *>(context);
        session->Finish(session->captureAudio_ ? "capture_audio_failed" : "capture_system_failed", error);
    }

    static void OnCaptureData(OH_AVScreenCapture *, OH_AVBuffer *buffer, OH_AVScreenCaptureBufferType type,
        int64_t timestampNs, void *context)
    {
        if (type == OH_SCREEN_CAPTURE_BUFFERTYPE_AUDIO_INNER) {
            static_cast<Capture *>(context)->PushAudio(buffer, timestampNs);
        }
    }

    static void OnCaptureState(OH_AVScreenCapture *, OH_AVScreenCaptureStateCode state, void *context)
    {
        auto *session = static_cast<Capture *>(context);
        switch (state) {
            case OH_SCREEN_CAPTURE_STATE_STARTED:
                session->SetStatus(session->captureAudio_ ? "capture_active_audio" : "capture_active");
                break;
            case OH_SCREEN_CAPTURE_STATE_CANCELED:
                session->Finish("capture_permission_canceled");
                break;
            case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER:
            case OH_SCREEN_CAPTURE_STATE_INTERRUPTED_BY_OTHER:
            case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_CALL:
            case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER_SWITCHES:
                session->Finish("capture_system_stopped");
                break;
            default:
                break;
        }
    }

    std::mutex mutex_;
    std::thread worker_;
    std::atomic_bool active_{false};
    std::atomic_bool stopping_{true};
    CaptureStatus status_{"capture_idle", std::nullopt};
    std::deque<Packet> queue_;
    std::size_t queueBytes_ = 0;
    std::deque<Packet> audioQueue_;
    hmt::MediaClock videoClock_;
    hmt::MediaClock audioClock_;
    int32_t width_ = 0;
    int32_t height_ = 0;
    OH_AVCodec *encoder_ = nullptr;
    OHNativeWindow *surface_ = nullptr;
    OH_AVScreenCapture *capture_ = nullptr;
    bool encoderStarted_ = false;
    bool captureStarted_ = false;
    bool continuousFrames_ = false;
    bool captureAudio_ = false;
};

Capture capture;

napi_value Start(napi_env env, napi_callback_info info)
{
    bool continuousFrames = false;
    bool captureAudio = false;
    size_t argc = 2;
    napi_value args[2]{};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok) {
        if (argc >= 1) {
            napi_get_value_bool(env, args[0], &continuousFrames);
        }
        if (argc >= 2) {
            napi_get_value_bool(env, args[1], &captureAudio);
        }
    }
    napi_value result = nullptr;
    napi_get_boolean(env, capture.Start(continuousFrames, captureAudio), &result);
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
    const auto status = capture.Status();
    napi_value result = nullptr;
    napi_value key = nullptr;
    napi_create_object(env, &result);
    napi_create_string_utf8(env, status.key.c_str(), status.key.size(), &key);
    napi_set_named_property(env, result, "key", key);
    if (status.errorCode) {
        napi_value errorCode = nullptr;
        napi_create_int32(env, *status.errorCode, &errorCode);
        napi_set_named_property(env, result, "errorCode", errorCode);
    }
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
