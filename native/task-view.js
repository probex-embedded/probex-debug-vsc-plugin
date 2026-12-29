// SPDX-License-Identifier: BSD-3-Clause
"use strict";
var pxText=typeof module==="object" && module.exports?require("../prototype/i18n.js").text:globalThis.pxText;
// Shared by task inspection, pinned notes and offline answers. All identity
// comparisons use control block addresses. Kernel names are display data.
const TaskView=(()=>{
  const noun=os=>os?.unit==="thread"?pxText("线程"):pxText("任务");
  const pages=os=>({tasks:pxText.label(os?.unit==="thread"?"线程":"任务","tab"),objects:pxText("同步对象"),timers:pxText("定时器")});
  const states={get Running(){return pxText("运行中")},get Ready(){return pxText("就绪")},get Blocked(){return pxText("阻塞")},get Suspended(){return pxText("挂起")},get Deleted(){return pxText("已删除")},get Interrupted(){return pxText("被中断")},get Unknown(){return pxText("未知")}};
  const kinds={get Queue(){return pxText("队列")},get Semaphore(){return pxText("信号量")},get Mutex(){return pxText("互斥锁")},get EventGroup(){return pxText("事件组")}};
  const state=t=>states[t.state]??t.state;
  const kind=o=>kinds[o.kind]??o.kind;
  function stack(t){
    const peak=t.estimatedPeak!=null;
    const used=peak?t.estimatedPeak:t.stackUsed;
    const size=t.stackSize;
    const ratio=size>0 && used!=null?used/size:undefined;
    const percentage=ratio!=null?Math.round(100*ratio):undefined;
    const label=peak?pxText("填充估算峰值"):pxText("当前已用");
    const text=size?used!=null?label+" "+used+" / "+size+" B":pxText("容量 {0} B",size):"";
    const alert=t.stackAlert;
    const warning=!alert?"":alert.code==="low_stack_margin"?
      (alert.source==="fill"?pxText("填充估算"):"")+pxText("栈余量低 · ")+alert.margin+" B":
      (alert.source==="saved"?pxText("保存的 SP"):pxText("当前 SP"))+
      (alert.margin<0?pxText(" 低于栈底 {0} B",-alert.margin):pxText(" 超出栈顶 {0} B",alert.sp-alert.endExclusive));
    return {used,size,peak,percentage,text,warning};
  }
  const addr=n=>"0x"+n.toString(16).padStart(8,"0").toUpperCase();
  const combine=xs=>xs.filter(v=>v!=null&&v!=="").join(" · ");
  function summary(t){
    const s=stack(t);
    return combine([t.name,state(t),t.blockReason?pxText("等待 {0}",t.blockReason):null,
      pxText("优先级 {0}",t.priority),"TCB "+addr(t.tcb),t.source==="saved"?pxText("保存的现场"):null,
      t.pc!=null?"PC "+addr(t.pc):null,t.sp!=null?"SP "+addr(t.sp):null,
      t.savedSp!=null?pxText("保存的 SP {0}",addr(t.savedSp)):null,t.frames?.[0]?.name,s.text,s.warning]);
  }
  // The scheduler's current TCB is authoritative even for duplicate task names.
  // A snapshot collected during execution cannot supply a live SP or PC.
  function currentSummary(os,session){
    const paused=os.phase==="paused";
    const stamp=paused?pxText("停机 #{0}",os.stop):pxText("运行中分次读取");
    const historic=paused && (session.running || session.stop!==os.stop);
    const headline=combine([os.label,stamp]);
    const unit=noun(os).toLowerCase();
    if(os.error)return headline+"\n"+pxText("读取 RTOS 失败，无法确认当前{0}。{1}",unit,pxText.value(os,"error"));
    if(historic)return headline+"\n"+pxText("这是上次读取的{0}列表，无法确定当前{0}。请在 RTOS 面板刷新。",unit);
    const task=os.tasks.find(t=>t.tcb===os.current && t.state==="Running");
    if(!task)return headline+"\n"+pxText("未能确认当前{0}。",unit);
    const {stackSize,stackUsed,estimatedPeak,priority,name}=task;
    const live=paused && task.source==="hart";
    const caption=combine([live?pxText("当前{0} {1}",unit,name):pxText("读取时运行的{0} {1}",unit,name),priority!=null?pxText("优先级 {0}",priority):null]);
    const capacity=stackSize>0?stackSize+" B":null;
    const usage=combine([live && stackUsed!=null?pxText("栈已用 {0}{1}",stackUsed,capacity?" / "+capacity:" B"):
      capacity?pxText("栈容量 {0}",capacity):null,estimatedPeak!=null?pxText("填充估算峰值 {0} B",estimatedPeak):null]);
    const values=combine(["TCB "+addr(task.tcb),live && task.sp!=null?"SP "+addr(task.sp):null,
      live && task.pc!=null?"PC "+addr(task.pc):null]);
    return [headline,caption,usage,stack(task).warning,values,
      !live?pxText("没有当前 CPU 的栈指针，无法确定此刻的栈用量。"):null,pxText.value(os,"warning")].filter(Boolean).join("\n");
  }
  function members(o,os){
    const label=a=>combine([os.tasks.find(t=>t.tcb===a)?.name,addr(a)]);
    return {owner:o.ownerTcb!=null?label(o.ownerTcb):o.ownerTask,
      waiters:o.waitingTcbs?.map(label)??o.waitingTasks??[]};
  }
  function count(o){
    if(o.kind==="EventGroup")return addr(o.count);
    return o.count+(o.maxCount?"/"+o.maxCount:"");
  }
  function objectSummary(o,os){
    const {owner,waiters}=members(o,os);
    return combine([kind(o),o.name,addr(o.address),count(o),owner?pxText("持有 {0}",owner):null,
      waiters.length?pxText("等待 {0}",waiters.join("、")):null]);
  }
  function timerSummary(t){
    return combine([t.name,t.address!=null?addr(t.address):null,t.active?pxText("活动"):pxText("停止"),t.autoReload?pxText("周期"):pxText("单次"),
      t.periodTicks!=null?pxText("设定 {0} Tick",t.periodTicks):null,t.active&&t.remainingTicks!=null?pxText("剩余 {0} Tick",t.remainingTicks):null,t.callbackName]);
  }
  // Pin only fields needed for the human-readable note. Retranslate that
  // frozen observation, even after a later stop has replaced the live list.
  function capture(os,page,item,time){
    const {unit,label,phase,stop}=os;
    const entry={...item};
    if(entry.frames)entry.frames=entry.frames.slice(0,1).map(({name})=>({name}));
    const refs=new Set([item.ownerTcb,...(item.waitingTcbs??[])]);
    const tasks=page==="objects"?os.tasks.filter(t=>refs.has(t.tcb)).map(({name,tcb})=>({name,tcb})):[];
    return {unit,label,phase,stop,page,entry,time,tasks};
  }
  function note(snapshot){
    const {page,entry,label,time,phase,stop}=snapshot;
    const format={tasks:summary,objects:objectSummary,timers:timerSummary}[page];
    return combine([pages(snapshot)[page],label,time,phase==="paused"?pxText("停机 #{0}",stop):
      pxText("运行中分次读取"),format(entry,snapshot)]);
  }
  const currentFirst=os=>(a,b)=>Number(b.tcb===os.current)-Number(a.tcb===os.current);
  return {noun,pages,state,kind,stack,summary,capture,note,currentSummary,objectSummary,timerSummary,currentFirst,count};
})();
if(typeof module!=="undefined")module.exports=TaskView;
