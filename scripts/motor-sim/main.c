// SPDX-License-Identifier: BSD-3-Clause
// HPM6E80 RAM-only synthetic telemetry. No GPIO, PWM, ADC or power stage.
#include <stdint.h>

volatile int32_t motor_rpm, motor_ref_rpm, motor_ia_ma, motor_ib_ma, motor_ic_ma;
volatile uint32_t motor_tick, motor_tach_edges, motor_transition_ms;
volatile int32_t motor_prior_rpm, motor_ia_cmd_ma, motor_ib_cmd_ma, motor_ic_cmd_ma;
volatile uint32_t speed_loop_enabled=1;
volatile int32_t speed_loop_feedback_rpm, motor_iq_cmd_ma;
volatile int32_t shaft_load_mNm, motor_iq_ma, electrical_angle_mdeg;
volatile int32_t dc_bus_mv, speed_error_rpm, inverter_temp_dC;
volatile uint32_t pole_pairs=4, control_hz=20000;
enum { NORMAL, LOAD_STEP, PHASE_LOSS, HUNTING, STALL, SENSOR_BIAS, STALL_OPEN, STALL_ADC, FROZEN_TELEMETRY };

#ifndef MOTOR_HOST_TEST
typedef struct {
    const char *name;
    volatile uint8_t *data;
    uint32_t size;
    volatile uint32_t wr, rd;
    uint32_t flags;
} Ring;
extern volatile uint8_t up[256], down[64];
struct {
    char id[16];
    uint32_t num_up, num_down;
    Ring tx, rx;
} _SEGGER_RTT = {
    "SEGGER RTT", 1, 1, {"Motor",up,sizeof up,0,0,0}, {"Control",down,sizeof down,0,0,0}
};

extern uint32_t __data_load_addr__[], __data_start__[], __data_end__[];
int main(void);
__attribute__((section(".start"), naked, noreturn)) void _start(void) {
    __asm__ volatile ("csrci mstatus, 8\nla sp, _stack\ntail init_data");
}
__attribute__((noreturn)) void init_data(void) {
    const uint32_t *src=__data_load_addr__;
    for (volatile uint32_t *p=__data_start__; p<__data_end__; ) *p++=*src++;
    __asm__ volatile ("fence rw,rw" ::: "memory");
    main();
    __builtin_unreachable();
}

#endif

// Bhaskara sine approximation, whole turn = 4096.
static int wave(unsigned phase, int amplitude) {
    int x=phase & 2047;
    int q=(x*(2048-x))>>4;
    int y=(16384*q)/(5*262144-4*q);
    return ((phase & 2048) ? -y : y)*amplitude/1024;
}

// No command is different from explicitly restarting the current mode.
#ifndef MOTOR_HOST_TEST
static int control(void) {
    Ring *rx=&_SEGGER_RTT.rx, *tx=&_SEGGER_RTT.tx;
    if (rx->wr==rx->rd) return -1;
    uint8_t c=down[rx->rd];
    down[rx->rd]=0;
    rx->rd=(rx->rd+1)&63;
    if (c<'0' || c>'8') return -1;
    int state=c-'0';
    unsigned w=tx->wr;
    if (((tx->rd-w-1)&255)<7) return -1;
    for (unsigned i=0;i<5;i++) up[w++ & 255]="mode="[i];
    up[w++ & 255]=c;
    up[w++ & 255]='\n';
    __asm__ volatile ("fence rw,w" ::: "memory");
    tx->wr=w&255;
    return state;
}
#else
static int control(void);
#endif

static int limit(int x,int low,int high) {
    return x<low ? low : x>high ? high : x;
}

// Fixed 50 us plant step. HPM6E80 bench measured 500 MHz mcycle.
// Speed in milli-rpm, torque in equivalent mA (Kt=0.1 Nm/A).
// J=0.00015 kg m² gives 0.3183 milli-rpm per mA per step.
int main(void) {
    int speed=1500000, integral=1200000, iq=1200;
    unsigned state=NORMAL, tick=0, angle=0, tach=0, edges=0;
    int frozen_angle=0;
    motor_ref_rpm=1500;
#ifndef MOTOR_HOST_TEST
    unsigned last;
    __asm__ volatile ("rdcycle %0":"=r"(last));
#endif
    for (;;) {
#ifndef MOTOR_HOST_TEST
        unsigned now;
        __asm__ volatile ("rdcycle %0":"=r"(now));
        if ((unsigned)(now-last)<25000u) continue;
        last+=25000u;
#endif
        int next=control();
        if (next>=0) {
            // Standalone cases start at the same 1500 rpm equilibrium, even
            // on repeated commands. Compound cases intentionally keep history.
            if (next<=SENSOR_BIAS) {
                speed=1500000;
                integral=1200000;
                iq=1200;
                angle=tach=edges=0;
                motor_prior_rpm=1500;
                frozen_angle=0;
            } else {
                motor_prior_rpm=motor_rpm;
                frozen_angle=electrical_angle_mdeg;
            }
            state=(unsigned)next;
            tick=0;
        }
        int rpm=(speed+500)/1000;
        speed_loop_feedback_rpm=rpm;
        int error=motor_ref_rpm-speed_loop_feedback_rpm;
        int load=900;
        if (state==LOAD_STEP && tick%2400u>=1200) load+=1800;
        if (state==HUNTING) load+=wave((tick%1600u)*4096u/1600u,2300);
        int command=0;
        if (speed_loop_enabled) {
            integral=limit(integral+9*error,-4200000,4200000);
            command=limit(integral/1000+6*error,-4200,4200);
        }
        motor_iq_cmd_ma=command;
        int delta=command-iq;
        iq+=delta/5+(delta%5!=0 ? (delta>0?1:-1) : 0);
        // Integrate electrical turns. One turn = 60 * 20000 * 1000 units.
        // Separate simulated pickup: 60 edges per mechanical revolution.
        tach+=(unsigned)speed;
        if (tach>=20000000u) { tach-=20000000u; edges++; }
        angle+=(unsigned)speed*pole_pairs;
        if (angle>=1200000000u) angle-=1200000000u;
        unsigned phase=(angle/37500u)*4096u/32000u;
        int a=wave(phase,iq), b=wave(phase+2731u,iq);
        int torque=iq;
        int open=state==PHASE_LOSS || state==STALL_OPEN;
        if (open) {
            b=0;
            // Project the remaining A-C current onto the rotating axis.
            torque=a*(wave(phase,1024)-wave(phase+1365u,1024))/1536;
        }
        speed=limit(speed+(torque-load-rpm/5)*318/1000,0,3000000);
        if (state==STALL || state==STALL_OPEN || state==STALL_ADC) speed=0;
        // RAM-only diagnostic ripple, identical for every stationary state.
        // It models the small-signal response separately from mean torque.
        unsigned test=(tick%400u)*4096u/400u;
        int da=speed==0 ? wave(test,180) : 0;
        int db=speed==0 ? wave(test+2731u,180) : 0;
        a+=da;
        motor_ia_cmd_ma=a;
        motor_ib_cmd_ma=wave(phase+2731u,iq)+db;
        motor_ic_cmd_ma=-motor_ia_cmd_ma-motor_ib_cmd_ma;
        if (!open) b+=db;
        motor_tach_edges=edges;
        motor_transition_ms=tick/20u;
        motor_rpm=state==FROZEN_TELEMETRY ? 0 : (speed+500)/1000;
        motor_ia_ma=a+(state==SENSOR_BIAS ? 600 : 0);
        motor_ib_ma=state==STALL_ADC ? 0 : b;
        motor_ic_ma=-a-b;
        shaft_load_mNm=load/10;
        motor_iq_ma=iq;
        speed_error_rpm=error;
        electrical_angle_mdeg=state==FROZEN_TELEMETRY ? frozen_angle : (int)(phase*360000u/4096u);
        dc_bus_mv=48000-iq/5;
        inverter_temp_dC=330+iq*iq/300000;
        motor_tick=++tick;
    }
}
