#include "protocol.h"

#include <array>
#include <cassert>
#include <cstdint>

int main()
{
    const std::array<uint8_t, 20> hello{
        'H', 'M', 'T', '1', 0, 0, 7, 128, 0, 0, 5, 0, 0, 0, 11, 64, 0, 0, 7, 128
    };
    assert(hmt::Hello(1920, 1280, 2880, 1920) == hello);

    const std::array<uint8_t, 16> frame{0, 0, 0, 2, 0, 0, 0, 3, 1, 2, 3, 4, 5, 6, 7, 8};
    assert(hmt::FrameHeader(2, hmt::KEY | hmt::CONFIG, 0x0102030405060708ULL) == frame);
}
