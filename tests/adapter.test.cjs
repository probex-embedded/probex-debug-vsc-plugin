const test = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { ProbeAdapter } = require("../native/adapter.cjs");
const { buildTarget, bundledProject } = require("../native/targets.cjs");

// The only VS Code dependency of the inline adapter is its outbound event.
class EventEmitter {
  listeners = [];
  event = fn => this.listeners.push(fn);
  fire(message) { this.listeners.forEach(fn => fn(message)) }
  dispose() { this.listeners.length = 0 }
}

function launch(t, id = "cm4") {
  const target = buildTarget({ profile: id }, bundledProject, 4);
  const changes = [], messages = [];
  const adapter = new ProbeAdapter({ EventEmitter }, target, a => changes.push(a.session.scene));
  adapter.onDidSendMessage(m => messages.push(m));
  t.after(() => adapter.dispose());
  let seq = 0;
  const send = (command, args = {}, success = true) => {
    adapter.handleMessage({ type: "request", seq: ++seq, command, arguments: args });
    const replies = messages.filter(m => m.request_seq === seq);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].success, success, command + " " + replies[0].message);
    return replies[0].body;
  };
  assert.equal(adapter.approve(adapter.session.identity), false);
  assert.ok(send("initialize").supportsConfigurationDoneRequest);
  send("launch");
  assert.equal(messages.at(-1).event, "initialized");
  assert.equal(changes.length, 0);
  send("configurationDone");
  assert.equal(changes[0].stop, 41);
  assert.equal(messages.at(-1).body.reason, "entry");
  return { adapter, send, changes, messages, paths: target.paths };
}

test("原生断点以文件绝对路径为准，F9 的增删隔离到每个文件", t => {
  const { adapter, paths, send, messages } = launch(t);
  const file = "motor_control.c";
  const set = (path, ...lines) => send("setBreakpoints", { source: { path }, breakpoints: lines.map(line => ({ line })) }).breakpoints;
  assert.equal(adapter.session.breaks.size, 0);
  assert.equal(set(paths[file], 129, 126)[1].verified, false);
  assert.equal(set(join(__dirname, file), 128)[0].verified, false);
  assert.equal(set(paths["pwm.c"], 54)[0].verified, true);
  assert.equal(adapter.canApprove, false);
  assert.equal(adapter.approve(adapter.session.identity), false);
  set(paths[file]);
  assert.deepEqual([...adapter.session.breaks.keys()], ["pwm.c:54"]);
  send("next");
  send("next");
  assert.equal(messages.at(-1).body.reason, "breakpoint");
  assert.equal(adapter.session.scene.line, 54);
  assert.equal(send("stackTrace", { startFrame: 1, levels: 1 }).stackFrames[0].line, 129);
  send("stepOut");
  assert.equal(adapter.session.scene.line, 130);
});

for (const [id, pc, instr] of [["cm4", "0x10001234", "movs"], ["cm0plus", "0x10011234", "movs"], ["hpm5151", "0x80001234", "c.li"]]) {
  test(id + " 的调用栈、变量、寄存器、内存和反汇编共享相同停机状态", t => {
    const { send, paths } = launch(t, id);
    const frames = send("stackTrace").stackFrames;
    assert.equal(frames[0].source.path, paths["motor_control.c"]);
    assert.equal(frames[0].line, 128);
    assert.equal(frames[0].instructionPointerReference, pc);
    const code = send("disassemble", { memoryReference: pc, instructionOffset: -90, instructionCount: 120 }).instructions;
    assert.equal(code.length, 120);
    assert.equal(code[0].presentationHint, "invalid");
    assert.equal(code[90].instruction.split(" ")[0], instr);
    assert.equal(code[90].location.path, frames[0].source.path);
    assert.equal(code[90].line, 128);
    const read = (memoryReference, count) => Buffer.from(send("readMemory", { memoryReference, count }).data, "base64");
    assert.equal(read(pc, 2).toString("hex"), code[90].instructionBytes.replaceAll(" ", ""));
    const { scopes } = send("scopes", { frameId: frames[0].id });
    const regs = scopes.find(s => s.presentationHint === "registers");
    assert.equal(send("variables", { variablesReference: regs.variablesReference }).variables[0].value, pc);
    const peak = send("evaluate", { expression: "i_peak" });
    assert.equal(read(peak.memoryReference, 4).readFloatLE().toFixed(2), peak.result);
    send("evaluate", { expression: "i_peak", frameId: frames[1].id }, false);
    send("next");
    send("stepIn");
    assert.equal(send("evaluate", { expression: "motor.fault" }).result, "FAULT_OVERCURRENT");
    send("next");
    const pwm = send("evaluate", { expression: "PWM_CTRL" });
    assert.equal(read(pwm.memoryReference, 4).readUInt32LE(), 0);
    assert.equal(send("evaluate", { expression: "motor.pwm_on" }).result, "true");
  });
}

test("单步使旧授权失效，AI 获得一次许可后仍可接管并取消临时断点", t => {
  const { adapter, send, changes } = launch(t);
  const request = adapter.session.identity;
  send("next");
  assert.equal(adapter.approve(request), false);
  assert.equal(adapter.approve(adapter.session.identity), true);
  assert.equal(adapter.session.owner, "ai");
  assert.equal(adapter.approve(adapter.session.identity), false);
  assert.equal(adapter.pause(), true);
  assert.equal(adapter.session.owner, "human");
  send("continue");
  send("evaluate", { expression: "motor" }, false);
  send("pause");
  send("disconnect");
  assert.equal(changes.at(-1).phase, "detached");
  assert.equal(adapter.approve(adapter.session.identity), false);
  assert.equal(adapter.pause(), false);
});

test("运行中新增行断点能够在继续操作中生效", { timeout: 3000 }, async t => {
  const { adapter, paths, send } = launch(t);
  send("continue");
  assert.equal(adapter.session.phase, "running");
  const stopped = new Promise(resolve => adapter.onDidSendMessage(m => { if (m.event === "stopped") resolve(m.body) }));
  send("setBreakpoints", { source: { path: paths["pwm.c"] }, lines: [54] });
  assert.equal((await stopped).reason, "breakpoint");
  assert.equal(adapter.session.scene.line, 54);
});

test("模拟会话右栏复用原生 DAP 的示例寄存器，保留上次值且不混入外设",t=>{
  const {registerState}=require("../native/register-state.cjs");
  const {adapter,send}=launch(t);
  const first=registerState(adapter);
  const scope=send("variables",{variablesReference:3}).variables;
  assert(first.target.simulated);
  assert.equal(first.reading.stop,41);
  assert.equal(first.previous,undefined);
  assert.deepEqual(first.reading.registers,Object.fromEntries(scope.map(({name,value})=>[name.toLowerCase(),Number(value)])));
  assert(!Object.hasOwn(first.reading.registers,"PWM_CTRL"));
  const read=expression=>send("evaluate",{expression}).result;
  assert.equal(read("$a2"),read("$R1"));
  assert.equal(read("$v1"),read("$r4"));
  assert.equal(read("$r13"),read("$sp"));
  assert.throws(()=>adapter.evaluate({expression:"$a0"}),/AAPCS32/);
  send("next");
  const next=registerState(adapter);
  assert.equal(next.reading.stop,42);
  assert.equal(next.previous.stop,41);
  assert.deepEqual(next.previous.registers,first.reading.registers);
});
