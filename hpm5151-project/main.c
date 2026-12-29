// HPM5100EVK, HPM5151 hart 0. No GPIO, clock or serial configuration.
#include <stdint.h>

// Different layouts exercise rebinding even when the RTT symbol name is unchanged.
#if FLASH_XIP
#define COUNT xip_count
#define WAVE xip_triangle
#define GATE xip_gate
#define BANNER "XIP HPM5151 xip_count=0x"
static volatile uint8_t down[128] = {0};
#else
#define COUNT ram_count
#define WAVE ram_triangle
#define GATE ram_gate
#define BANNER "RAM HPM5151 ram_count=0x"
#endif

volatile uint32_t COUNT = 0;
volatile uint32_t WAVE = 0;
volatile uint32_t GATE = 0;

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
static volatile uint8_t up[512] = {0};
#if !FLASH_XIP
static volatile uint8_t down[256] = {0};
#endif
ControlBlock _SEGGER_RTT = {
    "SEGGER RTT", 1, 1,
    {"Terminal", up, sizeof(up), 0, 0, 0},
    {"Terminal", down, sizeof(down), 0, 0, 0}
};

// The SDK scripts place .data in DLM with its load image in ILM or NOR.
extern uint32_t __data_load_addr__[], __data_start__[], __data_end__[];
int main(void);

__attribute__((section(".start"), naked, noreturn)) void _start(void)
{
    __asm__ volatile ("csrci mstatus, 8\n"
                      "la sp, _stack\n"
                      "tail init_data");
}

__attribute__((noreturn)) void init_data(void)
{
    const uint32_t *src = __data_load_addr__;
    for (volatile uint32_t *p = __data_start__; p < __data_end__; )
        *p++ = *src++;
    __asm__ volatile ("fence rw,rw" ::: "memory");
    main();
    __builtin_unreachable();
}

static void publish(uint32_t cycles);

__attribute__((noinline)) void sample_tick(void)
{
    COUNT = COUNT + 1u;
    uint32_t cycles;
    __asm__ volatile ("rdcycle %0" : "=r"(cycles));
    uint32_t phase = (cycles >> 7) & 8191u;
    WAVE = phase < 4096u ? phase : 8191u - phase;
    GATE = phase < 4096u ? 0u : 4095u;
    publish(cycles);
}

int main(void)
{
    for (;;) sample_tick();
}

// Nonblocking RTT. Echo user input first, otherwise publish a periodic status line.
static void publish(uint32_t cycles)
{
    static uint32_t previous_tick = UINT32_MAX;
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
        static const char header[] = BANNER;
        uint32_t tick = cycles >> 24;
        if (tick == previous_tick || room < sizeof(header) + 8u) return;
        previous_tick = tick;
        for (unsigned i = 0; i < sizeof(header) - 1u; ++i) {
            up[w] = header[i];
            w = (w + 1u) & (sizeof(up) - 1u);
        }
        uint32_t value = COUNT;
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
