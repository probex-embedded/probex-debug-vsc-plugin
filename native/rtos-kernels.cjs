// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");

// Kernel identification belongs to the ELF. No transport access and no
// board names here. The Insight parsers own list walking and context layouts.
const {regionAt}=require("./memory-map.cjs");
const {currentMember,threadLayout,rtThread,threadX}=require("./thread-layout.cjs");
const {rtObjects,threadXObjects}=require("./rtos-objects.cjs");
const {freeRtosAbi,ucosAbi,sdkThreads}=require("./insight-live.cjs");
const kernels=[
  {kernel:"freertos",label:"FreeRTOS",root:"pxCurrentTCB",tick:"xTickCount",
    markers:["freertos_restore_context_from_stack","pxReadyTasksLists","vTaskSwitchContext","vTaskStartScheduler"],
    scheduler:"xSchedulerRunning",free:"xFreeBytesRemaining",layout:freeRtosAbi,armSavedFrames:true},
  {kernel:"rt-thread",unit:"thread",label:"RT-Thread",root:"rt_current_thread",tick:"rt_tick",
    member:{symbol:"_cpu",type:"rt_cpu",path:"current_thread"},objects:rtObjects,armSavedFrames:true,
    markers:["rt_schedule","_object_container"],list:["_object_container"],types:["rt_thread"],describe:rtThread},
  {kernel:"threadx",unit:"thread",label:"ThreadX",root:"_tx_thread_current_ptr",tick:"_tx_timer_system_clock",
    markers:["_tx_thread_created_ptr","_tx_thread_schedule"],
    list:["_tx_thread_created_ptr","_tx_thread_created_count"],extra:["_tx_timer_thread"],
    types:["TX_THREAD_STRUCT","TX_THREAD"],describe:threadX,objects:threadXObjects,
    armSavedFrames:"excReturnFirst",pendSV:"__tx_PendSVHandler"},
  {kernel:"ucos-iii",label:"µC/OS-III",root:"OSTCBCurPtr",tick:"OSTickCtr",markers:["OSTickCtr"],layout:ucosAbi},
  {kernel:"nuttx",label:"NuttX",root:"g_tcbinfo",markers:["g_running_tasks","g_readytorun"],extra:["g_assignedtasks"],
    dynamic:(symbols,pointer)=>{
      if(symbols.has("g_running_tasks"))return word(symbols,"g_running_tasks")===pointer;
      const head=symbols.get("g_readytorun");
      return !symbols.has("g_assignedtasks") && head?.size===8 && head.type==="OBJECT" && head.address===pointer;
    }},
  {kernel:"zephyr",unit:"thread",label:"Zephyr",root:"_kernel",markers:["_kernel_thread_info_offsets"],
    dynamic:(symbols,pointer)=>{
      const root=symbols.get("_kernel");
      return root.type==="OBJECT" && pointer>=root.address && pointer+4<=root.address+root.size;
    }}
];
const roots=new Set(kernels.map(k=>k.root));
const keys=new Set(kernels.flatMap(k=>[k.root,k.member?.symbol,k.tick,k.scheduler,k.free,...k.markers,...(k.list??[]),...(k.extra??[])].filter(Boolean)));

// Keep duplicate addresses distinct until a unique, defined symbol is proven.
// The full parser uses 'value', the disassembler uses 'address'.
function symbolIndex(image){
  const symbols=image?.monitor?.symbols??image?.symbols??[];
  const table=new Map();
  for(const s of symbols){
    const address=s.value??s.address;
    if(!keys.has(s.name) || s.sectionIndex===0 || !Number.isSafeInteger(address))continue;
    const previous=table.get(s.name);
    if(previous===null || previous && (previous.address!==address || previous.size!==s.size || previous.type!==s.type))
      table.set(s.name,null);
    else if(!previous)table.set(s.name,{address,size:s.size,type:s.type});
  }
  return table;
}
function taskRam(plan,address,size=4){
  if(!Number.isSafeInteger(address) || address<=0 || address%4 || !Number.isSafeInteger(size) || size<1)return;
  const bank=regionAt(plan?.ramRanges??[],address);
  if(bank && address+size<=bank.end)return bank;
}
function word(symbols,name){
  const sym=symbols.get(name);
  if(sym?.type==="OBJECT" && sym.size===4 && sym.address>0 && sym.address%4===0)return sym.address;
}

// Insight resolves current-thread offsets for Zephyr and the single-CPU
// NuttX queue. An explicit null from its index is never a guessed pointer.
function resolveKernel(target){
  const {image,plan}=target,elf=image?.monitor;
  const symbols=symbolIndex(image);
  const indexed=elf?.taskPointer;
  const members=new Map();
  for(const profile of kernels){
    if(!profile.member || symbols.has(profile.root))continue;
    const slot=currentMember(elf,symbols,profile.member);
    if(slot)members.set(profile,slot);
  }
  const candidates=kernels.filter(k=>(symbols.get(k.root) || members.has(k)) && k.markers.some(m=>symbols.get(m)));
  const direct=k=>members.get(k)?.address??word(symbols,k.root);
  const matches=(k,pointer)=>k.dynamic?k.dynamic(symbols,pointer):direct(k)===pointer;
  const linked=candidates.filter(k=>indexed!=null && matches(k,indexed));
  const kernel=candidates.length===1?candidates[0]:linked.length===1?linked[0]:undefined;
  const member=members.get(kernel);
  const root=kernel && !kernel.dynamic?direct(kernel):undefined;
  const pointer=indexed===undefined || (member && indexed===null && candidates.length===1)?root:indexed;
  const resolved=kernel?matches(kernel,pointer):![...roots].some(name=>symbols.has(name));
  const valid=resolved && taskRam(plan,pointer);
  const scheduler=kernel?.scheduler && word(symbols,kernel.scheduler);
  // A secondary core must have its own selected transport and ELF, not
  // silently use the primary core's running-task slot.
  const selected=plan?.hart==null || (target.connection?.hart??0)===plan.hart;
  const step=valid && selected?{pointer,label:kernel?.label,scheduler:taskRam(plan,scheduler)?scheduler:undefined}:undefined;
  if(!kernel || !elf?.symbols || !elf.header || elf.header.elfClass!==32)
    return {step,...(!kernel && candidates.length>1 && {ambiguous:true})};
  const {label,tick,free}=kernel;
  const info={kernel:kernel.kernel,label,unit:kernel.unit??"task",tick:word(symbols,tick)?tick:undefined};
  const unit=pxText.message(info.unit==="thread"?"线程":"任务");
  let issue;
  const threadAbi=kernel.describe?threadLayout(elf,kernel):undefined;
  const missing=kernel.list?.filter(name=>!symbols.get(name));
  if(missing?.length)issue=pxText.message("缺少{0}列表符号 {1}",unit,missing.join("、"));
  else if(kernel.dynamic && (elf.header.architecture!=="RISCV_RV32" || target.connection?.hart>0))
    issue=pxText.message("当前内核移植尚不支持此目标的线程布局");
  else if(kernel.dynamic && !valid)issue=pxText.message("ELF 没有提供可用的单核线程描述");
  else if(!kernel.dynamic && !taskRam(plan,root))issue=pxText.message("当前{0}指针不在所选内核的 RAM 中",unit);
  else if(threadAbi===null)
    issue=pxText.message("ELF 的{0}控制块布局与该内核移植不一致",unit);
  else if(!selected || !threadAbi && sdkThreads[kernel.kernel] && elf.header.architecture!=="RISCV_RV32")
    issue=pxText.message("当前内核移植缺少已知的{0}控制块布局",unit);
  if(issue)Object.assign(info,pxText.field("unavailable",issue));
  return {info,step,threadAbi,member,root:kernel.dynamic?pointer:root,free:word(symbols,free),profile:kernel};
}

function taskImage(image,context){
  const {profile,info}=context;
  if(info.unavailable)throw Error(info.label+" · "+info.unavailable);
  const elf=image.monitor;
  if(profile.layout && !profile.layout(elf))throw Error(info.label+pxText(" 控制块布局无法解析"));
  // A leftover application object with another kernel's name must not win
  // over the resolved kernel in Insight's symbol-based parser.
  const symbols=elf.symbols.filter(s=>s.sectionIndex!==0 &&
    (!roots.has(s.name) || s.name===profile.root));
  const threadAbi=context.threadAbi;
  const sdk=sdkThreads[profile.kernel];
  const sdkObjects=threadAbi && sdk && elf.header.architecture==="RISCV_RV32" &&
    ["size","next","stack","length","sp","priority","status"].every(key=>threadAbi[key]===sdk[key]);
  // Only use a specialized software frame when the port alias and the
  // installed PendSV handler actually refer to the same code.
  const handler=name=>symbols.find(s=>s.name===name && s.value)?.value;
  const armSavedFrames=(!profile.pendSV || handler(profile.pendSV) &&
    (handler(profile.pendSV)&~1)===(handler("PendSV_Handler")&~1)) && profile.armSavedFrames;
  return {...elf,symbols,threadAbi,sdkObjects,currentMember:context.member,
    armSavedFrames,objectReader:threadAbi && profile.objects};
}
// The WASM index and the task table need to agree on the evidence for
// each direct current-task pointer. Indirect layouts stay in Insight.
const directTaskRoots=kernels.filter(k=>!k.dynamic).map(k=>[k.root,k.markers]);
module.exports={resolveKernel,taskRam,taskImage,directTaskRoots};
