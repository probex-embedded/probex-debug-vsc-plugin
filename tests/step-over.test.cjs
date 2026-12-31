"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter,once}=require("node:events");
const {callReturnAddress}=require("../native/call-site.cjs");
const {taskContext}=require("../native/step-context.cjs");
const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
const {Board}=require("../native/hardware.cjs");
const {chatContext}=require("../native/chat.cjs");
const {hex}=require("../prototype/session.js");

test("从小端指令位识别 RV32 和 Thumb 调用，忽略反汇编别名",()=>{
  const decode=(machine,bytesHex,size=bytesHex.replace(/\s/g,"").length/2)=>
    callReturnAddress(machine,{address:0x80000002,bytesHex,size,mnemonic:"ret"});
  for(const [machine,calls,other] of [
    [243,[
      "ef 00 00 00","ef 02 00 00", // JAL ra / t0
      "e7 80 00 02","e7 82 00 02", // JALR ra / t0
      "01 20","fd 3f","82 90","82 9f" // C.JAL, C.JALR x1 / x31
    ],[
      "6f 00 00 00","6f 01 00 00","67 80 00 00","e7 90 00 00","97 00 00 00",
      "01 a0","82 80","02 90","86 90" // C.J, C.JR, C.EBREAK, C.ADD
    ]],
    [40,[
      "00 f0 00 f8","00 f0 00 e8","98 47" // BL, BLX immediate and register
    ],[
      "00 f0 00 b8","00 f0 01 e8","18 47","70 47" // B.W, invalid BLX, BX
    ]]
  ]){
    for(const code of calls)assert.equal(decode(machine,code),0x80000002+code.split(" ").length,code);
    for(const code of other)assert.equal(decode(machine,code),undefined,code);
  }
  assert.equal(decode(0,"ef000000"),undefined);
  assert.equal(decode(243,"ef 00",4),undefined);
  assert.equal(decode(243,"ef 00 00 00",2),undefined);
  assert.equal(decode(243,"ef 00 00 00 ?",4),undefined);
  assert.equal(decode(243,"ef 00 00 ??",4),undefined);
  assert.equal(callReturnAddress(243,{address:0,size:4}),undefined);
  assert.equal(callReturnAddress(243,undefined),undefined);
  assert.equal(callReturnAddress(243,{address:0xfffffffe,size:2,bytesHex:"0120"}),0);
});

// Synthetic DWARF: AUIPC + JALR and the loop back edge all share line 12.
// Keep Board.step, point, disconnect and the adapter's real polling queue.
const start=0x100,call=0x104,ret=0x108,entry=0x120,body=0x122;
const spA=0x200800,spB=0x201800;
const kernel={name:"freertos_restore_context_from_stack",type:"FUNC",address:0x500,size:8};
const current={name:"pxCurrentTCB",type:"OBJECT",address:0x200004,size:4};
const scheduler={...current,name:"xSchedulerRunning",address:0x200008};
const ramRanges=[{start:0x200000,end:0x202000,bus:0x220000}];
const tcbA=0x200100,tcbB=0x201100;
async function launch(t,{returnLine=12,entryLine=24,slots=4,slotError="no slots",fail,
  callSp=spA,triggers=[],failSpAt,tasks,running=1,rejectGuard=false,taskPointer,kernelSymbols}={}){
  const file="loop.c",source={path:"/src/loop.c"};
  // The prologue variant subtracts 16 from sp before reaching the call.
  const first=callSp===spA?"97 00 00 00":"13 01 01 ff";
  const rows=[
    [start,first,12],[call,"e7 80 00 02",12],[ret,"e5 bf",returnLine],
    [entry,"01 00",entryLine],[body,"82 80",25]
  ].map(([address,bytesHex,line])=>({address,file,line,bytesHex,size:bytesHex.split(" ").length}));
  const lines=new Map();
  for(const r of rows)if(!lines.has(r.line))lines.set(r.line,r.address);
  const target={
    request:"launch",hardware:true,generation:1,plan:{ranges:[],ramRanges},probe:{address:"fixture"},
    entry:start,variables:[],paths:{[file]:source.path},lines:new Map([[file,lines]]),
    byAddress:new Map(rows.map(r=>[r.address,r])),
    image:{machine:243,name:"loop.elf",symbols:[
      {type:"FUNC",name:"caller",address:start,size:10},{type:"FUNC",name:"callee",address:entry,size:4}
    ]}
  };
  if(taskPointer!==undefined)target.image.monitor={taskPointer};
  if(kernelSymbols)target.image.symbols.push(...kernelSymbols);
  else if(tasks && taskPointer===undefined)target.image.symbols.push(kernel,current,scheduler);
  const actions=[],writes=[],messages=[],errors=[],reads=[],captures=[],words=[],guards=[];
  const events=new EventEmitter();
  let pc=start,state="halted",seq=0,sp=spA,hits=0;
  const successors=new Map([[start,call],[call,entry],[entry,body],[body,ret],[ret,start]]);
  const advance=()=>{pc=successors.get(pc)};
  const board=new Board(target,{
    close(){actions.push("closed")},
    async call(method,{action,address,kind,group,names,path,width,length,format,if_stop_id}){
      if(method==="memory_read"){
        assert.deepEqual([state,path,width,length,format],["halted","progbuf",4,4,"base64"]);
        words.push(Number(address));
        const value=Number(address)===scheduler.address?running:tasks[hits];
        const bytes=Buffer.alloc(4);
        bytes.writeUInt32LE(value);
        return {address,data:bytes.toString("base64")};
      }
      if(method==="register_dump"){
        assert.equal(state,"halted");
        assert.equal(group,"custom");
        assert.deepEqual(names,["x2"]);
        reads.push([pc,sp]);
        return {registers:pc===failSpAt?{}:{x2:{dec:sp}}};
      }
      actions.push(action);
      if(action===fail){fail=undefined;throw Error("transport: "+action)}
      if(method==="breakpoints"){
        assert.equal(kind,"hardware");
        if(action==="set_bp" && board.points.size>=slots)throw Error(slotError);
        writes.push([action,Number(address)]);
        return;
      }
      if(method==="session_manage")return;
      assert.equal(method,"core_control");
      switch(action){
        case "step":advance();if(pc===call)sp=callSp;break;
        case "resume":
          if(hits){
            guards.push(if_stop_id);
            if(rejectGuard)return {result:{guard_accepted:false}};
          }
          state="running";
          advance();
          if(hits)events.emit("skipped",hits);
          break;
        case "halt":state="halted";break;
        case "wait_stop":
          // Script only externally visible trigger hits. A scheduler can
          // switch stacks before executing another instruction at the same PC.
          if(hits<triggers.length)[pc,sp]=triggers[hits];
          else for(let i=0;i<rows.length && !board.points.has(pc);i++)advance();
          assert(board.points.has(pc),"No active hardware trigger");
          hits++;
          state="halted";
          break;
        case "status":break;
        default:assert.fail(action);
      }
      return {result:{state,stopped:state==="halted",observation:{pc:hex(pc),stop_id:100+hits,
        reason:action==="step"?"single_step":"trigger_hit"}}};
    }
  });
  board.capture=async obs=>{
    captures.push([pc,sp]);
    return {pc:Number(obs.pc),registers:{pc,x2:sp},variables:{}};
  };
  board.open=async()=>{
    board.opened=true;
    board.originalState=state;
    return board.capture({pc});
  };
  class Output {
    fire(m){messages.push(m);if(m.event)events.emit(m.event,m.body)}
  }
  const adapter=new HardwareAdapter({EventEmitter:Output,window:{showErrorMessage:m=>errors.push(m)}},
    target,()=>{},board);
  t.after(async()=>{
    await adapter.end();
    assert.deepEqual(errors,[]);
    assert.equal(board.points.size,0);
    assert.equal(actions.at(-1),"closed");
  });
  async function send(command,args={}){
    adapter.handleMessage({type:"request",seq:++seq,command,arguments:args});
    await adapter.queue;
    const replies=messages.filter(m=>m.request_seq===seq);
    assert.equal(replies.length,1,command);
    assert(replies[0].success,replies[0].message);
    return replies[0].body;
  }
  async function stopped(address,reason){
    if(adapter.session.phase==="running")await once(events,"stopped",{signal:AbortSignal.timeout(2000)});
    const stop=messages.findLast(m=>m.event==="stopped").body;
    assert.equal(stop.reason,reason);
    assert.deepEqual(stop.hitBreakpointIds,reason==="breakpoint"?[address]:undefined);
    const [frame]=(await send("stackTrace",{threadId:1})).stackFrames;
    assert.equal(frame.instructionPointerReference,hex(address));
    const symbol=address>=entry?"callee":"caller";
    assert.equal(adapter.session.scene.frames[0].function,symbol);
    assert.equal(frame.name,"#0 "+symbol+"()");
    assert.equal(adapter.returnPc,undefined);
    return frame;
  }
  const line=(...lines)=>send("setBreakpoints",{source,lines});
  const instruction=(...pcs)=>send("setInstructionBreakpoints",{
    breakpoints:pcs.map(pc=>({instructionReference:hex(pc)}))
  });
  await send("initialize");await send("launch");await send("configurationDone");
  const skipped=()=>once(events,"skipped",{signal:AbortSignal.timeout(2000)}).then(([n])=>n);
  return {adapter,board,actions,writes,messages,errors,send,stopped,line,instruction,skipped,reads,captures,words,guards};
}

test("F10 在 AUIPC 后识别 JALR，同一行返回只上报一次 step，临时槽不进入用户现场",async t=>{
  const {adapter,send,actions,writes,messages,stopped}=await launch(t);
  await send("next",{granularity:"line"});
  assert.deepEqual(actions,["step","set_bp","resume"]);
  const context=chatContext(adapter,ret);
  assert.equal(context.status,"running");
  assert.deepEqual(context.instruction_breakpoints,[]);
  assert.deepEqual(context.source_breakpoints,[]);
  assert.equal((await stopped(ret,"step")).line,12);
  assert.deepEqual(writes,[["set_bp",ret],["clear_bp",ret]]);
  assert.deepEqual(messages.filter(m=>m.event==="stopped").map(m=>m.body.reason),["entry","step"]);
  assert.equal(chatContext(adapter,ret).previous.pc,hex(start));
});

test("同一行先调整 SP 再递归调用，F10 仅接受调用指令处的栈帧",async t=>{
  const callSp=spA-16;
  const triggers=[64,48,32,16,0].map(depth=>[ret,callSp-depth]);
  const {adapter,send,stopped,reads,captures,writes,messages}=await launch(t,{callSp,triggers});
  await send("next");
  await stopped(ret,"step");
  assert.deepEqual(reads,[[call,callSp],...triggers]);
  assert.deepEqual(captures,[[start,spA],[ret,callSp]]);
  assert.deepEqual(writes,[["set_bp",ret],["clear_bp",ret]]);
  assert.deepEqual(messages.filter(m=>m.event==="stopped").map(m=>m.body.reason),["entry","step"]);
  assert.equal(messages.filter(m=>m.event==="continued").length,1);
  const context=chatContext(adapter,ret);
  assert.equal(context.stop_id,2);
  assert.equal(context.previous.registers.x2,spA);
  assert.equal(context.registers.x2,callSp);
});

test("其他任务多次返回同一个 PC，SP 比发起任务大或小都不能提前结束 F10",async t=>{
  const triggers=[spB,spB,spA-0x500,spB,spA].map(sp=>[ret,sp]);
  const {send,stopped,reads,captures,writes,actions}=await launch(t,{triggers,slots:1});
  await send("next",{granularity:"instruction"});
  await stopped(call,"step");
  await send("next");
  await stopped(ret,"step");
  assert.deepEqual(reads,triggers,"直接从调用处单步应复用停机现场的 x2");
  assert.deepEqual(captures,[[start,spA],[call,spA],[ret,spA]]);
  assert.deepEqual(writes,[["set_bp",ret],["clear_bp",ret]]);
  assert.equal(actions.filter(a=>a==="resume").length,triggers.length);
});

test("FreeRTOS 同一 SP 的其他任务不能结束 F10，恢复时逐次匹配 ProbeX 停机编号",async t=>{
  const {adapter,send,stopped,words,guards}=await launch(t,{tasks:[tcbA,tcbB,tcbB,tcbA]});
  await send("next");
  await stopped(ret,"step");
  assert.deepEqual(words,[scheduler.address,...Array(5).fill(current.address)]);
  assert.deepEqual(guards,[101,102]);
  assert.deepEqual(adapter.session.scene.stepOver,{sp:hex(spA),task:hex(tcbA),skipped:2});
});

test("RTOS 的当前任务改变后，即使返回地址和 SP 一样也要等到原线程",async t=>{
  for(const [root,marker] of [["rt_current_thread","rt_schedule"],["_tx_thread_current_ptr","_tx_thread_created_ptr"],
    ["OSTCBCurPtr","OSTickCtr"],["g_running_tasks","g_tcbinfo"],["_kernel","_kernel_thread_info_offsets"]]){
    await t.test(root,async t=>{
      const kernelSymbols=[{...current,name:root},{...kernel,name:marker}];
      const {adapter,send,stopped,words,guards}=await launch(t,{
        kernelSymbols,taskPointer:current.address,tasks:[tcbA,tcbB,tcbB,tcbA]});
      await send("next");
      await stopped(ret,"step");
      assert.deepEqual(words,Array(5).fill(current.address));
      assert.deepEqual(guards,[101,102]);
      assert.deepEqual(adapter.session.scene.stepOver,{sp:hex(spA),task:hex(tcbA),skipped:2});
    });
  }
});

test("启动调度器之前创建任务，即使 pxCurrentTCB 改变也只按 SP 单步",async t=>{
  const {send,stopped,words}=await launch(t,{tasks:[tcbA,tcbB],running:0});
  await send("next");
  await stopped(ret,"step");
  assert.deepEqual(words,[scheduler.address]);
});

test("缺少内核标记、当前任务符号歧义或地址无效时不安装任务读取器",()=>{
  for(const symbols of [[current,scheduler],[kernel,current,{...current,address:0x200010}],
      ...[{size:8},{type:"FUNC"},{address:0x200001},{address:ramRanges[0].end}].map(
        fields=>[kernel,{...current,...fields}])]){
    assert.equal(taskContext({image:{symbols},plan:{ramRanges}}),undefined);
  }
});

for(const rejectGuard of [false,true]){
  test((rejectGuard?"ProbeX 拒绝恢复":"任务指针失效")+"时暂停并撤销临时点，不重试恢复",async t=>{
    const {send,stopped,guards,errors,board}=await launch(t,{tasks:[tcbA,rejectGuard?tcbB:0,tcbA],rejectGuard});
    await send("next");
    await stopped(ret,"pause");
    assert.deepEqual(guards,rejectGuard?[101]:[]);
    assert.match(errors.shift(),rejectGuard?/停机位置/:/FreeRTOS/);
    assert.equal(board.points.size,0);
  });
}

for(const [label,origin] of [["源码",start],["指令",call]]){
  test("从已命中的"+label+"断点 F10，跳过其他栈重复命中的起始断点并保留它",async t=>{
    const triggers=[[origin,spA],[origin,spB],[ret,spB],[origin,spA-32],[ret,spA-32],[ret,spA]];
    const {send,stopped,board,line,instruction,captures,adapter}=await launch(t,{triggers,slots:2});
    if(origin===start)await line(12);
    else await instruction(origin);
    await send("continue");
    await stopped(origin,"breakpoint");
    await send("next");
    await stopped(ret,"step");
    assert.deepEqual(captures,[[start,spA],[origin,spA],[ret,spA]]);
    assert.deepEqual([...board.points],[origin]);
    assert.equal(chatContext(adapter,ret).previous.pc,hex(origin));
    await send("continue");
    await stopped(origin,"breakpoint");
  });
}

for(const kind of ["source","instruction","insight"]){
  test("其他栈命中返回地址的 "+kind+" 用户断点时，F10 必须停下",async t=>{
    const triggers=[[ret,spB],[ret,spA]];
    const {send,stopped,board,line,instruction,adapter,captures}=await launch(t,{returnLine:13,triggers});
    if(kind==="source")await line(13);
    if(kind==="instruction")await instruction(ret);
    if(kind==="insight")await adapter.toggleInstruction(ret);
    await send("next");
    await stopped(ret,"breakpoint");
    assert.deepEqual(captures,[[start,spA],[ret,spB]]);
    assert(board.points.has(ret));
  });
}

test("F10 过滤其他任务返回后，新添加的函数内断点仍优先",async t=>{
  const triggers=[[ret,spB],[body,spB-16],[ret,spA]];
  const {send,stopped,skipped,line,board,captures}=await launch(t,{triggers});
  await send("next");
  assert.equal(await skipped(),1);
  await line(25);
  await stopped(body,"breakpoint");
  assert.deepEqual(captures,[[start,spA],[body,spB-16]]);
  assert.deepEqual([...board.points],[body]);
});

for(const command of ["pause","disconnect"]){
  test("多轮其他任务触发临时断点后仍能 "+command+"，不发布虚假的 step",async t=>{
    const triggers=[[ret,spB],[ret,spB],[ret,spB],[ret,spA]];
    const {adapter,send,skipped,board,messages,writes}=await launch(t,{triggers});
    await send("next");
    for(let n=1;n<=3;n++)assert.equal(await skipped(),n);
    await send(command);
    assert.equal(adapter.session.phase,command==="pause"?"paused":"detached");
    assert.equal(adapter.returnPc,undefined);
    assert.equal(board.points.size,0);
    assert.deepEqual(writes,[["set_bp",ret],["clear_bp",ret]]);
    assert.deepEqual(messages.filter(m=>m.event==="stopped").map(m=>m.body.reason),
      command==="pause"?["entry","pause"]:["entry"]);
  });
}

for(const failSpAt of [call,ret]){
  test("F10 在"+(failSpAt===call?"调用前":"返回时")+"读取 x2 失败，暂停并回收临时断点",async t=>{
    const {send,stopped,board,errors,actions}=await launch(t,{failSpAt,triggers:[[ret,spB]]});
    await send("next");
    await stopped(failSpAt,"pause");
    assert.match(errors.shift(),/x2/);
    assert.equal(board.points.size,0);
    assert.equal(actions.filter(a=>a==="resume").length,failSpAt===call?0:1);
  });
}

test("F11 在调用与入口共享同一源码行时也停在被调函数第一条指令",async t=>{
  const {send,actions,stopped}=await launch(t,{entryLine:12});
  await send("stepIn");
  await stopped(entry,"step");
  assert.deepEqual(actions,["step","step"]);
});

for(const command of ["next","stepIn"]){
  test(command+" 的指令粒度每次只执行一条，遇到调用也不设返回断点",async t=>{
    const {send,actions,stopped}=await launch(t);
    await send(command,{granularity:"instruction"});
    await stopped(call,"step");
    await send(command,{granularity:"instruction"});
    await stopped(entry,"step");
    assert.deepEqual(actions,["step","step"]);
  });
}

test("F10 与返回地址的已有源码断点共用唯一的槽，命中后仍归用户所有",async t=>{
  const {send,stopped,line,writes,board}=await launch(t,{returnLine:13,slots:1});
  await line(13);
  await send("next");
  await stopped(ret,"breakpoint");
  assert.deepEqual(writes,[["set_bp",ret]]);
  assert(board.points.has(ret));
  await line();
  assert.deepEqual(writes.at(-1),["clear_bp",ret]);
});

test("运行中撤掉源码和 Insight 引用不丢临时槽，用户新加的指令断点接管返回地址",async t=>{
  const {adapter,send,stopped,line,instruction,writes}=await launch(t,{returnLine:13});
  await line(13);
  await send("next");
  await line();
  assert(await adapter.toggleInstruction(ret));
  assert(await adapter.toggleInstruction(ret));
  await instruction(ret);
  await stopped(ret,"breakpoint");
  assert.deepEqual(writes,[["set_bp",ret]]);
  await instruction();
  assert.deepEqual(writes.at(-1),["clear_bp",ret]);
});

test("被调函数内的 F9 先命中，清除临时槽，继续后只命中用户断点",async t=>{
  const {send,stopped,line,board,writes}=await launch(t);
  await line(25);
  await send("next");
  await stopped(body,"breakpoint");
  assert.deepEqual([...board.points],[body]);
  assert.deepEqual(writes,[["set_bp",body],["set_bp",ret],["clear_bp",ret]]);
  await line(12);
  await send("continue");
  await stopped(start,"breakpoint");
});

test("F10 在调用指令本身有断点时先停，第二次 F10 才执行调用",async t=>{
  const {send,instruction,stopped,actions,board}=await launch(t);
  await instruction(call);
  await send("next");
  await stopped(call,"breakpoint");
  assert.deepEqual(actions,["set_bp","step"]);
  await send("next");
  await stopped(ret,"step");
  assert.deepEqual([...board.points],[call]);
});

test("暂停正在执行的 F10 释放临时断点，不将暂停伪报为 step",async t=>{
  const {send,stopped,actions,board}=await launch(t);
  await send("next");
  await send("pause");
  await stopped(entry,"pause");
  assert.deepEqual(actions,["step","set_bp","resume","halt","clear_bp"]);
  assert.equal(board.points.size,0);
});

test("无空槽时保留用户断点并停在尚未执行的 JALR，释放槽后能重试",async t=>{
  const {send,line,stopped,actions,errors,board}=await launch(t,{slots:1});
  await line(25);
  await send("next");
  await stopped(call,"pause");
  assert.match(errors.shift(),/no slots/);
  assert(!actions.includes("resume"));
  assert.deepEqual([...board.points],[body]);
  await line();
  await send("next");
  await stopped(ret,"step");
});

for(const fail of ["resume","wait_stop","clear_bp"]){
  test("F10 "+fail+" 失败时恢复已停现场，释放临时断点",async t=>{
    const {send,errors,stopped,board,actions}=await launch(t,{fail});
    await send("next");
    await stopped({resume:call,wait_stop:entry,clear_bp:ret}[fail],"pause");
    assert.equal(board.points.size,0);
    assert.equal(actions.at(-1),"clear_bp");
    assert.equal(errors.shift(),"transport: "+fail);
  });
}

test("F10 未返回就断开时，Board 统一撤销用户槽和临时槽，只关闭一次",async t=>{
  const {adapter,send,line,actions,messages,writes}=await launch(t);
  await line(25);
  await send("next");
  await send("disconnect");
  await adapter.end();
  assert.equal(adapter.returnPc,undefined);
  assert.deepEqual(writes,[["set_bp",body],["set_bp",ret],["clear_bp",body],["clear_bp",ret]]);
  assert.deepEqual(actions.slice(-7),["status","halt","clear_bp","clear_bp","status","close","closed"]);
  assert.equal(messages.filter(m=>m.event==="terminated").length,1);
  assert.equal(messages.filter(m=>m.event==="stopped").length,1);
});

test("F10 按 Insight 返回的任务根地址区分相同 PC、SP 的不同任务，跳过深层递归",async t=>{
  const taskPointer=0x200074;
  const triggers=[[ret,spA-32],[ret,spA],[ret,spA-16],[ret,spA]];
  const {adapter,send,stopped,words,guards}=await launch(t,{
    tasks:[tcbA,tcbA,tcbB,tcbB,tcbA],taskPointer,triggers});
  await send("next");
  await stopped(ret,"step");
  assert.deepEqual(words,Array(4).fill(taskPointer));
  assert.deepEqual(guards,[101,102,103]);
  assert.deepEqual(adapter.session.scene.stepOver,{sp:hex(spA),task:hex(tcbA),skipped:3});
});
test("Insight 判定任务符号有歧义或根地址越界时不回退到同名全局变量",()=>{
  for(const taskPointer of [null,0,current.address+1,ramRanges[0].end,0xf0000000]){
    assert.equal(taskContext({image:{symbols:[kernel,current,scheduler],monitor:{taskPointer}},plan:{ramRanges}}),undefined);
  }
  assert.equal(taskContext({image:{symbols:[kernel,current],monitor:{taskPointer:current.address}},plan:{ramRanges,hart:1}}),undefined);
});


test("一行多个语句入口共享命中次数，槽位不足时只报告已安装的位置",async t=>{
  const {adapter,board,line,send}=await launch(t,{slots:2});
  const target=adapter.target;
  target.image.instructions=[...target.byAddress.values()];
  target.image.monitor={statements:[start,call,ret]};
  target.lineAddresses=new Map([["loop.c",new Map([[12,[start,call,ret]]])]]);
  const {breakpoints:[bp]}=await send("setBreakpoints",{source:{path:"/src/loop.c"},breakpoints:[{line:12,hitCondition:"2"}]});
  assert(bp.verified);
  assert.match(bp.message,/2\/3/);
  assert.deepEqual([...board.points],[start,call]);
  assert.equal((await adapter.decide({pc:start})).halt,false);
  assert.equal((await adapter.decide({pc:call})).halt,true);
  assert(!adapter.userPoint(ret));
  await line();
  assert.equal(board.points.size,0);
});

test("同一行的下一个 DWARF 语句是单步边界",async t=>{
  const {adapter,send,stopped}=await launch(t);
  adapter.target.statements=new Set([call]);
  await send("next");
  await stopped(call,"step");
});


test("F10 遵循 Insight 计划的内联边界，即使文件和行号未变",async t=>{
  const {adapter,send,stopped,actions}=await launch(t);
  adapter.debugInfo.plan={line:[start],call:null};
  await send("next");
  await stopped(call,"step");
  assert(!actions.includes("resume"));
});


test("A source breakpoint covers a loop body once, keeping conditional and independent locations",()=>{
  const {sourceStops}=require("../native/source-index.cjs");
  const byAddress=new Map([[0x100,{size:2,bytesHex:"00 20"}],
    [0x108,{size:2,bytesHex:"fa e7"}],[0x110,{size:2,bytesHex:"f6 d1"}],
    [0x114,{size:2,bytesHex:"fe e7"}]]);
  const t={image:{machine:40},byAddress};
  assert.deepEqual(sourceStops(t,[...byAddress.keys()]),[0x100,0x110,0x114]);
  assert.deepEqual(sourceStops(t,[0x108]),[0x108]);
});

test("F10 硬件槽耗尽时逐指令返回，保留原断点",async t=>{
  const {send,stopped,actions,board,line}=await launch(t,{slots:1,slotError:"Breakpoint slot exhausted"});
  await line(12);
  await send("next");
  await stopped(ret,"step");
  assert.deepEqual([...board.points],[start]);
  assert(!actions.includes("resume"));
});

test("运行到光标清除同一源码行的所有临时位置，复位后保留原有用户断点",async t=>{
  const {adapter,board,instruction,stopped}=await launch(t);
  await instruction(ret);
  await adapter.enqueue(()=>adapter.runToCursor([entry,body]),"run");
  await stopped(entry,"step");
  assert.deepEqual([...board.points],[ret]);
  let resets=0;
  board.resetAndHalt=async()=>{resets++};
  await adapter.enqueue(()=>adapter.reset("resetHalt"),true);
  assert.equal(resets,1);
  assert.deepEqual([...board.points],[ret]);
  assert.equal(adapter.session.phase,"paused");
});

test("同行停点只跨越同一写入的数据依赖，保留独立赋值和分支入口",()=>{
  const {instructionIndex}=require("../native/source-index.cjs");
  const rows=[["ldr","r3, [r7]"],["lsls","r3, r3, #1"],["str","r3, [r7]"],
    ["ldr","r2, [r7]"],["str","r2, [r7]"],["b","0x108"]]
    .map(([mnemonic,operands],i)=>({address:0x100+2*i,size:2,file:"code.c",line:1,mnemonic,operands}));
  rows[5].branchTarget=0x108;
  const packed=instructionIndex(rows);
  assert.deepEqual(rows.map((_,i)=>packed.readUInt32LE(i*8+4)),[0x100,0x100,0x100,0x106,0x108,0x10a]);
});
