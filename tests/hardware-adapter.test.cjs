const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {HardwareAdapter} = require("../native/hardware-adapter.cjs");
const {Board} = require("../native/hardware.cjs");
const {buildHardwareTarget,hardwareImage} = require("../native/targets.cjs");
const hardwareElf=require.resolve("../hpm5151-demo/hpm5151.elf");
const {snapshot,chatContext} = require("../native/chat.cjs");
const {hex} = require("../prototype/session.js");

async function launch(t,elfPath=hardwareElf) {
  const target = buildHardwareTarget({profile:"hpm5151",probe:"PXOB-TEST",request:"launch",
    elfPath,imageFingerprint:hardwareImage(elfPath,"hpm5100evk").fingerprint},null,4);
  const writes = [], messages = [], steps = [], errors = [];
  // Keep Board.point's real slot de-duplication. Every transport operation
  // ends at this stub, which advances only through the first loop iteration.
  const board = new Board(target,{async call(method,args) {
    assert.equal(method,"breakpoints");
    writes.push([args.action,Number(args.address)]);
  }});
  board.capture = async ({pc,stop_id})=>({pc,deviceStop:stop_id,registers:{pc,x15:target.ram},
    variables:elfPath===hardwareElf?{counter:pc>=0x30012?42:41,checksum:0}:Object.fromEntries(target.variables.map((v,i)=>[v.name,i+1]))});
  board.open = ()=>{
    target.download=target.plan.ranges.map(r=>({address:hex(r.start),bytes:r.end-r.start,verified:true}));
    return board.capture({pc:target.stopAddress,stop_id:70});
  };
  board.step = async pc=>{
    steps.push(pc);
    return {pc:pc+target.byAddress.get(pc).size,stop_id:70+steps.length};
  };
  board.disconnect = async ()=>{ board.closed=(board.closed??0)+1; };
  class EventEmitter {
    event = fn=>{this.fire=fn};
    dispose() {}
  }
  const adapter = new HardwareAdapter({EventEmitter,window:{showErrorMessage:m=>errors.push(m)}},
    target,()=>{},board);
  adapter.onDidSendMessage(m=>messages.push(m));
  t.after(async()=>{await adapter.end();assert.deepEqual(errors,[])});
  let seq=0;
  async function send(command,args={}) {
    adapter.handleMessage({type:"request",seq:++seq,command,arguments:args});
    await adapter.queue;
    const responses = messages.filter(m=>m.request_seq===seq);
    assert.equal(responses.length,1,command);
    assert.equal(responses[0].success,true,responses[0].message);
    return responses[0].body;
  }
  await send("initialize");
  await send("launch");
  await send("configurationDone");
  return {adapter,target,send,board,messages,writes,steps};
}

test("断开前将采样尾包交给原 RTT 通道且只交付一次",async t=>{
  const {adapter,board,send}=await launch(t);
  const live=adapter.live,rtt=live.data.rtt;
  rtt.upChannel=2;
  live.window={producer:true,regions:[{address:0x20000000,length:4}]};
  let stops=0;
  board.client.call=async(method,args)=>{
    assert.equal(method,"periodic_dump");
    assert.equal(args.scope_stop,true);
    stops++;
    return {scope_rtt:Buffer.from("tail").toString("base64")};
  };
  await send("disconnect");
  assert.equal(stops,1);
  assert.equal(rtt.entries.at(-1).channel,2);
  assert.equal(rtt.entries.at(-1).text,"tail");
  assert.equal(rtt.rx,4);
});

test("源码、Insight 和原生指令断点共用一个硬件槽，最后一个引用删除时释放", async t=>{
  const {adapter,target,send,messages,writes} = await launch(t);
  const pc=0x30004, source={path:target.paths["main.c"]};
  const foreign=await send("setBreakpoints",{source:{path:path.join("other","main.c")},breakpoints:[{line:15}]});
  assert.equal(foreign.breakpoints[0].verified,false);
  assert.deepEqual(writes,[]);
  const line = (await send("setBreakpoints",{source,breakpoints:[{line:15}]})).breakpoints[0];
  assert.ok(line.verified);
  assert.equal(await adapter.toggleInstruction(pc),true);
  const {breakpoints:[native]} = await send("setInstructionBreakpoints",{breakpoints:[{instructionReference:hex(pc)}]});
  assert.equal(native.id,line.id);
  assert.equal(await adapter.toggleInstruction(pc),false);
  assert.deepEqual(writes,[["set_bp",pc]]);
  await send("next");
  assert.deepEqual(messages.findLast(m=>m.event==="stopped").body.hitBreakpointIds,[line.id]);
  const packet = chatContext(adapter,pc);
  assert.deepEqual(packet.source_breakpoints,["main.c:15"]);
  assert.deepEqual(packet.instruction_breakpoints,[hex(pc)]);
  await send("setBreakpoints",{source,breakpoints:[]});
  await send("setInstructionBreakpoints",{breakpoints:[]});
  assert.deepEqual(writes,[["set_bp",pc]]);
  assert.equal(await adapter.toggleInstruction(pc),true);
  assert.deepEqual(writes,[["set_bp",pc],["clear_bp",pc]]);
});

test("指令与源码单步后，Chat 区分停机 PC、上一现场和浏览位置", async t=>{
  const {adapter,send,steps} = await launch(t);
  await send("stepIn",{granularity:"instruction"});
  const first = JSON.parse(snapshot(adapter));
  assert.equal(first.pc,hex(0x30004));
  assert.equal(first.instruction.line,15);
  await send("next");
  const frame = (await send("stackTrace")).stackFrames[0];
  const packet = chatContext(adapter,0x30008);
  assert.deepEqual(steps,[0x30000,0x30004,0x30008,0x3000c,0x3000e,0x30010]);
  assert.equal(packet.mode,"hardware");
  assert.equal(packet.simulated,false);
  assert.equal(packet.stop_id,3);
  assert.equal(packet.device_stop_id,76);
  assert.equal(packet.identity,adapter.session.identity);
  assert.equal(packet.previous.stop_id,first.stop_id);
  assert.equal(packet.previous.variables.counter,41);
  assert.equal(packet.variables.counter,42);
  assert.equal(packet.pc,frame.instructionPointerReference);
  assert.equal(packet.instruction.line,16);
  assert.equal(packet.browsing.address,hex(0x30008));
  assert.equal(packet.browsing.atCursor,false);
  assert.equal(chatContext(adapter,0x30012).browsing.atCursor,true);
});

test("AI 单步拒绝旧现场和重复请求，断开后不再暴露暂停快照", async t=>{
  const {adapter,send,steps,board,messages} = await launch(t);
  const old = adapter.session.identity;
  await send("next");
  assert.equal(await adapter.aiStep(old),false);
  const id=adapter.session.identity;
  const [,duplicate] = await Promise.all([adapter.aiStep(id),adapter.aiStep(id)]);
  assert.equal(duplicate,false);
  assert.deepEqual(steps,[0x30000,0x30004]);
  assert.equal(adapter.session.owner,"human");
  assert.equal(adapter.session.stop,3);
  await send("disconnect");
  await adapter.end();
  assert.equal(board.closed,1);
  assert.equal(messages.filter(m=>m.event==="terminated").length,1);
  assert.equal(snapshot(adapter),"");
  assert.deepEqual(chatContext(adapter,0x30008),{status:"no_session"});
  assert.equal(await adapter.aiStep(adapter.session.identity),false);
});

test("按源文件替换断点保留其他文件的槽，跨文件同一行号也能单步", async t=>{
  const {target,board,send,writes,adapter}=await launch(t);
  const main={path:target.paths["main.c"]};
  const helper={path:path.join(path.dirname(main.path),"helper.c")};
  // Simulate the adjacent instruction belonging to another compilation unit.
  const first=target.lines.get("main.c").get(15);
  const second=first+target.byAddress.get(first).size;
  target.paths["helper.c"]=helper.path;
  target.lines.set("helper.c",new Map([[15,second]]));
  target.byAddress.set(second,{...target.byAddress.get(second),file:"helper.c",line:15});
  const set=(source,lines)=>send("setBreakpoints",{source,lines});
  await set(main,[15]);
  await set(helper,[15]);
  assert.deepEqual(board.points,new Set([first,second]));
  assert.deepEqual([...adapter.session.breaks.keys()],["main.c:15","helper.c:15"]);
  await set(helper,[]);
  assert.deepEqual(writes,[["set_bp",first],["set_bp",second],["clear_bp",second]]);
  await send("next");
  await send("next");
  const frame=(await send("stackTrace")).stackFrames[0];
  assert.equal(frame.source.path,helper.path);
  assert.equal(frame.line,15);
  assert.equal(frame.instructionPointerReference,hex(second));
});

test("无 DWARF 行时保留指令断点，进入 ELF 外的 ROM 时仍可读取停机现场", async t=>{
  const {adapter,target,board,send}=await launch(t);
  const addr=target.entry;
  const row=target.byAddress.get(addr);
  target.byAddress.set(addr,{...row,file:undefined,line:undefined});
  assert.equal(await adapter.toggleInstruction(addr),true);
  assert.equal(await adapter.toggleInstruction(addr),true);
  const {breakpoints:[point]}=await send("setInstructionBreakpoints",{breakpoints:[{instructionReference:hex(addr)}]});
  assert.equal(point.verified,true);
  assert.equal(point.line,undefined);
  const rom=0x20000100;
  board.step=async()=>({pc:rom,stop_id:99});
  await send("stepIn",{granularity:"instruction"});
  const frame=(await send("stackTrace")).stackFrames[0];
  assert.equal(frame.name,"#0 "+hex(rom));
  assert.equal(frame.source,undefined);
  assert.equal(frame.line,0);
  assert.equal(frame.instructionPointerReference,hex(rom));
  assert.equal((await send("evaluate",{expression:"$pc"})).result,hex(rom));
  const packet=chatContext(adapter,rom);
  assert.equal(packet.instruction,null);
  assert.equal(packet.previous.function,"_start");
  assert.equal(packet.stack[0].function,hex(rom));
});

for(const [kind,label] of [["ram","RAM"],["flash_xip","Flash"]]) {
  test(kind+" 使用当前函数、对象符号和板级内存范围",async t=>{
    const {adapter,target,board,send,messages}=await launch(t,path.join(__dirname,"../hpm5151-project",kind+".elf"));
    await send("stepIn",{granularity:"instruction"});
    const frame=(await send("stackTrace")).stackFrames[0];
    assert.equal(frame.name,"#0 main()");
    assert.equal(chatContext(adapter,target.stopAddress).stack[0].function,"main");
    assert.ok(messages.some(m=>m.event==="output" && m.body.output.includes(label+" · ") && m.body.output.includes("回读一致")));
    const {variables}=await send("variables",{variablesReference:1});
    assert.deepEqual(variables.map(v=>v.name),target.variables.map(v=>v.name));
    assert.deepEqual(target.sampleVariables,[]);
    const prefix=kind==="ram"?"ram":"xip";
    assert.equal(await adapter.setSignals([prefix+"_triangle",prefix+"_gate"]),true);
    assert.equal(target.sampleVariables.length,2);
    for(const v of target.sampleVariables) {
      const result=await send("evaluate",{expression:v.name});
      assert.equal(result.memoryReference,hex(v.address));
      assert.equal(result.type,"uint32_t");
    }
    const calls=[];
    const reader=path=>async(address,length)=>{
      calls.push([address,length,path]);
      return Buffer.from(Array.from({length},(_,i)=>i));
    };
    board.read=reader("bus");
    board.cpuBytes=reader("cpu");
    for(const bank of target.plan.memoryMap) {
      const read=await send("readMemory",{memoryReference:hex(bank.end),offset:-3,count:3});
      assert.equal(read.address,hex(bank.end-3));
      assert.equal(read.data,Buffer.from([1,2,3]).toString("base64"));
      assert.deepEqual(calls.at(-1),[bank.end-4,4,bank.type==="ram"?"cpu":"bus"]);
      await assert.rejects(adapter.readMemory({memoryReference:hex(bank.end-1),count:2}),/RAM 或 Flash/);
    }
    assert.equal(calls.length,target.plan.memoryMap.length);
    await send("disconnect");
    assert.match(adapter.session.log[0].action,kind==="ram"?/复位运行板上程序/:/Flash 程序继续运行/);
  });
}

test("命中次数过滤只恢复当前一次硬件停机，重复同步保持计数且不发布中间现场",async t=>{
  const {adapter,target,send,board,messages,writes}=await launch(t);
  const pc=0x30004, args={source:{path:target.paths["main.c"]},breakpoints:[{line:15,hitCondition:"== 2"}]};
  const [{id}]=(await send("setBreakpoints",args)).breakpoints;
  const calls=[];
  board.control=async (action,params)=>{calls.push([action,params]);return {resumed:true}};
  adapter.schedule=()=>{};
  await send("continue");
  const hit={pc,reason:"trigger_hit",stop_id:77};
  await adapter.acceptStop(hit);
  assert.deepEqual(calls.at(-1),["resume",{if_stop_id:77}]);
  assert.equal(adapter.session.phase,"running");
  assert.equal(messages.filter(m=>m.event==="stopped").length,1);
  await send("setBreakpoints",args);
  await adapter.acceptStop({...hit,stop_id:78});
  const stops=messages.filter(m=>m.event==="stopped");
  assert.equal(stops.length,2);
  assert.deepEqual(stops.at(-1).body.hitBreakpointIds,[id]);
  assert.deepEqual(JSON.parse(snapshot(adapter)).hit_counts,[2]);
  assert.deepEqual(writes,[["set_bp",pc]]);
});

test("数据断点和日志点同时存在且触发来源不唯一时保留现场，明确命中日志点才自动继续",async t=>{
  const {adapter,target,send,board,messages}=await launch(t);
  const pc=0x30004, source={path:target.paths["main.c"]};
  await send("setBreakpoints",{source,breakpoints:[{line:15,logMessage:"filtered log"}]});
  board.watch=async()=>{};
  const {breakpoints:[data]}=await send("setDataBreakpoints",{breakpoints:[{dataId:"global:counter"}]});
  assert(data.verified);
  const calls=[];
  board.control=async (cmd,args)=>{calls.push([cmd,args]);return {resumed:true}};
  adapter.schedule=()=>{};
  await send("continue");
  const hit=async(id,attribution)=>{
    const obs={pc,reason:"trigger_hit",stop_id:id};
    await adapter.acceptStop(obs,{stop:{id,event:{...obs,attribution}}});
  };
  await hit(71,{type:"inferred",point:pc});
  assert.deepEqual(calls.at(-1),["resume",{if_stop_id:71}]);
  assert.equal(adapter.session.phase,"running");
  const n=calls.length;
  await hit(72,{type:"ambiguous",candidates:[pc,adapter.globals.get("counter").address]});
  assert.equal(adapter.session.phase,"paused");
  const snap=JSON.parse(snapshot(adapter));
  assert.match(snap.breakpoint_error,/无法确定/);
  assert.equal(snap.logpoints.length,1);
  assert.equal(snap.data_breakpoint,undefined);
  assert.equal(calls.length,n);
  const stop=messages.findLast(e=>e.event==="stopped").body;
  assert.equal(stop.reason,"pause");
  assert.equal(stop.hitBreakpointIds,undefined);
});

test("条件无法求值时暂停并展示错误，不会静默跳过用户断点",async t=>{
  const {adapter,target,send,board,messages}=await launch(t);
  const pc=0x30004,source={path:target.paths["main.c"]};
  await send("setBreakpoints",{source,breakpoints:[{line:15,condition:"missing > 1"}]});
  board.control=async()=>({resumed:true});
  board.registers=async()=>({pc});
  adapter.debugInfo.capture=async()=>{};
  adapter.debugInfo.frame=()=>({});
  adapter.debugInfo.evaluate=async()=>{throw Error("找不到 missing")};
  adapter.schedule=()=>{};
  await send("continue");
  await adapter.acceptStop({pc,reason:"trigger_hit",stop_id:90});
  assert.equal(adapter.session.phase,"paused");
  const state=JSON.parse(snapshot(adapter));
  assert.equal(state.breakpoint_error,"找不到 missing");
  assert.deepEqual(state.hit_counts,[1]);
  assert.match(messages.findLast(m=>m.body?.category==="stderr").body.output,/missing/);
});

test("原生 DAP 的 launch/attach 与已选择的操作不同时，在打开探针前拒绝",async()=>{
  let opened=false;
  for(const request of ["launch","attach"]){
    const stub={target:{request},board:{open(){opened=true}}};
    await assert.rejects(HardwareAdapter.prototype.request.call(stub,
      request==="attach"?"launch":"attach",{},()=>{}),/请求与当前配置不一致/);
    assert.equal(opened,false);
  }
});


test("函数入口、源码、指令和 Insight 共用触发器，移除顺序不影响规则与调用次数",async t=>{
  const {adapter,target,send,writes}=await launch(t);
  const address=0x30004,source={path:target.paths["main.c"]};
  adapter.functions.push({name:"update",address,size:10,type:"FUNC"});
  const config={breakpoints:[{name:"update",hitCondition:"== 2"}]};
  assert.equal((await send("initialize")).supportsFunctionBreakpoints,true);
  const [bp]=(await send("setFunctionBreakpoints",config)).breakpoints;
  assert.equal(bp.id,address);
  assert.equal(bp.source.path,source.path);
  assert.equal(bp.verified,true);
  assert.equal((await adapter.decide({pc:address})).halt,false);
  await send("setBreakpoints",{source,breakpoints:[{line:15}]});
  await adapter.toggleInstruction(address);
  await send("setInstructionBreakpoints",{breakpoints:[{instructionReference:hex(address)}]});
  await send("setFunctionBreakpoints",config);
  const packet=chatContext(adapter,address);
  assert.deepEqual(packet.function_breakpoints,[{name:"update",address:hex(address)}]);
  assert.deepEqual(packet.instruction_breakpoints,[hex(address)]);
  await send("setInstructionBreakpoints",{breakpoints:[]});
  await send("setBreakpoints",{source,breakpoints:[]});
  await adapter.toggleInstruction(address);
  assert.deepEqual(writes,[["set_bp",address]]);
  assert.equal(adapter.userPoint(address),true);
  const hit=await adapter.decide({pc:address});
  assert.deepEqual(hit.counts,[2]);
  assert.equal(hit.halt,true);
  await adapter.land(await adapter.board.capture({pc:address,stop_id:12}),"pause",hit);
  assert.equal(adapter.session.reason,"硬件断点");
  await send("setFunctionBreakpoints",{breakpoints:[]});
  assert.equal(adapter.userPoint(address),false);
  assert.deepEqual(writes,[["set_bp",address],["clear_bp",address]]);
});

test("函数断点按 ELF 实际入口设置，缺失符号和无效规则都不会占用槽",async t=>{
  const {adapter,target,send,writes}=await launch(t);
  const specs=[{name:"_start"},{name:"missing"},{name:"counter"}];
  const {breakpoints}=await send("setFunctionBreakpoints",{breakpoints:specs});
  assert.deepEqual(breakpoints.map(p=>p.verified),[true,false,false]);
  assert.equal(breakpoints[0].instructionReference,hex(target.entry));
  assert.deepEqual(writes,[["set_bp",target.entry]]);
  const result=await send("setFunctionBreakpoints",{breakpoints:[{name:"_start",hitCondition:"% 0"}]});
  assert.equal(result.breakpoints[0].verified,false);
  assert.equal(adapter.session.functionBreaks.size,0);
  assert.deepEqual(writes.at(-1),["clear_bp",target.entry]);
});

test("DAP 寄存器分组字段与调试记录共用停机快照，浏览陷阱 PC 保留真正的停机位置",async t=>{
  const {adapter,board,send,target,writes}=await launch(t);
  const scene=await board.capture({pc:target.entry,stop_id:101});
  Object.assign(scene.registers,{mcause:0x80000007,mepc:0x30004,mtval:0,x1:0,x2:0,mstatus:0,mtvec:0});
  await adapter.land(scene,"pause");
  const registers=()=>send("variables",{variablesReference:2});
  const mcause=(await registers()).variables.find(v=>v.name==="mcause");
  assert(mcause.variablesReference>2);
  assert.equal(mcause.value,"0x80000007");
  assert.equal((await registers()).variables.find(v=>v.name==="mcause").variablesReference,mcause.variablesReference);
  const nested=await send("variables",{variablesReference:mcause.variablesReference});
  assert.deepEqual(nested.variables.map(v=>v.value),["1","7","M 模式定时器中断"]);
  const field=await send("variables",{variablesReference:mcause.variablesReference,start:1,count:1});
  assert.equal(field.variables[0].name,"Code");
  assert.equal(field.variables.length,1);
  assert.deepEqual(writes,[]);
  const packet=chatContext(adapter,0x30004);
  assert.equal(packet.reason,"暂停");
  assert.equal(packet.pc,hex(target.entry));
  assert.equal(packet.trap_csr.mepc.address,hex(0x30004));
  assert.equal(packet.trap_csr.mepc.line,15);
  assert.equal(packet.trap_csr.kind,"interrupt");
  await adapter.land(scene,"step");
  await assert.rejects(adapter.debugInfo.children({variablesReference:mcause.variablesReference}),/过期/);
  adapter.session.phase="running";
  const running=chatContext(adapter,0x30004);
  assert.equal(running.trap_csr,undefined);
  assert.deepEqual(running.last_stop.trap_csr,packet.trap_csr);
});

test("监视里 x15 是同名变量，$x15 和 $a5 是寄存器，从寄存器复制的表达式不会被遮蔽",async t=>{
  const {adapter,send}=await launch(t);
  const scene=adapter.session.scene;
  scene.variables.x15=17;
  scene.variables.a5=23;
  scene.registers.x15=666;
  const regs=(await send("variables",{variablesReference:2})).variables;
  const globals=(await send("variables",{variablesReference:1})).variables;
  const reg=regs.find(r=>r.name==="x15"), symbol=globals.find(r=>r.name==="x15");
  assert.equal(reg.evaluateName,"$x15");
  assert.equal(symbol.evaluateName,"x15");
  assert.equal(reg.memoryReference,undefined);
  assert(!regs.some(r=>r.name==="counter"));
  for(const [expression,expected] of [["x15",17],["a5",23],["$x15",666],["$a5",666]]){
    const r=await send("evaluate",{expression,context:"watch"});
    assert.equal(Number(r.result),expected,expression);
  }
  const frame=adapter.debugInfo.frame();
  frame.items=[{name:"x15",typeName:"int",raw:42,scalarKind:"int",byteSize:4}];
  assert.equal((await send("evaluate",{expression:"x15",context:"watch"})).result,"42");
  assert.equal((await send("evaluate",{expression:"$x15",context:"watch"})).result,hex(666));
});


test("Insight RV32 别名在 32 个通用寄存器、原生 Watch 与调试记录中完全一致",async t=>{
  const {coreAliases}=require("../native/insight-registers.js");
  const {alias}=require("../native/assistant.js");
  const {adapter,send}=await launch(t);
  assert.equal(coreAliases.length,32);
  assert.equal(new Set(coreAliases).size,32);
  for(const [i,abi] of coreAliases.entries()){
    const reg="x"+i;
    assert.equal(alias(reg),abi);
    adapter.session.scene.registers[reg]=i;
    const result=await send("evaluate",{expression:"$"+abi,context:"watch"});
    assert.equal(result.result,hex(i),reg);
  }
});


test("启动失败先释放硬件，再向编辑器返回失败与结束事件",async t=>{
  const elfPath=hardwareElf;
  const target=buildHardwareTarget({profile:"hpm5151",probe:"PXOB-TEST",request:"launch",
    elfPath,imageFingerprint:hardwareImage(elfPath,"hpm5100evk").fingerprint},null,4);
  const trace=[];
  const board=new Board(target,{async call(){assert.fail("no hardware traffic")}});
  board.open=async()=>{throw Error("launch failed")};
  board.disconnect=async()=>{await Promise.resolve();trace.push("released")};
  class EventEmitter {event=fn=>{this.fire=fn};dispose(){}}
  const adapter=new HardwareAdapter({EventEmitter,window:{showErrorMessage:assert.fail}},target,()=>{},board);
  t.after(()=>adapter.end());
  adapter.onDidSendMessage(m=>trace.push(m.event??[m.command,m.success,m.message]));
  adapter.handleMessage({type:"request",seq:1,command:"launch"});
  await adapter.queue;
  assert.deepEqual(trace,["released",["launch",false,"连接探针 · "+target.plan.chip+" · "+target.access+" · launch failed"],"terminated"]);
  await adapter.end();
  assert.equal(trace.filter(e=>e==="released").length,1);
});


test("DAP burst shares a guarded instruction batch and leaves old samples historical",async t=>{
  const {adapter,board,messages}=await launch(t);
  const start=adapter.session.scene.pc,old=adapter.session.identity;
  adapter.live.data.memory={...adapter.live.stamp(),valid:true,bytes:[1,2]};
  const steps=[];
  board.step=async(pc,guard,count)=>{
    steps.push({pc,guard,count});
    return {pc:pc+4,stop_id:70+steps.length,reason:"single_step"};
  };
  const requests=Array.from({length:18},(_,i)=>501+i);
  for(const seq of requests)adapter.handleMessage({seq,type:"request",command:"stepIn",
    arguments:{threadId:1,granularity:"instruction"}});
  await adapter.queue;
  assert.deepEqual(steps,[8,8,2].map((count,i)=>({pc:start+4*i,guard:{if_stop_id:70+i},count})));
  assert.deepEqual(messages.filter(m=>m.request_seq>=501 && m.success).map(m=>m.request_seq),requests);
  const snap=chatContext(adapter);
  assert.equal(snap.device_stop_id,73);
  assert.equal(snap.instruments.memory.freshness,"historical");
  assert.equal(snap.instruments.memory.stop_identity,old);
});


test("全局变量按需读取，Watch 共用同一次停机的值",async t=>{
  const {send,adapter,board,target}=await launch(t);
  let reads=0;
  const address=target.ram;
  adapter.globals.set("late",{name:"late",address,size:4});
  board.cpuBytes=board.read=async(_,n)=>{reads++;return Buffer.alloc(n,1)};
  const {variables}=await send("variables",{variablesReference:1});
  const item=variables.find(v=>v.name==="late");
  assert.equal(item.presentationHint.lazy,true);
  assert.equal(reads,0);
  const [resolved]=(await send("variables",{variablesReference:item.variablesReference})).variables;
  assert.equal(Number(resolved.value),0x1010101);
  assert.equal((await send("evaluate",{expression:"late"})).result,resolved.value);
  assert.equal(reads,1);
});

test("Cortex-M 异常中的堆栈 PC 和写入数据的指令各自定位",async()=>{
  const {exceptionContext,storeWriter}=require("../native/arm-stop.cjs");
  const ram=0x20000000;
  const target={plan:{isa:"Armv7-M",ramRanges:[{start:ram,end:ram+0x1000}]},
    byAddress:new Map([[0x802,{address:0x802,size:2,bytesHex:"08 60",mnemonic:"str",operands:"r0, [r1]",file:"control.c",line:5}]])};
  const board={exact:async()=>[0x8200,0x40000000,0,0,ram],cpuBytes:async(sp,n)=>{
    assert.equal(sp,ram);
    const data=Buffer.alloc(n);
    data.writeUInt32LE(0x802,24);
    data.writeUInt32LE(0x01000000,28);
    return data;
  }};
  const fault=await exceptionContext(target,board,{pc:0x900,xpsr:3,lr:0xfffffffd,psp:ram});
  assert.equal(fault.stacked.pc,hex(0x802));
  assert.equal(fault.status.bfar,hex(ram));
  assert.ok(fault.flags.includes("CFSR.PRECISERR"));
  const writer=storeWriter(target,{pc:0x804,registers:{r1:ram}},{address:hex(ram),size:4,accessType:"write"});
  assert.equal(writer.line,5);
});

test("跨传输分块的非对齐内存读取只返回请求的字节",async()=>{
  const target={plan:{machine:40,memoryMap:[{start:0,end:0x10000}]}};
  const source=Buffer.alloc(0x10000);
  for(let i=0;i<source.length;i++)source[i]=i%251;
  const board={read:async(at,n)=>{assert.ok(n<=4096);return source.subarray(at,at+n)}};
  const result=await HardwareAdapter.prototype.readMemory.call({target,session:{phase:"paused"},board},
    {memoryReference:"0x01",count:8192});
  assert.deepEqual(Buffer.from(result.data,"base64"),source.subarray(1,8193));
});

test("暂停编辑更新当前现场，保留停机编号和历史，不产生新停机",async t=>{
  const {adapter,send,board,messages}=await launch(t);
  const s=adapter.session,{identity,stop}=s,pc=s.scene.pc;
  const events=()=>messages.filter(m=>m.event==="stopped").length;
  const count=events();
  let x15=0,counter=41,peripheral=0;
  board.client.call=async(method,args)=>{
    if(method==="register_batch"){
      assert.equal(args.ops[0].name,"x15");
      x15=args.ops[0].value;
      return {};
    }
    assert.equal(method,"memory_write");
    const raw=Buffer.from(args.data_base64,"base64");
    if(args.path==="exact")peripheral=raw.readUInt32LE();
    else counter=raw.readUInt32LE();
    return {address:args.address,written_bytes:raw.length};
  };
  board.capture=async({stop_id})=>({pc,deviceStop:stop_id,registers:{pc,x15},variables:{counter}});
  await send("setVariable",{variablesReference:2,name:"x15",value:"0x2A"});
  assert.equal(x15,42);
  await send("setExpression",{expression:"counter",value:"45"});
  assert.equal(counter,45);
  assert.equal(JSON.parse(snapshot(adapter)).variables.counter,45);
  const bank=adapter.live.peripherals;
  bank.entries=[{name:"PORT.CTRL",r:{address:0x40000000,access:"RW",sizeBits:32,
    fields:[{name:"EN",lsb:3,bitWidth:1,access:"RW"}]}}];
  board.readPeripheral=async()=>1;
  await send("evaluate",{context:"repl",expression:"set @PORT.CTRL.EN = 1"});
  assert.equal(peripheral,9);
  assert.notEqual(s.identity,identity);
  assert.equal(s.stop,stop);
  assert.equal(events(),count);
});

test("快速继续时旧帧 scopes 不读运行中的目标，也不绑定到下一次停机",async t=>{
  const {adapter,send}=await launch(t);
  const frameId=(await send("stackTrace",{threadId:1})).stackFrames[0].id;
  assert.ok((await send("scopes",{frameId})).scopes.length);
  adapter.session.phase="running";
  try{assert.deepEqual(await send("scopes",{frameId}),{scopes:[]})}
  finally{adapter.session.phase="paused"}
  await send("stepIn",{threadId:1,granularity:"instruction"});
  const current=(await send("stackTrace",{threadId:1})).stackFrames[0].id;
  assert.notEqual(current,frameId);
  assert.deepEqual(await send("scopes",{frameId}),{scopes:[]});
  assert.ok((await send("scopes",{frameId:current})).scopes.length);
  await assert.rejects(adapter.request("scopes",{frameId:current+100000},()=>{}),/调用栈已更新/);
});
