// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {hardwareImage}=require("../native/targets.cjs");
const {resolveKernel}=require("../native/rtos-kernels.cjs");
const {Instruments}=require("../native/instruments.cjs");
const {Insight,DebugInfo}=require("../native/debug-info.cjs");
const {kernelFor,taskReader,readTasks}=require("../native/rtos.cjs");
const {ramPolicy,regionsFor}=require("../native/insight-plan.cjs");

function fixture({chip="hpm5100evk",hart=0,paused=false,base=0x200000}={}){
  const image=hardwareImage(require.resolve("../hpm5151-project/ram.elf"),"hpm5100evk");
  const calls=[],buf=Buffer.alloc(0x8000);
  const mem=(offset,val)=>buf.writeUInt32LE(val,offset);
  const elf=image.monitor;
  const sym=(name,offset,size=4)=>({name,value:base+offset,size,sectionIndex:1,type:"OBJECT"});
  elf.symbols=[sym("pxCurrentTCB",0),sym("xTickCount",4),sym("pxReadyTasksLists",0x100,40),
    sym("xFreeBytesRemaining",8),sym("ucHeap",0x800,0x4000),sym("xDelayedTaskList1",0x200,20),
    {name:"freertos_restore_context_from_stack",value:0x28,sectionIndex:1,type:"FUNC"}];
  const regs=Object.fromEntries(Array.from({length:32},(_,n)=>["x"+n,0]));
  Object.assign(regs,{pc:0x4e,x1:0xb2,x2:base+0x1800,x10:4,mstatus:0,misa:0,mie:0,mtvec:0,mepc:0,mcause:0,mtval:0,mip:0,dcsr:0});
  mem(0,base+0xa00);mem(4,12345);mem(8,6000);
  for(const [list,tcb,priority,sp] of [[0x100,0xa00,0,0x1800],[0x200,0xc00,3,0x3000]]){
    mem(list,1);mem(list+12,base+tcb+4);
    mem(tcb+4+12,base+tcb);mem(tcb+4+4,base+list+8);
    mem(tcb,base+sp);mem(tcb+44,priority);mem(tcb+48,base+sp-0x200);
    buf.write("worker",tcb+52);
    mem(sp,0x4e);mem(sp+16,0xb2);
  }
  const ramRanges=regionsFor(chip).map(r=>({...r,bus:ramPolicy(chip,r.start,r.end-r.start,hart)?.bus}));
  const plan={board:chip,ramRanges};
  const target={image,plan,paths:{},request:"attach",generation:2,connection:{hart},
    byAddress:new Map(image.instructions.map(r=>[r.address,r]))};
  function read(type,address,n){
    calls.push([type,address,n]);
    assert(address>=base && address+n<=base+buf.length);
    return buf.subarray(address-base,address-base+n);
  }
  const board={protocol:{capabilities:["memory_batch"]},
    async read(a,n){assert(!paused);return read("read",a,n)},
    async cpuBytes(a,n){assert(paused);return read("cpu",a,n)},
    async captureWindows(ranges){
      assert(!paused);
      calls.push(["batch",ranges.length]);
      return ranges.map(({start,end})=>({address:start,data:buf.subarray(start-base,end-base)}));
    }};
  const adapter={board,target,ready:true,onChange(){},
    session:{phase:paused?"paused":"attached",stop:paused?1:0,generation:2,scene:paused?{registers:regs,pc:regs.pc}:{}}};
  const live=adapter.live=new Instruments(adapter);
  return {live,elf,mem,buf,base,adapter,board,calls,plan,target};
}
test("任务按 TCB 地址区分同名任务，仅用户读取时才批读内核根节点，运行中没有伪造 PC 和 CPU 统计",async()=>{
  for(const options of [{},{chip:"hpm6750evk2",base:0x80000,hart:1}]){
    const {live,calls,base,buf}=fixture(options);
    const original=Buffer.from(buf);
    assert.equal(live.data.rtos.label,"FreeRTOS");
    await live.poll();
    await live.handle({type:"readTasks",generation:1});
    assert.deepEqual(calls,[]);
    await live.handle({type:"readTasks",generation:2});
    const os=live.data.rtos;
    assert(!os.error,os.error);
    assert.deepEqual(calls[0],["batch",3]);
    assert.equal(os.tickCount,12345);
    assert.equal(os.heapFree,6000);
    assert.equal(os.current,base+0xa00);
    assert.deepEqual(os.tasks.map(t=>[t.name,t.state,t.tcb]),[["worker","Running",base+0xa00],["worker","Blocked",base+0xc00]]);
    assert(os.tasks.every(t=>t.savedSp && !t.sp && !t.pc && !t.frames && t.stackSize==null && t.cpuPercent==null));
    const total=calls.length;
    await live.poll();
    assert.equal(calls.length,total);
    assert.deepEqual(original,buf);
  }
});
test("重复读取同一会话的任务不会让读取状态泄漏到内核描述或下一次采样",async()=>{
  const {adapter,target,mem}=fixture();
  adapter.rtos=resolveKernel(target);
  Object.freeze(adapter.rtos.info);
  const live=adapter.live=new Instruments(adapter);
  for(const tick of [120,131]){
    mem(4,tick);
    await live.handle({type:"readTasks",generation:target.generation});
    assert.equal(live.data.rtos.tickCount,tick);
    assert.equal(live.data.rtos.reading,undefined);
    assert.equal(adapter.rtos.info.tickCount,undefined);
  }
});
test("任务读取采用声明的内核布局，超范围、缺失符号、缓存区和过期结果不污染当前现场",async()=>{
  const {target,elf,live,plan,base,calls,board,adapter}=fixture();
  assert.equal(kernelFor({image:{}}),undefined);
  for(const [kernel,names] of [["ucos-iii",["OSTCBCurPtr","OSTickCtr"]],["threadx",["_tx_thread_current_ptr","_tx_thread_created_ptr"]],
    ["rt-thread",["rt_current_thread","rt_schedule"]],["nuttx",["g_tcbinfo","g_readytorun"]],["zephyr",["_kernel","_kernel_thread_info_offsets"]]]){
    assert.equal(kernelFor({image:{monitor:{header:elf.header,symbols:names.map(name=>({name,value:4}))}}}).kernel,kernel);
  }
  elf.dwarfTypes={List_t:{byteSize:40}};
  await assert.rejects(readTasks(live),/布局/);
  delete elf.dwarfTypes;
  const region=plan.ramRanges.find(r=>r.start===base);
  region.uncached=false;
  await assert.rejects(readTasks(live),/缓存/);
  elf.noncacheable=[[base,base+0x8000]];
  await assert.rejects(taskReader(live,false).readMemory(0xf0000000,4),/RAM/);
  assert.equal(calls.length,0);
  const first=await readTasks(live);
  live.data.rtos=first;
  board.captureWindows=async()=>{throw Error("连接中断")};
  await live.handle({type:"readTasks",generation:2});
  assert.match(first.error,/连接中断/);
  assert.equal(live.data.rtos.tasks.length,2);
  const old=target.generation;
  board.captureWindows=async()=>{adapter.session.generation++;return []};
  assert.equal(await readTasks(live),undefined);
  assert.equal(target.generation,old);
});
test("暂停时按端口恢复保存的栈帧，WASM 分析不改变 DAP 当前栈与表达式上下文",async()=>{
  const {target,board,live,base,calls,adapter,elf}=fixture({paused:true});
  const {image}=target;
  target.debugIndex=await Insight.load(image.debugBytes,image.instructions);
  const info=new DebugInfo(target,board);
  const scene=adapter.session.scene;
  assert.equal(await info.capture(scene),undefined);
  const before=info.trace({});
  const os=await readTasks(live);
  assert.ifError(os.warning);
  assert.equal(os.tasks[0].source,"hart");
  assert.equal(os.tasks[0].savedSp,undefined);
  assert.equal(os.tasks[0].sp,scene.registers.x2);
  assert.equal(os.tasks[1].source,"saved");
  assert.equal(os.tasks[1].savedSp,base+0x3000);
  assert.equal(os.tasks[1].sp,base+0x3000+132);
  assert.deepEqual(os.tasks[1].frames.map(f=>f.name),["sample_tick","main"]);
  assert.equal(os.tasks[1].frames[0].address,0x4e);
  assert.deepEqual(info.trace({}),before);
  assert.equal((await info.evaluate(info.frame(),"$a0+1")).result,"5");
  assert(calls.every(([type])=>type==="cpu"));
  elf.symbols.pop();
  assert((await readTasks(live)).tasks.every(t=>!t.frames&&!t.pc));
});

test("识别需要调度器符号，混入同名业务变量不会抢占实际内核",async()=>{
  const {target,elf,base}=fixture();
  const {resolveKernel,taskImage}=require("../native/rtos-kernels.cjs");
  const {taskContext}=require("../native/step-context.cjs");
  const root=(name,off)=>({name,value:base+off,type:"OBJECT",size:4,sectionIndex:1});
  const symbols=elf.symbols=[root("pxCurrentTCB",0),root("_kernel",4)];
  assert.equal(kernelFor(target),undefined);
  symbols.push(root("_tx_thread_current_ptr",8),root("_tx_thread_created_ptr",12),
    root("_tx_thread_created_count",16),root("_tx_timer_thread",20));
  let result=resolveKernel(target);
  assert.equal(result.info.kernel,"threadx");
  assert.equal(result.step.pointer,base+8);
  assert.equal(taskImage(target.image,result).symbols.some(s=>s.name==="pxCurrentTCB"),false);
  symbols.push(root("pxReadyTasksLists",200));
  assert.equal(kernelFor(target),undefined);
  assert.equal(taskContext(target),undefined);
  elf.taskPointer=base+8;
  assert.equal(kernelFor(target).kernel,"threadx");
  const ids=taskContext(target);
  const board={async cpuWord(a){assert.equal(a,base+8);return base+0x880}};
  assert.equal(await ids(board,true),base+0x880);
  elf.taskPointer=null;
  assert.equal(taskContext(target),undefined);
});

test("从实际调度器标记获取当前任务与完整任务表是两项能力",async()=>{
  const {target,elf,base,live,calls}=fixture();
  const {taskContext}=require("../native/step-context.cjs");
  for(const [name,marker] of [["rt_current_thread","rt_schedule"],["_tx_thread_current_ptr","_tx_thread_schedule"]]){
    elf.symbols=[{name,value:base,type:"OBJECT",size:4,sectionIndex:1},
      {name:marker,value:0x48,type:"FUNC",size:20,sectionIndex:2}];
    assert.equal(kernelFor(target).unit,"thread");
    assert.match(kernelFor(target).unavailable,/线程列表符号/);
    await assert.rejects(readTasks(live),/线程列表符号/);
    assert.deepEqual(calls,[]);
    const read=taskContext(target);
    assert.equal(await read({cpuWord:async()=>base+0x200},true),base+0x200);
  }
});


// RV32 debugger ABI descriptors from the Insight parser. These are memory
// models, not an SDK build or a hardware-coverage claim for these two kernels.
function descriptorFixture(kernel,paused=true){
  const env=fixture({paused});
  const {elf,buf,base,mem}=env;
  const z=kernel==="zephyr",a=base+0xa00,b=base+0xc00,rom=0x80000000;
  const data=Buffer.alloc(160);
  buf.fill(0);
  const entries=z?[["_kernel",base,64],["_kernel_thread_info_offsets",rom,40]]:
    [["g_running_tasks",base,4],["g_npidhash",base+4,4],["g_pidhash",base+8,4],
      ["g_tcbinfo",rom,24],["g_reg_offs",rom+64,66]];
  elf.symbols=entries.map(([name,value,size])=>({name,value,size,sectionIndex:value>=rom?200:201,type:"OBJECT"}));
  elf.sections=[{index:200,addr:rom,size:data.length,flags:2,data},...elf.sections];
  if(z){
    [1,20,28,0,4,8,9,10,16,32].forEach((n,i)=>data.writeUInt32LE(n,i*4));
    mem(20,a);mem(28,b);mem(0xc04,a);mem(0xc10,base+0x2900);mem(0xc14,0x4e);
    buf[0xc0a]=255;buf[0xc08]=128;
  }else{
    [0,8,10,32,16,20,24,33].forEach((n,i)=>data.writeUInt16LE(n,i*2));
    data.writeUInt32LE(rom+64,16);
    for(const i of [1,2,8,32])data.writeUInt16LE(i*4,64+i*2);
    mem(0,a);mem(4,4);mem(8,base+64);mem(64,a);mem(72,b);mem(76,a);
    mem(0xc10,base+0x2800);mem(0xc14,512);mem(0xc18,base+0x2800);
    mem(0x2808,base+0x2900);mem(0x2880,0x4e);buf[0xc08]=2;
  }
  buf.write("active",0xa20);buf.write("saved",0xc20);
  elf.taskPointer=z?base+20:base;
  return {...env,a,b,data};
}
for(const kernel of ["zephyr","nuttx"]){
  test(kernel+" 通过 ELF 描述取得当前线程、保存的 PC 与栈指针，单步读取同一地址",async()=>{
    const {elf,live,target,a,b,base,calls}=descriptorFixture(kernel);
    const ctx=resolveKernel(target);
    assert.equal(ctx.step.pointer,elf.taskPointer);
    assert.equal(ctx.root,elf.taskPointer);
    const os=await readTasks(live);
    assert.equal(os.kernel,kernel);
    assert.equal(os.current,a);
    assert.equal(os.tasks.length,2);
    const current=os.tasks.find(t=>t.tcb===a),other=os.tasks.find(t=>t.tcb===b);
    assert.deepEqual([current.name,current.source,current.sp],["active","hart",base+0x1800]);
    assert.deepEqual([other.name,other.source,other.sp,other.pc],["saved","saved",base+0x2900,0x4e]);
    assert(calls.some(([type,address])=>type==="cpu"&&address===ctx.step.pointer));
    elf.taskPointer=base+88;
    assert.equal(resolveKernel(target).step,undefined);
    await assert.rejects(readTasks(live),/线程描述/);
  });
  test(kernel+" 在运行中切换线程时不把前后两次读取拼成同一现场",async()=>{
    const {elf,board,live,calls,b}=descriptorFixture(kernel,false);
    const read=board.read;
    let hits=0;
    board.read=async(a,n)=>{
      const val=await read(a,n);
      if(a===elf.taskPointer && ++hits>1){
        const now=Buffer.from(val);
        now.writeUInt32LE(b);
        return now;
      }
      return val;
    };
    await assert.rejects(readTasks(live));
    assert.equal(hits,2);
    assert(calls.every(([type])=>type==="read"));
  });
}
test("停机刷新排队期间 CPU 已恢复运行，不转成主动读取任务",async()=>{
  const {live,calls,adapter}=fixture({paused:true});
  adapter.session.phase="running";
  await live.handle({type:"readTasks",generation:2,stop:1});
  assert.deepEqual(calls,[]);
  adapter.session.phase="paused";adapter.session.stop=2;
  await live.handle({type:"readTasks",generation:2,stop:1});
  assert.deepEqual(calls,[]);
});
test("任务余量警告独立于峰值估算，处理中断时不把 CPU 现场归到原任务",()=>{
  const {visibleTask}=require("../native/rtos.cjs");
  const {inspectTaskStacks}=require("../native/insight-live.cjs");
  const {elf,base}=fixture();
  const t={id:"a",name:"worker",tcbAddr:base+0x100,state:"Running",stackBase:base+0x1000,stackSize:512,
    savedContext:{frameSp:base+0x1020},pc:0x4e,sp:base+0x1020,stackHighWater:491,fillEstimate:{untouchedPrefix:21}};
  const snapshot={activeTaskId:"a",tasks:[t]};
  const stop={pc:0x4e,registers:[{name:"x2",value:t.sp}]};
  const task=visibleTask(t,true,inspectTaskStacks(elf,stop,snapshot,{}));
  assert.equal(task.stackUsed,480);assert.equal(task.estimatedPeak,491);
  assert.equal(task.stackAlert.source,"live");assert.equal(task.stackAlert.margin,32);
  elf.symbols.push({name:"irq_handler",value:0x4e,size:16,type:"FUNC",sectionIndex:2});
  const irq=visibleTask(t,true,inspectTaskStacks(elf,stop,snapshot,{}));
  assert.equal(irq.state,"Interrupted");assert.equal(irq.sp,undefined);assert.equal(irq.pc,undefined);
  assert.equal(irq.stackAlert.source,"fill");
});

test("直接任务根在批读后切换时，保留上一次完整任务列表和时间",async()=>{
  const {live,board,base}=fixture();
  const read=()=>live.handle({type:"readTasks",generation:2});
  await read();
  const {time,tasks,current}=live.data.rtos;
  assert.equal(current,base+0xa00);
  const before=board.read;
  board.read=async(a,n)=>{
    if(a!==base)return before(a,n);
    const changed=Buffer.alloc(4);
    changed.writeUInt32LE(base+0xc00);
    return changed;
  };
  await read();
  assert.equal(live.data.rtos.valid,false);
  assert.equal(live.data.rtos.tasks,tasks);
  assert.equal(live.data.rtos.time,time);
  assert.match(live.data.rtos.error,/现场已改变/);
  board.read=before;
  await read();
  assert.equal(live.data.rtos.valid,true);
  assert(!live.data.rtos.error);
});

test("F10 指令间被抢占时，按 Insight 保存的 PC、SP 和原任务恢复",async t=>{
  const {target,base,board,adapter:initial}=fixture({paused:true});
  const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
  const regs=initial.session.scene.registers;
  const owner=base+0xc00,active=base+0xa00,savedSp=base+0x3000+132;
  target.variables=[];
  target.plan.ranges=[];
  target.debugIndex=await Insight.load(target.image.debugBytes,target.image.instructions);
  board.points=new Set();
  board.point=async(pc,on)=>on?board.points.add(pc):board.points.delete(pc);
  let current=owner,sp=regs.x2;
  board.cpuWord=async addr=>{assert.equal(addr,base);return current};
  board.registers=async()=>({...regs,x2:sp});
  const steps=[];
  const boundary=regs.pc+target.byAddress.get(regs.pc).size;
  board.step=async pc=>{
    steps.push(pc);
    if(steps.length===1)current=active;
    else regs.pc=boundary;
    return {pc:regs.pc,reason:"single_step",stop_id:10};
  };
  const resumes=[];
  board.control=async(action,options)=>{
    assert.equal(action,"resume");resumes.push(options.if_stop_id);return {resumed:true};
  };
  board.capture=async()=>({pc:regs.pc,registers:await board.registers(),variables:{}});
  board.disconnect=async()=>{};
  const events=[];
  const a=new HardwareAdapter({EventEmitter:class{fire(e){events.push(e)}},window:{showErrorMessage:assert.fail}},target,()=>{},board);
  a.schedule=()=>{};
  a.ready=true;
  t.after(()=>a.end());
  Object.assign(a.session,{phase:"paused",scene:{phase:"paused",pc:regs.pc-2,registers:{...regs,pc:regs.pc-2}}});
  a.debugInfo.plan={line:[regs.pc-2,regs.pc],call:null};
  await a.advance("over");
  assert.equal(a.returnPc,0x4e);
  assert.equal(a.frame.sp,savedSp);
  assert.equal(a.frame.task,owner);
  sp=savedSp;
  await a.acceptStop({reason:"trigger_hit",pc:0x4e,stop_id:11});
  assert.deepEqual(resumes,[10,11]);
  assert(!events.some(e=>e.event==="stopped"));
  current=owner;
  await a.acceptStop({reason:"trigger_hit",pc:0x4e,stop_id:12});
  assert.deepEqual(steps,[0x4c,0x4e]);
  assert.equal(a.session.scene.pc,boundary);
  assert.equal(events.filter(e=>e.event==="continued").length,1);
  assert.equal(events.filter(e=>e.event==="stopped").length,1);
  assert.equal(a.session.scene.stepContext.task,require("../prototype/session.js").hex(owner));
  assert.equal(board.points.size,0);
});


test("DAP saved task uses its own DWARF context without replacing the live stop",async()=>{
  const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
  const {target,board,adapter,base}=fixture({paused:true});
  const t={...target,variables:[],hardware:true,access:"test",core:"RV32",probe:{address:"local"}};
  t.debugIndex=await Insight.load(t.image.debugBytes,t.image.instructions);
  const dap=new HardwareAdapter({EventEmitter:class {fire(){}},window:{showErrorMessage:assert.fail}},t,()=>{},board);
  dap.ready=true;
  await dap.land({...adapter.session.scene,variables:{}},"pause");
  const request=async(cmd,args={})=>{
    let response;
    await dap.request(cmd,args,body=>{response=body});
    return response;
  };
  const {threads}=await request("threads");
  assert.equal(threads.length,2,dap.live.data.rtos?.error);
  const stack=async id=>(await request("stackTrace",{threadId:id})).stackFrames;
  const before=await stack(1);
  const frames=await stack(threads[1].id);
  const frame=dap.debugInfo.frame(frames[0].id);
  assert.equal(frame.task,base+0xc00);
  assert.equal(frame.sp,base+0x3000+132);
  assert.equal((await request("evaluate",{expression:"1 + 2",frameId:frame.id})).result,"3");
  const saved=(await request("scopes",{frameId:frame.id})).scopes.find(s=>s.presentationHint==="registers");
  const {variables}=await request("variables",{variablesReference:saved.variablesReference});
  assert.equal(Number(variables.find(v=>v.name==="x2").value),frame.sp);
  assert.equal(Number((await request("evaluate",{expression:"$sp",frameId:frame.id})).result),frame.sp);
  await assert.rejects(request("evaluate",{expression:"$not_saved",frameId:frame.id}));
  assert.deepEqual(await stack(1),before);
  assert.equal((await request("evaluate",{expression:"$a0+1",frameId:before[0].id})).result,"5");
});
