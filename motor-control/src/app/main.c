// ProbeX · Motor control sample
// The recorded event occurs near the end of this ADC window.
#include "motor.h"

adc_buf_t adc_buf;

static const adc_buf_t overcurrent = {
    .sample = {
        { 1312, 1216 },
        { 1456, 1408 },
        { 1616, 1536 },
        { 1728, 1728 },
        { 1840, 1856 },
        { 3072, 1920 },
        { 1920, 1888 },
        { 1760, 1696 }
    }
};

static bool pending;
static uint32_t reports;

static void board_init(void)
{
    reports = 0;
    pending = false;
    pwm_init();
}

static void adc_start(void)
{
    // Replay one sampled window per control cycle.
    adc_buf = overcurrent;
    pending = true;
}

static void adc_init(void)
{
    adc_start();
}

static bool adc_ready(void)
{
    return pending;
}

static void adc_release(void)
{
    pending = false;
}

static void service_rtt(void)
{
    if (pending) {
        return;
    }

    if (motor.fault != FAULT_NONE) {
        ++reports;
    }

    adc_start();
}

// Use F9 on motor_update() to stop on each new window.
// F11 enters the check_current() call in motor_control.c.

int main(void)
{
    board_init();
    adc_init();
    motor_init();

    for (;;) {
        if (adc_ready()) {
            motor_update();
            adc_release();
        }
        service_rtt();
    }
}
