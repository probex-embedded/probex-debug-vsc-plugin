const test=require("node:test");
const assert=require("node:assert/strict");
const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
const {Board}=require("../native/hardware.cjs");
const {attachChoice,buildHardwareTarget,hardwareImage}=require("../native/targets.cjs");
const hardwareElf=require.resolve("../hpm5151-demo/hpm5151.elf");
const {chatContext}=require("../native/chat.cjs");

async function attach() {
  const t=buildHardwareTarget({request:"attach",profile:"hpm5151",probe:"PXOB-TEST",
    elfPath:hardwareElf,imageFingerprint:hardwareImage(hardwareElf,"hpm5100evk").fingerprint},null,7);
  const calls=[],events=[];
  let onLoss;
  const b=new Board(t,{init:async()=>{},close:()=>{},
    onDisconnect:listener=>{onLoss=listener;return ()=>{onLoss=undefined}},
    call:async(name,args)=>{
    calls.push(args.action??name);
    if(name==="session_open") {assert.equal(args.defer_discovery,true); return {interface:null}}
    if(name==="session_manage") return {};
    if(name==="core_control") return {result:{state:args.action==="halt"?"halted":"running",observation:{pc:t.entry}}};
    if(name==="register_dump") return {registers:Object.fromEntries(args.names.map(name=>[name,{dec:name==="pc"?t.entry:0}]))};
    if(name==="memory_read") return {address:args.address,data:Buffer.alloc(args.length).toString("base64")};
    if(name==="breakpoints")return {set:true,cleared:true};
    assert.fail(name);
  }});
  class EventEmitter {fire(m){events.push(m)}}
  const a=new HardwareAdapter({EventEmitter,window:{showErrorMessage:assert.fail}},t,()=>{},b);
  async function send(cmd,args={}) {
    let data;
    await a.request(cmd,args,msg=>{data=msg});
    return data;
  }
  await send("initialize");
  await send("attach");
  const line=await send("setBreakpoints",{source:{path:t.paths["main.c"]},breakpoints:[{line:15}]});
  assert.equal(line.breakpoints[0].verified,false);
  const inst=await send("setInstructionBreakpoints",{breakpoints:[{instructionReference:"0x30012"}]});
  assert.equal(inst.breakpoints[0].verified,false);
  await send("configurationDone");
  await send("threads");
  const lose=()=>{
    b.client.closed=Error("runtime exited");
    onLoss?.(b.client.closed);
  };
  return {a,send,calls,events,lose};
}

test("仅附加时 VS Code 自动断点和 AI 读快照都不产生目标访问，分离不变更目标状态",async()=>{
  const {a,send,calls,events}=await attach();
  assert.equal(a.timer,undefined);
  assert.equal(await a.live.poll(),false);
  assert.equal(events.some(m=>m.event==="stopped"),false);
  assert.equal(a.board.points.size,0);
  const packet=chatContext(a,a.target.entry);
  assert.equal(packet.status,"attached");
  assert.equal(packet.browsing.atCursor,false);
  for(const key of ["pc","registers","last_stop","download","jtag_idcode"]) assert(!Object.hasOwn(packet,key));
  assert.equal(packet.instruments.memory,null);
  assert.equal(packet.instruments.rtt.ready,false);
  assert.deepEqual(packet.sample_variables,[]);
  assert.deepEqual(packet.instruments.sampleVariables,[]);
  await send("disconnect");
  assert.deepEqual(calls,["session_open","close"]);
});

test("仅附加下单次内存读取只激活用户选择的 SBA 操作，随后分离不暂停或恢复",async()=>{
  const {a,send,calls}=await attach();
  await a.instrument({generation:6,type:"readRam",address:0,length:4});
  assert.deepEqual(calls,["session_open"]);
  await a.instrument({generation:7,type:"readRam",address:0,length:4});
  assert.equal(chatContext(a).instruments.memory.address,0);
  await send("disconnect");
  assert.deepEqual(calls,["session_open","complete_attach","memory_read","close"]);
});

test("仅附加后由用户首次暂停，才读停机上下文并启用暂存断点",async()=>{
  const {a,send,calls}=await attach();
  assert.deepEqual(calls,["session_open"]);
  await send("pause");
  assert.deepEqual(calls.slice(0,5),["session_open","complete_attach","status","halt","register_dump"]);
  assert.deepEqual([...a.board.points],[0x30004,0x30012]);
  assert.equal(chatContext(a).status,"paused");
  assert(!calls.includes("scan"));
  await send("disconnect");
  assert.deepEqual(calls.slice(-4),["clear_bp","clear_bp","resume","close"]);
});

test("在线换通道只更新绑定，保留手工引用，旧窗和新采样不混用",async t=>{
  const {a,send,calls}=await attach();
  t.after(()=>send("disconnect"));
  const first=a.live.data;
  assert.deepEqual(first.sampleVariables,[]);
  assert.equal(await a.setSignals(["triangle","square"]),true);
  const next=a.target.image.bindingInfo.sampleCandidates.find(v=>!a.target.sampleVariables.includes(v));
  assert.ok(next);
  const old=first.capture=first.cited={id:1,channels:["triangle","square"],rows:[[0,321,0]]};
  first.stream=first.busy=true;
  a.live.window={count:64};
  await assert.rejects(a.setSignals([next.name,next.name]),/不同/);
  await assert.rejects(a.setSignals(["not_a_symbol"]),/当前 ELF/);
  assert.equal(first.capture,old);
  assert.equal(await a.setSignals([next.name]),true);
  assert.equal(first.cited,old);
  assert.equal(first.capture,null);
  assert.equal(first.stream,false);
  assert.equal(first.busy,false);
  assert.equal(first.signalRevision,2);
  const snap=chatContext(a);
  assert.deepEqual(snap.sample_variables,[next]);
  assert.deepEqual(snap.instruments.sampleVariables,[next]);
  assert.equal(await a.setSignals([next.name]),false);
  assert.equal(await a.setSignals([]),true);
  assert.deepEqual(chatContext(a).sample_variables,[]);
  assert.deepEqual(a.target.summary.sampleVariables,[]);
  assert.equal(first.cited,old);
  assert.deepEqual(calls,["session_open"]);
  assert.equal(a.session.phase,"attached");
});

test("仅附加时 DAP 从 ELF 反汇编，越界地址和不可用变量不访问探针",async t=>{
  const {a,send,calls}=await attach();
  t.after(()=>send("disconnect"));
  const rows=await send("disassemble",{memoryReference:"0x30000",instructionCount:2});
  assert.equal(rows.instructions[0].line,12);
  await assert.rejects(send("evaluate",{expression:"counter"}),/未暂停/);
  await assert.rejects(send("readMemory",{memoryReference:"0xFFFFFFFF",count:4}),/区域/);
  assert.deepEqual(calls,["session_open"]);
});

test("暂停后按需读取非默认监视值，同一停点内重复求值复用结果",async t=>{
  const {a,send,calls}=await attach();
  t.after(()=>send("disconnect"));
  await send("pause");
  delete a.session.scene.variables.counter;
  const count=calls.length;
  const value=await send("evaluate",{expression:"counter"});
  assert.equal(value.result,"0");
  assert.deepEqual(await send("evaluate",{expression:"counter"}),value);
  assert.deepEqual(calls.slice(count),["memory_read"]);
  assert.equal(chatContext(a).variables.counter,0);
});

test("仅附加时恢复已保存的数据断点，无需读取变量、暂停或写入硬件槽位",async()=>{
  const {send,calls,a}=await attach();
  try{
    const info=await send("dataBreakpointInfo",{variablesReference:1,name:"counter"});
    assert.equal(info.dataId,"global:counter");
    const result=await send("setDataBreakpoints",{breakpoints:[{dataId:info.dataId,accessType:"write"}]});
    assert.equal(result.breakpoints[0].verified,false);
    assert.equal(a.board.watches.size,0);
    assert.deepEqual(calls,["session_open"]);
  }finally{await send("disconnect")}
  assert.deepEqual(calls,["session_open","close"]);
});

test("显式暂停后以相同 DAP ID 更新暂存的数据断点，分离只释放本会话槽位",async()=>{
  const {send,calls,a,events}=await attach();
  try{
    const {breakpoints:[pending]}=await send("setDataBreakpoints",{
      breakpoints:[{dataId:"global:counter",accessType:"read"}]});
    assert.equal(pending.verified,false);
    assert(Number.isSafeInteger(pending.id));
    assert.deepEqual(calls,["session_open"]);
    await send("pause");
    const changed=events.find(m=>m.event==="breakpoint" && m.body.breakpoint.id===pending.id);
    assert.equal(changed.body.breakpoint.verified,true);
    assert.equal(a.board.watches.size,1);
    assert.equal(calls.filter(x=>x==="set_wp").length,1);
  }finally{await send("disconnect")}
  assert.equal(calls.filter(x=>x==="clear_wp").length,1);
  assert.deepEqual(calls.slice(-2),["resume","close"]);
});

for(const observing of [false,true])test("仅附加连接中断结束一次，不访问 CPU 或继续采集 · "+(observing?"采集中":"空闲"),async t=>{
  const {a,calls,events,lose,send}=await attach();
  t.after(()=>a.end());
  if(observing){
    a.live.data.watch.active=true;
    a.live.data.rtt.streaming=true;
    a.live.window={};
    a.observeWindow();
  }
  lose();
  lose();
  assert.equal(a.ready,false);
  assert.equal(a.live.observing,false);
  await a.queue;
  assert.equal(a.session.phase,"detached");
  assert.equal(a.session.connectionError,"runtime exited");
  await send("disconnect");
  await a.end();
  assert.deepEqual(calls,["session_open"]);
  assert.equal(events.filter(e=>e.event==="terminated").length,1);
  assert.deepEqual(chatContext(a,a.target.entry),{status:"no_session"});
});

test("重新附加只采用上次设备、时钟、核与文件，不会继承调试动作和旧数据",async t=>{
  const {a,send,calls}=await attach();
  t.after(()=>a.end());
  const cfg=attachChoice(a.target,a.session);
  assert.deepEqual(cfg,{request:"attach",hardware:true,profile:"hpm5151",board:"hpm5100evk",hart:0,
    probe:"PXOB-TEST",debugInterface:"jtag",clockMHz:a.target.clock,elfPath:hardwareElf,imageFingerprint:a.target.image.fingerprint});
  const next=buildHardwareTarget(cfg,null,8);
  assert.equal(next.binding,a.target.binding);
  assert.notEqual(next.generation,a.target.generation);
  assert.deepEqual(next.sampleVariables,[]);
  assert.equal(buildHardwareTarget({...cfg,imageFingerprint:"obsolete"},null,9).image.fingerprint,next.image.fingerprint);
  assert.equal(attachChoice(a.target,a.session,false),undefined);
  assert.equal(attachChoice({...a.target,request:"launch"},a.session),undefined);
  assert.equal(attachChoice(a.target,{...a.session,controlRequested:true}),undefined);
  await send("disconnect");
  assert.equal(attachChoice(a.target,a.session),undefined);
  assert.equal(a.session.connectionError,undefined);
  assert.deepEqual(calls,["session_open","close"]);
});

test("附加时在本地解析函数断点，用户首次暂停后沿用待定断点 ID",async t=>{
  const {a,send,calls,events}=await attach();
  t.after(()=>a.end());
  const pending=await send("setFunctionBreakpoints",{breakpoints:[{name:"_start"}]});
  const point=pending.breakpoints[0];
  assert.equal(point.id,a.target.entry);
  assert.equal(point.verified,false);
  assert.match(point.message,/手动暂停/);
  assert.deepEqual(calls,["session_open"]);
  assert.equal(a.session.functionBreaks.size,0);
  await send("pause");
  assert(a.board.points.has(point.id));
  assert(events.some(e=>e.event==="breakpoint" && e.body.breakpoint.id===point.id && e.body.breakpoint.verified));
  assert.equal(a.session.functionBreaks.get(point.id).name,"_start");
});

test("附加后装入符号不重新打开探针或访问目标",async()=>{
  const config={request:"attach",board:"hpm5100evk",probe:"PXOB-TEST"};
  const t=buildHardwareTarget(config,null,1),calls=[];
  const board=new Board(t,{init:async()=>{},close(){},call:async(name,args)=>{
    calls.push(args.action??name);return {};
  }});
  const adapter=new HardwareAdapter({EventEmitter:class{fire(){}},window:{showErrorMessage:assert.fail}},t,()=>{},board);
  const run=async cmd=>{let value;await adapter.request(cmd,{},data=>{value=data});return value};
  await run("attach");await run("configurationDone");
  assert.equal((await run("modules")).totalModules,0);
  assert.equal(chatContext(adapter).entry,undefined);
  assert.equal(t.image.symbols.length,0);
  const next=await require("../native/targets.cjs").prepareHardwareTarget({...config,elfPath:hardwareElf},null,2);
  assert(await adapter.loadSymbols(next));
  assert.equal(board.target,t);
  assert.equal((await run("modules")).modules[0].path,hardwareElf);
  assert.equal(chatContext(adapter).elf_fingerprint,next.image.fingerprint);
  assert(t.byAddress.has(next.entry));
  assert(t.statements.size>0);
  assert.equal(adapter.debugInfo.engine,next.debugIndex);
  t.sourceIndex={};
  const replacement=buildHardwareTarget({...config,elfPath:hardwareElf},null,3);
  assert(await adapter.loadSymbols(replacement));
  assert.equal(t.sourceIndex,undefined);
  assert.equal(t.debugIndex,undefined);
  assert.equal(t.statements,undefined);
  assert.deepEqual(calls,["session_open"]);
  await run("disconnect");
});


test("DAP restart releases the old port and reopens attached without arming points",async t=>{
  const {a,send,calls}=await attach();
  t.after(()=>a.end());
  const id=a.id,generation=a.session.generation;
  const elfPath=require.resolve("../hpm5151-project/flash_xip.elf");
  a.reloadTarget=old=>require("../native/targets.cjs").prepareHardwareTarget({
    request:"attach",board:old.board,probe:old.probe.address,elfPath
  },null,generation+1);
  a.openBoard=target=>new Board(target,{
    async init(){}, close(){},
    async call(name,args){
      calls.push(args.action??name);
      if(name==="session_open")assert.equal(args.defer_discovery,true);
      else assert.equal(name,"session_manage");
      return {};
    }
  });
  const specs=[{dataId:"global:counter",accessType:"write"}];
  const data=await send("setDataBreakpoints",{breakpoints:specs});
  await send("restart");
  assert.deepEqual(a.pendingData,{specs,ids:[data.breakpoints[0].id]});
  assert.equal(a.dataPoints.active.size,0);
  assert.notEqual(a.id,id);
  assert.ok(a.session.generation>generation);
  assert.equal(a.live.data.generation,a.session.generation);
  assert.equal(a.session.phase,"attached");
  assert.deepEqual(calls,["session_open","close","session_open"]);
  assert.equal(a.board.points.size,0);
  assert.equal(a.pendingPoints.size,1); // Source only. Old instruction addresses expire.
  assert.equal(a.target.elfPath,elfPath);
  assert.equal(a.debugInfo.engine,a.target.debugIndex);
  assert.equal(a.live.observing,false);
});
