// Run the firmware loop with a synthetic clock and RTT commands.
#define MOTOR_HOST_TEST
#define main simulate
#include "main.c"
#undef main
#include <assert.h>
#include <stdlib.h>
#include <stdio.h>

static int control(void) {
    enum { length=24000 };
    static int baseline[6][length][12];
    static unsigned section, step;
    // Six reference traces followed by all ordered predecessor/target pairs.
    unsigned index=section<6 ? section : ((section-6)/2);
    unsigned mode=section<6 ? section : (section%2 ? index%6 : index/6);
    if (!step) { step=1; return (int)mode; }
    int sample[]={motor_rpm,motor_ia_ma,motor_ib_ma,motor_ic_ma,motor_iq_ma,
        electrical_angle_mdeg,motor_tach_edges,motor_transition_ms,shaft_load_mNm,
        motor_iq_cmd_ma,speed_error_rpm,motor_tick};
    if (section<6 || section%2) {
        for (unsigned i=0;i<sizeof sample/sizeof *sample;i++) {
            int *ref=&baseline[mode][step-1][i];
            if (section<6) *ref=sample[i];
            else assert(*ref==sample[i]);
        }
    }
    if (mode==PHASE_LOSS && step>20000) {
        assert(motor_rpm>1450 && motor_rpm<1550 && motor_ib_ma==0);
        assert(motor_tach_edges>1400);
    }
    if (mode==STALL && step>1) assert(motor_rpm==0);
    if (++step<=length) return -1;
    if (++section==78) { puts("36 transitions passed"); exit(0); }
    step=0;
    return control();
}
int main(void) { return simulate(); }
