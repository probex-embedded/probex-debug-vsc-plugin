// HPM5100EVK / HPM5151, Hart 0. The debugger loads both RAM segments.
// No C runtime or peripheral setup. Keep the first two words easy to inspect.
#include <stdint.h>
static volatile uint32_t previous_tick = UINT32_MAX;
volatile uint32_t counter  __attribute__((section(".counter")))  = 41u;
volatile uint32_t checksum __attribute__((section(".checksum"))) = 0u;
static inline void publish_signals(uint32_t last_tick);
__attribute__((noreturn))
void _start(void)
{
    // Keep pending interrupts from vectoring into the previous application.
    __asm__ volatile ("csrci mstatus, 8" ::: "memory");

    for (;; publish_signals(previous_tick)) {
        counter = counter + 1u;
        checksum = counter ^ 0x55u;
    }
}

volatile uint32_t triangle __attribute__((section(".triangle"))) = 0u;
volatile uint32_t square   __attribute__((section(".square")))   = 0u;

/* RTT protocol on a 32-bit target, one terminal in each direction. */
typedef struct {
    const char *name;
    volatile uint8_t *bytes;
    uint32_t size;
    volatile uint32_t write, read;
    uint32_t flags;
} Channel;

typedef struct {
    char id[16];
    uint32_t up_count, down_count;
    Channel up, down;
} ControlBlock;

_Static_assert(sizeof(ControlBlock) == 72, "Expected 32-bit RTT layout");
static volatile uint8_t up[512] __attribute__((section(".up")));
static volatile uint8_t down[128] __attribute__((section(".down")));
ControlBlock _SEGGER_RTT __attribute__((section(".rtt"))) = {
    "SEGGER RTT", 1, 1,
    {"Terminal", up, sizeof(up), 0, 0, 0},
    {"Terminal", down, sizeof(down), 0, 0, 0}
};

/* One waveform period per 2^20 cycles. Preserve the stack of the suspended firmware. */
static inline __attribute__((always_inline)) void publish_signals(uint32_t last_tick)
{
    uint32_t cycles;
    __asm__ volatile ("rdcycle %0" : "=r"(cycles));
    uint32_t phase = (cycles >> 7) & 8191u;
    triangle = phase < 4096u ? phase : 8191u - phase;
    square = phase < 4096u ? 0u : 4095u;

    /* Never wait for the reader. Reserve one byte for the full/empty distinction. */
    uint32_t w = _SEGGER_RTT.up.write;
    uint32_t room = (_SEGGER_RTT.up.read - w - 1u) & (sizeof(up) - 1u);
    uint32_t r = _SEGGER_RTT.down.read;
    if (r != _SEGGER_RTT.down.write) {
        if (!room) return;
        __asm__ volatile ("fence r,r" ::: "memory");
        up[w] = down[r];
        w = (w + 1u) & (sizeof(up) - 1u);
        __asm__ volatile ("fence r,w" ::: "memory");
        _SEGGER_RTT.down.read = (r + 1u) & (sizeof(down) - 1u);
    } else {
        static const char header[] = "HELLO HPM5151 counter=0x";
        uint32_t tick = cycles >> 26;
        if (tick == last_tick || room < sizeof(header) + 8u) return;
        previous_tick = tick;
        for (unsigned i = 0; i < sizeof(header) - 1u; ++i) {
            up[w] = header[i];
            w = (w + 1u) & (sizeof(up) - 1u);
        }
        uint32_t value = counter;
        for (unsigned i = 0; i < 8; ++i) {
            up[w] = "0123456789ABCDEF"[value >> 28];
            w = (w + 1u) & (sizeof(up) - 1u);
            value <<= 4;
        }
        up[w] = '\n';
        w = (w + 1u) & (sizeof(up) - 1u);
    }
    __asm__ volatile ("fence rw,w" ::: "memory");
    _SEGGER_RTT.up.write = w;
}
