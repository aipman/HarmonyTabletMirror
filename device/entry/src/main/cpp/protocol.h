#ifndef HARMONY_TABLET_MIRROR_PROTOCOL_H
#define HARMONY_TABLET_MIRROR_PROTOCOL_H

#include <array>
#include <cstddef>
#include <cstdint>

namespace hmt {

constexpr uint32_t KEY = 1;
constexpr uint32_t CONFIG = 2;

inline void WriteBE(uint8_t *output, std::size_t count, uint64_t value)
{
    while (count > 0) {
        output[--count] = static_cast<uint8_t>(value);
        value >>= 8;
    }
}

inline std::array<uint8_t, 20> Hello(uint32_t width, uint32_t height, uint32_t screenWidth, uint32_t screenHeight)
{
    std::array<uint8_t, 20> header{'H', 'M', 'T', '1'};
    WriteBE(header.data() + 4, 4, width);
    WriteBE(header.data() + 8, 4, height);
    WriteBE(header.data() + 12, 4, screenWidth);
    WriteBE(header.data() + 16, 4, screenHeight);
    return header;
}

inline std::array<uint8_t, 16> FrameHeader(uint32_t size, uint32_t flags, uint64_t pts)
{
    std::array<uint8_t, 16> header{};
    WriteBE(header.data(), 4, size);
    WriteBE(header.data() + 4, 4, flags);
    WriteBE(header.data() + 8, 8, pts);
    return header;
}

} // namespace hmt

#endif
