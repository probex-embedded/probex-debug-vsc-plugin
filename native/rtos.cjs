// SPDX-License-Identifier: BSD-3-Clause
// The Insight parser owns the kernel ABIs, lists and saved-frame layouts.
// Keep task observations separate from the DAP hart and its active frame.
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {readHardwareRtosSnapshot,readPausedContexts,inspectTaskStacks}=require("./insight-live.cjs");
const {ramBus}=require("./signals.cjs");
const {memoryAccess,coherence}=require("./memory-map.cjs");
const {taskFrames}=require("./debug-info.cjs");
const {architecture}=require("./architectures.cjs");

const {resolveKernel,taskImage,taskRam}=require("./rtos-kernels.cjs");
function kernelFor(target){
  return resolveKernel(target).info;
}

function taskReader(live,paused,context=live.adapter.rtos??resolveKernel(live.target)) {
  const {board,target:t}=live;
  const {plan}=t;
  const phase=live.adapter.session.phase,stop=live.adapter.session.stop;
  const current=()=>!live.adapter.controlWaiting && !(live.adapter.runWaiting && phase==="paused") &&
    live.current() && live.adapter.session.phase===phase && stop===live.adapter.session.stop;
  const cache=[];
  const roots=new Map();
  let error;
  const ensure=()=>{
    if(!current())throw pxText.error("调试现场已改变，请重新读取任务");
  };
  function check(start,size){
    ensure();
    const bus=ramBus(plan,start,size);
    if(bus==null || bus%4)throw pxText.error("任务数据不在当前核的 RAM 内");
    if(!taskRam(plan,start,size))throw pxText.error("任务数据不在当前核的 RAM 内");
    // Use the same view as the memory inspector. MEM-AP reads are explicit
    // bus observations. An absent cache flag is not an instruction to halt.
    if(!paused && memoryAccess(t,start,size,false)==="bus")
      throw pxText.error("任务数据位于可缓存 RAM，运行中无法可靠读取。暂停后可查看任务。");
  }
  async function readMemory(address,size,fresh=false){
    try {
      const start=address-address%4,end=Math.ceil((address+size)/4)*4;
      check(start,end-start);
      // A list item can be embedded in a TCB we already received.
      // The dynamic walkers re-read the current-thread word to detect
      // migration during a live walk. Only reuse a block for embedded data.
      const rootRead=!paused && start===context.root && size===4;
      const prev=!fresh && cache.find(c=>start>=c.start && end<=c.end &&
        (!rootRead || c.batch) &&
        (paused || c.batch || start!==c.start || end!==c.end));
      if(prev)return prev.data.subarray(address-prev.start,address-prev.start+size);
      const chunks=[];
      for(let ptr=start;ptr<end;ptr+=4096){
        ensure();
        const length=Math.min(4096,end-ptr);
        const b=paused?await board.cpuBytes(ptr,length):await board.read(ptr,length);
        if(b.length!==length)throw pxText.error("任务数据不完整");
        ensure();
        chunks.push(b);
      }
      const data=Buffer.concat(chunks);
      cache.push({start,end,data});
      return data.subarray(address-start,address-start+size);
    }catch(e){error=e;throw e}
  }
  async function readCurrentTask(addresses,size){
    try{
      for(const address of addresses)check(address,4);
      if(!paused && board.protocol.capabilities?.includes("memory_batch") && addresses.length>1){
        const result=await board.captureWindows(addresses.map(start=>({start,end:start+4})));
        ensure();
        for(const address of addresses){
          const data=result.find(r=>r.address===address)?.data;
          if(data?.length!==4)throw pxText.error("任务数据不完整");
          cache.push({start:address,end:address+4,data,batch:true});
        }
      }
      const values=[];
      for(const a of addresses){
        const value=(await readMemory(a,4)).readUInt32LE();
        roots.set(a,value);
        values.push(value);
      }
      const task=values[0]?await readMemory(values[0],size):undefined;
      return {roots:values,task};
    }catch(e){error=e;throw e}
  }
  async function taskName(address){
    // Names may be unaligned pointers to mutable buffers or to literals
    // in read-only ELF segments. Never treat an arbitrary pointer as MMIO.
    if(!address)return "";
    const bank=taskRam(plan,address-address%4);
    let bytes;
    if(bank){
      const length=Math.min(64,bank.end-address);
      if(length>0)bytes=await readMemory(address,length);
    }else{
      const matches=t.image.monitor.programHeaders?.filter(h=>h.type===1 && (h.flags&6)===4 &&
        address>=h.vaddr && address<h.vaddr+h.filesz);
      if(matches?.length!==1)return "";
      const h=matches[0],offset=h.offset+(address-h.vaddr);
      bytes=t.image.debugBytes?.subarray(offset,Math.min(offset+64,h.offset+h.filesz));
    }
    const end=bytes?.indexOf(0);
    return end>0?bytes.toString("utf8",0,end):"";
  }
  return {chip:plan.board??t.board,hart:t.connection.hart,taskRam:(address,length)=>taskRam(plan,address,length),readMemory,readCurrentTask,roots,
    taskName,isConnected:current,getSession:()=>({activeTransport:t.connection}),get error(){return error}};
}

function visibleTask(task,paused,diagnostic){
  const interrupted=task.state==="Running" && diagnostic?.liveSp===null;
  const saved=paused && !interrupted && task.savedContext;
  const alert=diagnostic?.alerts.find(a=>a.tcb===task.tcbAddr);
  const running=task.state==="Running";
  const result={id:task.id,name:task.name,tcb:task.tcbAddr,state:interrupted?"Interrupted":task.state,priority:task.priority,
    stackBase:task.stackBase||undefined,stackSize:task.stackSize||undefined,
    // Without a stopped hart the TCB contains the saved context pointer.
    // It must never appear as the live stack pointer or current PC.
    savedSp:interrupted?undefined:saved?(running?undefined:saved.frameSp):task.sp||undefined,
    blockReason:task.blockReason,
    ...(saved && {pc:task.pc,sp:task.sp,fp:saved.fp,ra:saved.ra,
      stackUsed:task.stackSize && task.sp>=task.stackBase && task.sp<=task.stackBase+task.stackSize?
        task.stackBase+task.stackSize-task.sp:undefined,source:running?"hart":"saved",
      frames:(task.stackFrames??[]).map(f=>({address:f.address,sp:f.sp,name:f.functionName,file:f.sourceFile,line:f.sourceLine}))}),
    ...(alert && {stackAlert:alert}),
    ...(task.fillEstimate && {estimatedPeak:task.stackHighWater})};
  return result;
}
// The same Insight reader supplies the RTOS view and (only after a task
// switch during F10) the preempted owner's saved PC and stack pointer.
async function readTasks(live,restore) {
  const t=live.target,s=live.adapter.session;
  const context=live.adapter.rtos??resolveKernel(t);
  const os=context.info;
  if(!os)throw pxText.error("当前 ELF 没有可识别的 RTOS 内核符号");
  const unit=pxText.message(os.unit==="thread"?"线程":"任务");
  const elf=taskImage(t.image,context);
  const contextsByTask=new Map();
  elf.unwindTasks=contexts=>taskFrames(t,contexts,contextsByTask);
  if(!restore && !await live.connect())return;
  const phase=s.phase,paused=!!restore || phase==="paused";
  const client=taskReader(live,paused,context),evidence={};
  const start=Date.now();
  const snap=await readHardwareRtosSnapshot(client,elf,evidence);
  if(!client.isConnected())return;
  if(!snap){
    if(client.error)throw client.error;
    if(evidence.issue)throw pxText.error("{0} {1}控制块与当前 ELF 布局不匹配",os.label,unit);
    if(!paused && os.tick && client.roots.get(context.root)===0 && client.roots.get(os.tick)===0)
      throw pxText.error("{0} 当前{1}指针和 Tick 均为 0。请确认调度器已启动、ELF 对应，且休眠期间仍可读取 RAM。",os.label,unit);
    throw pxText.error("未读到 {0} {1}，请确认调度器已经启动，且 ELF 与板上程序对应",os.label,unit);
  }
  if(snap.kernel!==os.kernel || snap.currentTaskPointerAddress!==context.root)
    throw pxText.error("{0}列表与当前内核的{0}指针不一致",unit);
  // Dynamic Insight walkers already re-read their current-task word.
  // For direct roots, do it once at the end, outside the batch cache.
  if(!paused && client.roots.has(context.root)){
    const end=(await client.readMemory(context.root,4,true)).readUInt32LE();
    if(end!==client.roots.get(context.root))throw pxText.error("调试现场已改变，请重新读取任务");
  }
  if(restore){
    const owners=snap.tasks.filter(t=>t.tcbAddr===restore.task && t.state!=="Running");
    const running=snap.tasks.filter(t=>t.state==="Running" && t.tcbAddr===restore.active);
    if(owners.length!==1 || running.length!==1 || restore.task===restore.active)return;
    const [owner]=owners,[active]=running;
    const regs=await live.board.registers();
    if(regs.pc!==restore.pc || !client.isConnected())return;
    const arch=architecture(t.image.machine);
    snap.tasks=[active,owner];
    await readPausedContexts(client,elf,snap,arch.contextRegisters?.(regs)??regs,regs.pc);
    if(client.isConnected() && owner.savedContext && taskRam(t.plan,owner.sp) && t.byAddress.has(owner.pc))
      return {destination:owner.pc,sp:owner.sp};
    return;
  }
  let warning,diagnostic;
  if(paused && s.scene.registers){
    const arch=architecture(t.image.machine);
    const regs=arch.contextRegisters?.(s.scene.registers)??s.scene.registers;
    try{
      await readPausedContexts(client,elf,snap,regs,s.scene.pc);
    }catch(e){warning=pxText.message("部分{0}的调用栈无法读取 · {1}",unit,e.diagnostic??e.message)}
    const registers=Object.entries(regs).map(([name,value])=>({name,value}));
    diagnostic=inspectTaskStacks(elf,{pc:s.scene.pc,registers},snap,evidence);
  }
  if(!client.isConnected())return;
  const tasks=snap.tasks.map(task=>visibleTask(task,paused,diagnostic));
  // Private DWARF inputs: keep raw stacks out of webviews and shared snapshots.
  for(const task of tasks)if(task.source==="saved" && contextsByTask.has(task.tcb))
    Object.defineProperty(task,"context",{value:contextsByTask.get(task.tcb)});
  const free=client.roots.get(context.free);
  const current=tasks.find(task=>task.id===snap.activeTaskId && task.state==="Running");
  const time=Date.now();
  const access=memoryAccess(t,context.root,4,paused);
  return {...os,phase,time,elapsed:time-start,stop:paused?s.stop:undefined,
    valid:true,memoryAccess:access,coherence:coherence(t,context.root,4,access),
    ...(os.tick && {tickCount:snap.tickCount}),current:current?.tcb,tasks,
    ...(Number.isInteger(free) && snap.heapTotal>=free && {heapFree:free,heapTotal:snap.heapTotal}),
    ...(snap.syncObjects?.length && {objects:snap.syncObjects}),
    ...(snap.timers?.length && {timers:snap.timers.map(timer=>({...timer,
      canNavigate:t.byAddress.has(timer.callbackAddress)}))}),
    ...pxText.field("warning",warning??(evidence.partial?pxText.message("内核{0}链表不完整，仅显示已解析的{1}",unit,unit):undefined))};
}
module.exports={kernelFor,taskReader,readTasks,visibleTask};
