#include "protocol.h"

#include <array>
#include <cstdint>

// Keep protocol checks runnable by the target compiler without a device.
template<std::size_t N>
constexpr bool Equal(const std::array<uint8_t, N> &left, const std::array<uint8_t, N> &right)
{
    for (std::size_t i = 0; i < N; ++i) {
        if (left[i] != right[i]) {
            return false;
        }
    }
    return true;
}

constexpr bool CheckClock()
{
    hmt::MediaClock video;
    hmt::MediaClock audio;
    hmt::MediaClock relative;
    return video.FromMicroseconds(10'000'000, 10'012'000) == 10'000'000 &&
        audio.FromNanoseconds(10'002'000'123LL, 10'021'000) == 10'002'000 &&
        video.FromMicroseconds(10'033'333, 10'041'000) == 10'033'333 &&
        relative.FromMicroseconds(100, 10'000'000) == 10'000'000 &&
        relative.FromMicroseconds(33'433, 10'040'000) == 10'033'333 &&
        relative.FromMicroseconds(-1, 10'067'000) == 10'067'000 &&
        relative.FromMicroseconds(0, 10'067'000) == 10'067'001 &&
        relative.FromMicroseconds(100, 20'067'000) == 20'067'000;
}

int main()
{
    constexpr std::array<uint8_t, 20> hello{
        'H', 'M', 'T', '1', 0, 0, 7, 128, 0, 0, 5, 0, 0, 0, 11, 64, 0, 0, 7, 128
    };
    static_assert(Equal(hmt::Hello(1920, 1280, 2880, 1920), hello));
    static_assert(Equal(hmt::Hello(1920, 1280, 2880, 1920, false), hello));
    constexpr std::array<uint8_t, 20> audioHello{
        'H', 'M', 'T', '2', 0, 0, 7, 128, 0, 0, 5, 0, 0, 0, 11, 64, 0, 0, 7, 128
    };
    static_assert(Equal(hmt::Hello(1920, 1280, 2880, 1920, true), audioHello));

    constexpr std::array<uint8_t, 16> frame{0, 0, 0, 2, 0, 0, 0, 3, 1, 2, 3, 4, 5, 6, 7, 8};
    static_assert(Equal(hmt::FrameHeader(2, hmt::KEY | hmt::CONFIG, 0x0102030405060708ULL), frame));
    constexpr std::array<uint8_t, 16> audioFrame{0, 0, 15, 0, 0, 0, 0, 4, 1, 2, 3, 4, 5, 6, 7, 8};
    static_assert(Equal(hmt::FrameHeader(3840, hmt::AUDIO, 0x0102030405060708ULL), audioFrame));
    static_assert(hmt::AUDIO_SAMPLE_RATE == 48000 && hmt::AUDIO_CHANNELS == 2 && hmt::AUDIO_FRAME_BYTES == 4);
    static_assert(hmt::ValidAudioBuffer(0, 65536, 65536));
    static_assert(hmt::ValidAudioBuffer(4, 4, 8));
    static_assert(!hmt::ValidAudioBuffer(0, 65540, 65540));
    static_assert(!hmt::ValidAudioBuffer(0, 3, 4));
    static_assert(!hmt::ValidAudioBuffer(0, 0, 4));
    static_assert(!hmt::ValidAudioBuffer(4, 8, 8));
    static_assert(!hmt::ValidAudioBuffer(-4, 8, 8));
    static_assert(!hmt::ValidAudioBuffer(0, 4, -1));
    static_assert(CheckClock());
}
