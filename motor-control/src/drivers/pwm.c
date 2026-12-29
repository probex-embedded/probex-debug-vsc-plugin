// ProbeX · PWM model
#include "motor.h"

// Local variables stand in for memory-mapped registers.
static volatile uint32_t PWM_CTRL;
static volatile uint32_t PWM_PERIOD;
static volatile uint32_t PWM_COMPARE;

static void pwm_set_period(uint32_t ticks)
{
    if (ticks == 0) {
        return;
    }

    PWM_PERIOD = ticks;
    if (PWM_COMPARE > ticks) {
        PWM_COMPARE = ticks;
    }
}

static void pwm_set_duty(uint32_t ticks)
{
    if (ticks > PWM_PERIOD) {
        ticks = PWM_PERIOD;
    }
    PWM_COMPARE = ticks;
}

void pwm_init(void)
{
    PWM_CTRL = 0;
    pwm_set_period(4999);
    pwm_set_duty(1250);
    motor.pwm_on = false;
}

// The register and the cached software flag are written separately.
// Pause at pwm_disable() to compare the two states.
//
//     line 54   PWM enabled, software flag set
//     line 55   PWM disabled, software flag still set
//
// A hardware measurement is needed to verify the actual pin level.

#define PWM_ENABLE   (1u << 0)

void pwm_enable(void)
{
    PWM_CTRL |= PWM_ENABLE;
    motor.pwm_on = true;
}
void pwm_disable(void)
{
    PWM_CTRL &= ~PWM_ENABLE;
    motor.pwm_on = false;
}

bool pwm_is_enabled(void)
{
    return (PWM_CTRL & PWM_ENABLE) != 0;
}
