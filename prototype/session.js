var pxText=typeof module==="object" && module.exports?require("./i18n.js").text:globalThis.pxText;
// A deterministic walk through a captured motor-control fault. No target I/O.
const motorFile = "motor_control.c";
const sources = {
  [motorFile]: {
    start: 116, folder: "control", symbol: "check_current",
    lines: `#define ADC_GAIN_A   0.00125f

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
}`.split("\n")
  },
  "pwm.c": {
    start: 45, folder: "drivers", symbol: "pwm_disable",
    lines: `#define PWM_ENABLE   (1u << 0)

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
}`.split("\n")
  },
  "main.c": {
    start: 68, folder: "app", symbol: "main",
    lines: `int main(void)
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
}`.split("\n")
  },
  "launch.json": {
    start: 1, folder: ".vscode", symbol: "ProbeX Attach M4",
    lines: JSON.stringify({version:"0.2.0", configurations:[{
      name:"ProbeX Attach M4", type:"probex", request:"attach", sessionId:7,
      coreId:"ap2", elf:"${workspaceFolder}/build/cm4.elf"
    }]}, null, 4).split("\n")
  }
};

// Each tuple is an executable source location in the recorded path.
const trace = [
  ["main.c",76,0x100009cc,0], [motorFile,137,0x10001284,1],
  [motorFile,120,0x10001210,2], [motorFile,121,0x10001218,2],
  [motorFile,122,0x10001220,2], [motorFile,124,0x10001224,2],
  [motorFile,127,0x1000122c,2], [motorFile,128,0x10001234,2],
  [motorFile,129,0x1000123a,2], ["pwm.c",54,0x10000a10,3],
  ["pwm.c",55,0x10000a1c,3], [motorFile,130,0x1000123e,2],
  [motorFile,138,0x10001288,1], ["main.c",77,0x100009d0,0],
  ["main.c",79,0x100009d4,0]
];
const pointKey = (file,line) => file + ":" + line;
const frameName = (file,line) => file === motorFile && line >= 135 ? "motor_update" : sources[file].symbol;
const pwmEntry = trace.findIndex(([f,n]) => f==="pwm.c" && n===54);
const hex = n => "0x" + n.toString(16).toUpperCase().padStart(8,"0");

class DemoSession {
  constructor(generation=1, target, addresses) {
    this.target = target;
    this.addresses = addresses;
    this.generation = generation;
    this.stop = 41;
    this.index = 7;
    this.phase = "paused";
    this.reason = pxText("断点");
    this.owner = "human";
    this.breaks = new Map([[pointKey(motorFile,128),true]]);
    this.log = [];
    this.stops = [this.scene];
    this.record("VS Code", target ? [target.probe.name, target.board, target.access, target.image.name].join(" · ") : pxText("附加 PSoC 6 · AP2 · cm4.elf"));
    this.record("ProbeX", pxText("命中硬件断点 · motor_control.c:128"));
    this.record("AI", pxText("读取停机快照和采样窗口"));
  }
  get scene() {
    const [file,line,examplePc] = trace[this.index];
    const pc = this.addresses?.[this.index] ?? examplePc;
    const {phase,generation,stop} = this;
    return {file,line,pc,phase,generation,stop,
      pwmOn:this.index<=pwmEntry, pwmFlag:this.index<=pwmEntry+1, fault:this.index>7};
  }
  get frames() {
    const {file,line} = this.scene;
    return [[file,line], ...[[motorFile,129],[motorFile,137],["main.c",76]].slice(3-trace[this.index][3])];
  }
  get identity() {return [this.generation,this.target?.access ?? "AP2",this.stop].join("/")}
  get canPropose() {
    return this.phase==="paused" && this.index < pwmEntry &&
      !trace.slice(this.index+1,pwmEntry).some(([f,n])=>this.breaks.get(pointKey(f,n)));
  }
  record(who,action) {
    this.log.unshift({who,action,stop:this.phase==="paused" ? this.stop : null});
  }
  run(asAI=false) {
    if (this.phase!=="paused") return;
    this.phase="running";
    this.owner=asAI ? "ai" : "human";
    this.record(asAI?"AI":pxText("你"), pxText("继续运行"));
  }
  pauseAt(index,reason) {
    this.index=index;
    this.stop++;
    this.phase="paused";
    this.reason=reason;
    this.stops.unshift(this.scene);
    if(this.stops.length>128)this.stops.pop();
    const {file,line}=this.scene;
    this.record("ProbeX",reason+" · "+pointKey(file,line));
    if(this.owner==="ai") this.record("AI",pxText("已清理临时断点并交还控制权"));
    this.owner="human";
  }
  nextBreakpoint() {
    for (let i=1;i<=trace.length;i++) {
      const idx=(this.index+i)%trace.length;
      if(this.breaks.get(pointKey(...trace[idx]))) return idx;
    }
    return -1;
  }
  step(kind) {
    if (this.phase!=="paused") return;
    const depth=trace[this.index][3];
    let index=this.index;
    do {
      index=(index+1)%trace.length;
      if (this.breaks.get(pointKey(...trace[index]))) {
        this.pauseAt(index,pxText("断点"));
        return;
      }
    } while (kind!=="into" && trace[index][3] > Math.max(0,depth-(kind==="out"?1:0)));
    this.pauseAt(index, {next:pxText("单步跳过"),into:pxText("单步进入"),out:pxText("单步跳出")}[kind]);
  }
}

if (typeof module !== "undefined") {
  module.exports = { DemoSession, trace, pointKey, frameName, hex, pwmEntry, sources };
}
