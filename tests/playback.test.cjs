const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { ProbeAdapter } = require("../native/adapter.cjs");
const { buildTarget, bundledProject, example, bindWorkspace } = require("../native/targets.cjs");
const { hex } = require("../prototype/session.js");

function connect(t, target) {
  const messages = [];
  class EventEmitter {
    event = fn => { this.listener=fn; };
    fire(m) { this.listener(m); }
    dispose() {}
  }
  const adapter = new ProbeAdapter({EventEmitter},target);
  adapter.onDidSendMessage(m=>messages.push(m));
  t.after(()=>adapter.dispose());
  let seq=0;
  function send(command,args={},success=true) {
    adapter.handleMessage({type:"request",seq:++seq,command,arguments:args});
    const replies=messages.filter(m=>m.request_seq===seq);
    assert.equal(replies.length,1,command);
    assert.equal(replies[0].success,success,command+" "+replies[0].message);
    return replies[0].body;
  }
  const caps=send("initialize");
  send(target.request);
  send("configurationDone");
  const lastStop=()=>messages.findLast(m=>m.event==="stopped").body;
  const lines=(...breakpoints)=>send("setBreakpoints",{
    source:{path:target.paths["motor_control.c"]},breakpoints
  }).breakpoints;
  const addresses=(...breakpoints)=>send("setInstructionBreakpoints",{breakpoints}).breakpoints;
  return {send,adapter,session:adapter.session,caps,lines,addresses,lastStop,messages};
}

const demo=(profile="cm4",request="launch",probe)=>buildTarget({profile,request,probe},bundledProject,3);

for(const [id,pc] of [["cm4",0x10001234],["cm0plus",0x10011234],["hpm5151",0x80001234]]) {
  test(id+" 源码和地址断点独立，第二条指令返回精确 PC 和断点 ID", t=>{
    const target=demo(id);
    const {caps,session,lines,addresses,send,adapter,lastStop}=connect(t,target);
    assert.ok(caps.supportsInstructionBreakpoints && caps.supportsSteppingGranularity);
    const pcs=target.lineAddresses.get(target.byAddress.get(pc).file).get(128);
    assert.deepEqual(pcs.slice(0,2),[pc,pc+2]);
    const [line]=lines({line:128});
    const [addr,invalid]=addresses({instructionReference:hex(pc),offset:2},{instructionReference:hex(pc+1)});
    assert.ok(line.verified && addr.verified && !invalid.verified);
    assert.notEqual(addr.id,line.id);
    assert.equal(addr.instructionReference,hex(pc+2));
    assert.equal(addresses({instructionReference:hex(pc+2)})[0].id,addr.id);
    lines();
    send("next");
    assert.equal(session.scene.pc,pc+2);
    assert.deepEqual(lastStop().hitBreakpointIds,[addr.id]);
    const frame=send("stackTrace").stackFrames[0];
    assert.equal(frame.line,128);
    assert.equal(frame.instructionPointerReference,hex(pc+2));
    assert.equal(send("variables",{variablesReference:3,count:1}).variables[0].value,hex(pc+2));
    assert.equal(lines({line:128})[0].id,line.id);
    assert.equal(adapter.toggleInstruction(pc),true);
    addresses();
    assert(!session.instructionBreaks.has(pc+2));
    assert(session.instructionBreaks.has(pc));
    assert.equal(session.breaks.size,1);
    assert.equal(adapter.toggleInstruction(pc),true);
    assert(!session.instructionBreaks.size);
    assert.equal(session.breaks.size,1);
  });
}

test("AI 单步仅执行一次，断点修改使旧现场授权失效",t=>{
  const {adapter,session,lines,messages}=connect(t,demo());
  const old=session.identity;
  lines({line:129});
  assert.equal(adapter.aiStep(old),false);
  const key=session.identity;
  assert.equal(adapter.aiStep(key),true);
  assert.equal(adapter.aiStep(key),false);
  assert.equal(session.stop,42);
  assert.equal(session.scene.line,129);
  assert.equal(session.owner,"human");
  assert.deepEqual(messages.slice(-2).map(m=>m.event),["continued","stopped"]);
});

test("条件求值、日志插值、命中计数以及非法表达式",t=>{
  const {lines,send,lastStop,messages,session}=connect(t,demo());
  const [bad,log]=lines({line:128,condition:"not_a_value > 1"},
    {line:129,condition:"i_peak > i_limit",hitCondition:"% 2",logMessage:"peak={i_peak} hits={$hit}"});
  assert.equal(bad.verified,false);
  assert.equal(log.verified,true);
  send("next");
  assert.equal(lastStop().reason,"step");
  const outputs=()=>messages.filter(m=>m.event==="output").map(m=>m.body.output);
  assert.deepEqual(outputs(),[]);
  for(let i=0;i<20&&!outputs().length;i++)send("stepIn");
  assert.deepEqual(outputs(),["peak=3.84 hits=2\n"]);
  assert.equal(lastStop().reason,"step");
  const [bp]=lines({line:130,condition:"PWM_CTRL.EN == 0"});
  send("next");
  assert.equal(session.scene.line,130);
  assert.deepEqual(lastStop().hitBreakpointIds,[bp.id]);
});

test("attach 按探针、核和镜像恢复精确指令，launch 回到初始停点",t=>{
  const original=demo();
  const {send,session}=connect(t,original);
  send("next",{granularity:"instruction"});
  const saved=new Map([[original.binding,{pc:session.scene.pc,stop:session.stop}]]);
  const attached=demo("cm4","attach");
  attached.resume=saved.get(attached.binding);
  const a=connect(t,attached);
  assert.equal(a.lastStop().reason,"pause");
  assert.equal(a.session.scene.pc,0x10001236);
  assert.equal(a.session.stop,42);
  const fresh=demo();
  fresh.resume=saved.get(fresh.binding);
  assert.equal(connect(t,fresh).session.stop,41);
  for(const other of [demo("cm0plus","attach"),demo("cm4","attach","eth"),
    buildTarget({profile:"cm4",request:"attach"},bundledProject,4,example("cm4"))]){
    assert.equal(saved.has(other.binding),false);
    assert.equal(connect(t,other).session.scene.pc,other.local?other.entry:other.addresses[7]);
  }
});

test("本地 ELF 只读游标可按地址和标记浏览，模块与源文件来自实际绑定",async t=>{
  const image=example("cm4");
  const target=buildTarget({profile:"cm4",request:"launch"},bundledProject,5,image);
  await bindWorkspace(target,{workspaceFolders:[{}],findFiles:async()=>image.files.map(f=>({
    scheme:"file",fsPath:path.join(bundledProject,f)})),asRelativePath:u=>path.relative(bundledProject,u.fsPath)});
  const {send,caps,adapter,session,addresses,lastStop}=connect(t,target);
  assert.ok(caps.supportsModulesRequest && caps.supportsLoadedSourcesRequest);
  assert.equal(caps.supportsConditionalBreakpoints,false);
  const [module]=send("modules").modules;
  assert.deepEqual([module.id,module.name,module.version],[target.binding,image.name,undefined]);
  assert.deepEqual(send("modules",{startModule:1}).modules,[]);
  assert.deepEqual(send("loadedSources").sources.map(s=>s.path).sort(),image.files.map(f=>path.join(bundledProject,f)).sort());
  assert.equal(send("scopes").scopes.length,1);
  assert.deepEqual(send("variables",{variablesReference:3}).variables,[]);
  assert.equal(send("readMemory",{memoryReference:hex(target.ram),count:4}).unreadableBytes,4);
  assert.equal(adapter.aiStep(session.identity),false);
  assert.equal(adapter.approve(session.identity),false);
  send("writeMemory",{memoryReference:hex(target.entry),data:"AA=="},false);
  send("next",{granularity:"instruction"});
  const index=image.instructions.findIndex(r=>r.address===target.entry);
  assert.equal(send("evaluate",{expression:"cursor"}).result,hex(image.instructions[index+1].address));
  const next=image.instructions[index+4].address;
  const [marker]=addresses({instructionReference:hex(next)});
  send("continue");
  assert.deepEqual(lastStop().hitBreakpointIds,[marker.id]);
  assert.equal(session.scene.pc,next);
  assert.equal(session.phase,"paused");
});

const {snapshot,chatContext,registerChat}=require("../native/chat.cjs");

test("原生 Chat 工具共享现场，浏览地址与 PC 独立，读取不会步进或抢占", t=>{
  const {adapter,session,send}=connect(t,demo());
  const focus=0x10001236;
  const before=snapshot(adapter);
  const packet=chatContext(adapter,focus);
  assert.equal(packet.pc,"0x10001234");
  assert.equal(packet.browsing.address,"0x10001236");
  assert.equal(packet.browsing.atCursor,false);
  assert.equal(packet.identity,session.identity);
  assert.equal(snapshot(adapter),before);
  assert.equal(session.owner,"human");
  send("next");
  assert.equal(chatContext(adapter,focus).previous.pc,packet.pc);
  send("continue");
  assert.deepEqual(chatContext(adapter,focus),{status:"running"});
  send("disconnect");
  assert.deepEqual(chatContext(adapter,focus),{status:"no_session"});
});

test("原生 Chat 只读工具在本地 ELF 会话只提供镜像数据", t=>{
  const target=buildTarget({profile:"cm4",request:"launch"},null,1,example("cm4"));
  const {adapter}=connect(t,target);
  let tool;
  const context={subscriptions:[]};
  const vscode={
    LanguageModelToolResult:class {constructor(parts){this.content=parts}},
    LanguageModelTextPart:class {constructor(value){this.value=value}},
    lm:{registerTool(name,implementation){
      assert.equal(name,require("../package.json").contributes.languageModelTools[0].name);
      tool=implementation;
      return {dispose(){}};
    }}
  };
  assert.equal(registerChat({},context,()=>{}),false);
  assert.equal(registerChat(vscode,context,()=>chatContext(adapter,target.entry)),true);
  assert.equal(tool.invoke({},{isCancellationRequested:true}),undefined);
  const data=JSON.parse(tool.invoke({},{}).content[0].value);
  assert.equal(data.mode,"elf_preview");
  assert.equal(data.elf_fingerprint,target.image.fingerprint);
  assert.equal(data.browsing.atCursor,true);
  for(const key of ["sample","peripherals","variables","stack","previous"]) assert(!Object.hasOwn(data,key));
});
