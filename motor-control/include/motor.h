// ProbeX motor-control sample. The VS Code adapter simulates the target.
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define ADC_CHANNELS     2u
#define ADC_SAMPLES      8u
#define ADC_CURRENT      0u
#define ADC_REFERENCE    1u
#define FAULT_NONE       0u
#define FAULT_OVERCURRENT 1u

typedef struct {
    uint16_t sample[ADC_SAMPLES][ADC_CHANNELS];
} adc_buf_t;

typedef struct {
    float i_peak;
    float i_limit;
    uint32_t fault;
    bool pwm_on;
} motor_t;

extern adc_buf_t adc_buf;
extern motor_t motor;

void motor_init(void);
void motor_update(void);
void pwm_init(void);
void pwm_enable(void);
void pwm_disable(void);
bool pwm_is_enabled(void);
