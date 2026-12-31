const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const filename = join(__dirname, "../prototype/session.js");
const { DemoSession, trace, sources, pwmEntry } = vm.runInNewContext(
  readFileSync(filename, "utf8") + "\n({ DemoSession, trace, sources, pwmEntry })",
  { pxText:require("../prototype/i18n.js").text }, { filename }
);

function location([file, line]) {
  return file + ":" + line;
}

test("初始停机现场关联断点、程序计数器和调用栈", () => {
  const session = new DemoSession();
  assert.equal(session.identity, "1/AP2/41");
  assert.equal(session.phase, "paused");
  assert.equal(session.owner, "human");
  assert.equal(session.reason, "断点");
  assert.equal(session.scene.pc, 0x10001234);
  assert.equal(session.scene.pwmOn, true);
  assert.equal(session.scene.fault, false);
  assert.equal(session.breaks.get("motor_control.c:128"), true);
  assert.deepEqual(Array.from(session.frames, location), [
    "motor_control.c:128", "motor_control.c:137", "main.c:76"
  ]);
});

test("采集路径的每个行号都指向对应的源码语句", () => {
  const statements = Array.from(trace, ([file, line]) => {
    const source = sources[file];
    return source.lines[line - source.start]?.trim();
  });
  assert.deepEqual(statements, [
    "motor_update();", "check_current(&adc_buf);",
    "uint16_t raw_peak = adc_max(buf);", "float i_peak = raw_peak * ADC_GAIN_A;",
    "float i_limit = motor.i_limit;", "motor.i_peak = i_peak;",
    "if (i_peak > i_limit) {", "motor.fault = FAULT_OVERCURRENT;",
    "pwm_disable();", "PWM_CTRL &= ~PWM_ENABLE;", "motor.pwm_on = false;",
    "return;", "report_status();", "adc_release();", "service_rtt();"
  ]);
});

test("单步进入、执行 PWM 关闭指令并跳出两层调用", () => {
  const session = new DemoSession();
  session.step("next");
  assert.equal(session.scene.fault, true);
  assert.equal(session.scene.line, 129);
  session.step("into");
  assert.deepEqual(Array.from(session.frames, location), [
    "pwm.c:54", "motor_control.c:129", "motor_control.c:137", "main.c:76"
  ]);
  assert.equal(session.scene.pwmOn, true);
  session.step("next");
  assert.equal(session.scene.line, 55);
  assert.equal(session.scene.pwmOn, false);
  session.step("out");
  assert.equal(location(session.frames[0]), "motor_control.c:130");
  session.step("out");
  assert.equal(location(session.frames[0]), "motor_control.c:138");
  assert.equal(session.stop, 46);
});

test("跳过函数调用时仍命中启用的断点，禁用后跳过函数体", () => {
  for (const enabled of [true, false]) {
    const session = new DemoSession();
    session.breaks.set("pwm.c:54", enabled);
    session.step("next");
    session.step("next");
    assert.equal(location(session.frames[0]), enabled ? "pwm.c:54" : "motor_control.c:130");
    assert.equal(session.reason, enabled ? "断点" : "单步跳过");
  }
});

test("继续时循环寻找可用断点，全部禁用后等待手动暂停", () => {
  const session = new DemoSession();
  assert.equal(session.nextBreakpoint(), session.index);
  session.breaks.set("motor_control.c:128", false);
  assert.equal(session.nextBreakpoint(), -1);
  session.run();
  assert.equal(session.phase, "running");
  assert.equal(session.canPropose, false);
  session.run(true);
  session.step("next");
  assert.equal(session.owner, "human");
  assert.equal(session.phase, "running");
  assert.equal(session.stop, 41);
  session.pauseAt(session.index + 1, "手动暂停");
  assert.equal(session.phase, "paused");
  assert.equal(session.stop, 42);
  assert.equal(session.reason, "手动暂停");
});

test("AI 方案受途中断点约束，单步后旧申请不再匹配现场", () => {
  const session = new DemoSession();
  const requested = session.identity;
  assert.equal(session.canPropose, true);
  session.breaks.set("motor_control.c:129", true);
  assert.equal(session.canPropose, false);
  session.breaks.set("motor_control.c:129", false);
  assert.equal(session.canPropose, true);
  session.step("next");
  assert.notEqual(session.identity, requested);
  assert.equal(session.canPropose, true);
});

test("AI 运行到临时断点或被提前暂停后都交还控制权，保留用户断点", () => {
  for (const interrupted of [false, true]) {
    const session = new DemoSession();
    const original = Object.fromEntries(session.breaks);
    session.run(true);
    assert.equal(session.owner, "ai");
    assert.equal(session.phase, "running");
    assert.equal(session.canPropose, false);
    session.pauseAt(interrupted ? session.index + 1 : pwmEntry, interrupted ? "手动暂停" : "临时断点");
    assert.equal(session.owner, "human");
    assert.equal(session.identity, "1/AP2/42");
    assert.equal(session.phase, "paused");
    assert.equal(location(session.frames[0]), interrupted ? "motor_control.c:129" : "pwm.c:54");
    assert.equal(session.canPropose, interrupted);
    assert.deepEqual(Object.fromEntries(session.breaks), original);
    assert.match(session.log[0].action, /交还控制权/);
  }
});

test("重新附加即使停机编号相同，也产生新的现场身份", () => {
  const previous = new DemoSession();
  previous.phase = "detached";
  assert.equal(previous.canPropose, false);
  const attached = new DemoSession(previous.generation + 1);
  assert.equal(attached.stop, previous.stop);
  assert.equal(attached.identity, "2/AP2/41");
  assert.notEqual(attached.identity, previous.identity);
  assert.equal(attached.canPropose, true);
});
