// ProbeX · Current protection
#include "motor.h"

#define STATUS_DEPTH  8u
#define LIMIT_MIN_A   0.25f
#define LIMIT_MAX_A   5.00f

motor_t motor;

typedef struct {
    uint32_t cycle;
    float peak;
    float limit;
    uint32_t fault;
} motor_status_t;

static motor_status_t history[STATUS_DEPTH];
static uint32_t cycle_count;
static unsigned head;

static float clamp_limit(float value)
{
    if (value < LIMIT_MIN_A) {
        return LIMIT_MIN_A;
    }
    if (value > LIMIT_MAX_A) {
        return LIMIT_MAX_A;
    }
    return value;
}

static void clear_status(void)
{
    head = 0;
    cycle_count = 0;

    for (unsigned i = 0; i < STATUS_DEPTH; ++i) {
        history[i] = (motor_status_t){0};
    }
}

void motor_init(void)
{
    clear_status();

    motor = (motor_t){
        .i_peak  = 0.0f,
        .i_limit = clamp_limit(3.20f),
        // Fault state is updated by check_current().
        .fault   = FAULT_NONE,
        .pwm_on  = false
    };

    pwm_enable();
}

static void report_status(void)
{
    history[head] = (motor_status_t){
        .cycle = cycle_count,
        .peak  = motor.i_peak,
        .limit = motor.i_limit,
        .fault = motor.fault
    };

    head = (head + 1u) % STATUS_DEPTH;
    ++cycle_count;
}

static uint16_t read_current(const adc_buf_t *buf, unsigned index)
{
    return buf->sample[index][ADC_CURRENT];
}

static uint16_t adc_max(const adc_buf_t *buf)
{
    uint16_t max = 0;

    for (unsigned i = 0; i < ADC_SAMPLES; ++i) {
        uint16_t sample = read_current(buf, i);
        if (sample > max) {
            max = sample;
        }
    }

    return max;
}

// The reference channel belongs to the same acquisition window.
// It is shown alongside the measured signal in the scope.
float motor_reference_peak(void)
{
    uint16_t max = 0;
    for (unsigned i = 0; i < ADC_SAMPLES; ++i) {
        uint16_t ref = adc_buf.sample[i][ADC_REFERENCE];
        if (ref > max) {
            max = ref;
        }
    }
    return (float)max * 0.00125f;
}

// A peak above the limit requests PWM shutdown.
// The captured fault is reproducible from the input in main.c.
//
//   Channel      ADC counts     Current
//   measured           3072      3.84 A
//   reference          1920      2.40 A
//
// Compare the two signals at 12.80 ms in ProbeX.
// The decision uses the measured peak, independent of the reference.

// Convert a raw ADC sample to amperes.
// Calibration uses the board-specific shunt and amplifier gain.

#define ADC_GAIN_A   0.00125f

static void check_current(const adc_buf_t *buf)
{
    uint16_t raw_peak = adc_max(buf);
    float i_peak = raw_peak * ADC_GAIN_A;
    float i_limit = motor.i_limit;

    motor.i_peak = i_peak;

    // Overcurrent protection
    if (i_peak > i_limit) {
        motor.fault = FAULT_OVERCURRENT;
        pwm_disable();
        return;
    }

    motor.fault = FAULT_NONE;
}
void motor_update(void)
{
    check_current(&adc_buf);
    report_status();
}
