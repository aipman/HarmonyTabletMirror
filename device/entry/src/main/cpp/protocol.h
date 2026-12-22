#ifndef HARMONY_TABLET_MIRROR_PROTOCOL_H
#define HARMONY_TABLET_MIRROR_PROTOCOL_H

#include <array>
#include <cstddef>
#include <cstdint>

namespace hmt {

constexpr uint32_t KEY = 1;
constexpr uint32_t CONFIG = 2;
constexpr uint32_t AUDIO = 4;
constexpr int32_t AUDIO_SAMPLE_RATE = 48'000;
constexpr int32_t AUDIO_CHANNELS = 2;
constexpr int32_t AUDIO_FRAME_BYTES = AUDIO_CHANNELS * 2; // Interleaved signed 16-bit LE.
constexpr int32_t MAX_AUDIO_BYTES = 65'536;

constexpr bool ValidAudioBuffer(int32_t offset, int32_t size, int32_t capacity)
{
    return offset >= 0 && offset <= capacity && size > 0 && size <= capacity - offset &&
        size <= MAX_AUDIO_BYTES && size % AUDIO_FRAME_BYTES == 0;
}

// Both HMT2 streams use device monotonic microseconds. Some encoders report
// session-relative PTS, so map those to the device clock without losing cadence.
class MediaClock {
public:
    constexpr int64_t FromNanoseconds(int64_t sourceNs, int64_t nowUs)
    {
        return FromMicroseconds(sourceNs / 1000, nowUs);
    }

    constexpr int64_t FromMicroseconds(int64_t sourceUs, int64_t nowUs)
    {
        int64_t pts = nowUs;
        if (sourceUs > 0) {
            const int64_t delta = sourceUs - sourceBase_;
            const int64_t elapsed = nowUs - clockBase_;
            if (delta < elapsed - 2'000'000 || delta > elapsed + 100'000) {
                sourceBase_ = sourceUs;
                clockBase_ = nowUs;
            } else {
                pts = clockBase_ + delta;
            }
        }
        // Prevent duplicate or stale PTS after a pause or a clock reset.
        last_ = pts > last_ ? pts : (nowUs > last_ ? nowUs : last_ + 1);
        return last_;
    }

private:
    int64_t sourceBase_ = 0;
    int64_t clockBase_ = 0;
    int64_t last_ = 0;
};

constexpr void WriteBE(uint8_t *output, std::size_t count, uint64_t value)
{
    while (count > 0) {
        output[--count] = static_cast<uint8_t>(value);
        value >>= 8;
    }
}

constexpr std::array<uint8_t, 20> Hello(uint32_t width, uint32_t height, uint32_t screenWidth, uint32_t screenHeight,
    bool audio = false)
{
    std::array<uint8_t, 20> header{'H', 'M', 'T', '1'};
    if (audio) {
        header[3] = '2';
    }
    WriteBE(header.data() + 4, 4, width);
    WriteBE(header.data() + 8, 4, height);
    WriteBE(header.data() + 12, 4, screenWidth);
    WriteBE(header.data() + 16, 4, screenHeight);
    return header;
}

constexpr std::array<uint8_t, 16> FrameHeader(uint32_t size, uint32_t flags, uint64_t pts)
{
    std::array<uint8_t, 16> header{};
    WriteBE(header.data(), 4, size);
    WriteBE(header.data() + 4, 4, flags);
    WriteBE(header.data() + 8, 8, pts);
    return header;
}

} // namespace hmt

#endif
