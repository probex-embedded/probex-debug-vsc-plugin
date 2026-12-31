"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const {functionEntry,ruleFor,DataPoints}=require("./hardware-points.cjs");
const {architecture}=require("./architectures.cjs");
const {selectFrame}=require("./frames.cjs");
const {DebugInfo}=require("./debug-info.cjs");
const {annotations}=require("./cpu-registers.js");
const {createBoard}=require("./drivers.cjs");
const {callReturnAddress}=require("./call-site.cjs");
const {resolveKernel}=require("./rtos-kernels.cjs");
const {StepQueue}=require("./insight-live.cjs");
const {taskContext}=require("./step-context.cjs");
const {readTasks}=require("./rtos.cjs");
const {selectSignals,scalar,valueText,printable,channelPlan}=require("./signals.cjs");
const {Instruments}=require("./instruments.cjs");
const {capabilities,disassemble,location,variable}=require("./adapter.cjs");
const {hex}=require("../prototype/session.js");
const {randomUUID}=require("node:crypto");
const path=require("node:path");

const thread={threadId:1,allThreadsContinued:true};
const {edit}=require("./edits.cjs");
const supported={...capabilities,supportsSetExpression:true,supportsSetVariable:true,supportsWriteMemoryRequest:true,supportsExceptionInfoRequest:true,supportsRestartRequest:true,supportsDataBreakpoints:true,supportsFunctionBreakpoints:true};
const patchHit=(board,obs)=>obs.reason==="e_break" && board.flashPoints?.has(Number(obs.pc));
const normalize=file=>process.platform==="win32"?path.resolve(file).toLowerCase():path.resolve(file);
const sourceKey=(t,source)=>source?.path && Object.keys(t.paths).find(k=>normalize(t.paths[k])===normalize(source.path));
const {locations}=require("./source-index.cjs");
const covers=(p,pc)=>p.addresses?p.addresses.includes(pc):p.address===pc;
const {loadLabel,memoryAccess,probeAddress}=require("./memory-map.cjs");
const medium=t=>loadLabel(t.plan);

class HardwareAdapter {
  constructor(vscode,target,onChange,board=createBoard(target),openBoard=createBoard,nextGeneration=()=>target.generation+1) {
    this.openBoard=openBoard;
    this.nextGeneration=nextGeneration;
    this.board=board;
    this.pointSpecs=new Map();
    this.useSymbols(target);
    this.onChange=onChange;
    this.report=message=>vscode.window.showErrorMessage(message);
    this.out=new vscode.EventEmitter();
    this.onDidSendMessage=this.out.event;
    this.seq=0;
    this.ready=false;
    this.pendingPoints=new Map();
    this.native=new Map();
    this.dataPoints=new DataPoints(this);
    this.insight=new Set();
    this.queue=Promise.resolve();
    this.controlWaiting=0;
    this.runWaiting=0;
    this.threadIds=new Map();
    this.nextThread=2;
    this.id=randomUUID();
    this.session={generation:target.generation,phase:"connecting",stop:0,owner:"human",log:[],stops:[],
      breaks:new Map(),instructionBreaks:new Map(),functionBreaks:new Map(),scene:{phase:"connecting"}};
  }

  useSymbols(target) {
    this.arch=architecture(target.image.machine);
    this.target=target;
    this.functions=target.image.symbols.filter(s=>s.type==="FUNC");
    this.globals=new Map(target.variables.map(v=>[v.name,v]));
    this.debugInfo=new DebugInfo(target,this.board);
    this.debugInfo.readMember=(name,format)=>this.readGlobal(name,format);
    this.rtos=resolveKernel(target);
    const identify=taskContext(target,this.rtos);
    this.currentTask=identify && ((board,starting)=>
      starting && this.session.scene.atImageEntry?undefined:identify(board,starting));
    this.live=new Instruments(this);
  }
  // Keep the original target object: the SWD port holds its identity until
  // disconnect. Only finish an explicitly started trace before switching.
  loadSymbols(next,expectedGeneration) {
    return this.enqueue(async()=>{
      const s=this.session,t=this.target;
      if(!this.ready || s.phase!=="attached" || s.controlRequested ||
         expectedGeneration!=null && expectedGeneration!==s.generation ||
         t.board!==next.board || t.coreId!==next.coreId || t.probe.address!==next.probe.address)return false;
      clearTimeout(this.timer);
      await this.finishTrace();
      const {peripherals,data}=this.live;
      this.live.stop();
      const previous=t.image.empty?undefined:this.moduleInfo();
      t.debugIndex?.dispose?.();
      for(const key of ["debugIndex","sourceIndex","statements","sourceStatus","indexWarning","watches"])delete t[key];
      Object.defineProperties(t,Object.getOwnPropertyDescriptors(next));
      this.useSymbols(t);
      this.live.peripherals=peripherals;
      this.live.data.memory=data.memory;
      this.live.data.peripherals=data.peripherals;
      s.generation=s.scene.generation=t.generation;
      // Re-resolve pending source and function points on the first manual
      // pause. Address-only requests from an earlier image are stale.
      this.pendingPoints.delete("instruction");
      this.pointSpecs.delete("instruction");
      // Pending data points carry global names, resolved on the first pause.
      if(previous)this.event("module",{reason:"removed",module:previous});
      this.event("module",{reason:"new",module:this.moduleInfo()});
      this.record("ProbeX",t.image.name);
      return true;
    });
  }
  moduleInfo(){
    const t=this.target;
    return {id:t.binding,name:t.image.name,path:t.elfPath,
      symbolStatus:t.lines.size?pxText("DWARF 行表"):pxText("无源码映射")};
  }

  // Serialize DAP requests and webview actions. A short device-side wait
  // yields between polls so the user can pause or terminate a running hart.
  enqueue(task,control=false) {
    if(control!=="batch")this.batch=undefined;
    if(control==="run" || control==="batch")this.runWaiting++;
    else if(control){
      this.controlWaiting++;
      // periodic_dump owns the wire until its reply. Invalidate its token
      // immediately so a late frame cannot become the next stop's data.
      this.live.stopSample();
    }
    const result=this.queue.then(()=>{
      if(control==="run" || control==="batch")this.runWaiting--;
      else if(control)this.controlWaiting--;
      return task();
    });
    this.queue=result.catch(()=>{});
    return result;
  }
  event(event,body={}) { this.out.fire({type:"event",seq:++this.seq,event,body}) }
  record(who,action) {
    const s=this.session;
    s.log.unshift({stop:s.stop,who,action});
    s.log.length=Math.min(s.log.length,32);
    this.event("output",{category:"console",output:who+" · "+action+"\n"});
  }
  async land(snapshot,reason,decision) {
    const s=this.session, t=this.target, row=t.byAddress.get(snapshot.pc);
    const file=row?.file, line=row?.line;
    // The PC can be in ROM or in a gap between sections. Keep the device PC
    // in those frames instead of assigning it an unrelated source location.
    const fn=row && this.functions.findLast(f=>f.address<=snapshot.pc && (!f.size || snapshot.pc<f.address+f.size));
    const name=fn?.name || row?.symbolLabel || hex(snapshot.pc);
    const scene={...snapshot,file,line,function:name};
    // Before the first instruction, RAM may still hold a previous
    // scheduler's task list. It cannot identify this launch's thread.
    scene.atImageEntry=decision?.edit?s.scene.atImageEntry:
      !!decision?.reset || reason==="entry" && t.request==="launch" && snapshot.pc===t.plan.entry;
    const prepared=decision?.prepared;
    if(prepared)Object.assign(scene,prepared);
    const warning=prepared?decision.warning:await this.debugInfo.capture(scene,{edit:decision?.edit});
    scene.csr=this.arch.decodeTrap?.(t,scene.registers);
    if(warning)this.event("output",{category:"console",output:`${pxText("调用栈 · {0}",warning)}
`});
    if(decision?.edit){
      const {dataBreakpoint,hitCounts,stepContext,stepOver,stepOut,selectedFrameId,selectedTask}=s.scene;
      if(t.image.machine===40)scene.armException=await require("./arm-stop.cjs").exceptionContext(t,this.board,scene.registers);
      s.scene={...scene,dataBreakpoint,hitCounts,stepContext,stepOver,stepOut,phase:s.phase,generation:s.generation,stop:s.stop};
      this.live.stop(snapshot);
      // VS Code need not resend its selection when an edit preserves the ID.
      if(selectedFrameId!=null){
        if(selectedTask!=null)await this.refreshSavedFrames(selectedTask);
        const selected=this.debugInfo.frameById.get(selectedFrameId);
        if(selected)selectFrame(this,selected);
      }
      return;
    }
    if(s.scene.pc!=null && s.stop) {
      const {stop,pc,file,line,registers,variables}=s.scene;
      s.previous={stop_id:stop,pc:hex(pc),file,line,function:s.scene.function,registers,variables};
    }
    const point=s.functionBreaks.get(snapshot.pc)??s.instructionBreaks.get(snapshot.pc)??s.breaks.get(file+":"+line);
    const data=decision?.data;
    const hit=decision?decision.halt:point && covers(point,snapshot.pc) && reason!=="entry";
    if(hit)reason=data?"data breakpoint":"breakpoint";
    if(t.image.machine===40){
      const {exceptionContext,storeWriter}=require("./arm-stop.cjs");
      const arm=scene.armException=await exceptionContext(t,this.board,scene.registers);
      if(arm && arm.ipsr>=3 && arm.ipsr<=7){
        if(snapshot.vectorCatch && !hit)reason="exception";
        const frame=arm.stacked;
        const source=frame?.file && frame.line?location(t,t.byAddress.get(Number(frame.pc)).file):undefined;
        const status=[arm.name,...(arm.flags??[]),arm.exc_return,arm.unavailable,frame?.domain,frame && "Stacked PC "+frame.pc,frame?.instruction].filter(Boolean).join(" · ");
        this.record("ProbeX",status);
        this.event("output",{category:"console",output:status+"\n",...(source?.path && {source,line:frame.line,column:1})});
      }
      if(data){
        const writer=storeWriter(t,scene,data);
        if(writer){
          data.writer=writer;
          const source=writer.file && writer.line?location(t,t.byAddress.get(Number(writer.pc)).file):undefined;
          this.event("output",{category:"console",output:data.name+" ← "+writer.pc+" · "+writer.instruction+"\n",
            ...(source?.path && {source,line:writer.line,column:1})});
        }
      }
    }
    if(data)scene.dataBreakpoint=data;
    if(decision?.counts)scene.hitCounts=decision.counts;
    if(decision?.error)scene.breakpointError=decision.error;
    const access=data?.evidence?.access;
    const operation=access?.read && access?.write?pxText("读写"):access?.read?pxText("读取"):access?.write?pxText("写入"):"";
    let pointReason=pxText("硬件断点");
    if(reason==="breakpoint"){
      const kind=await this.board.breakpointKind?.(snapshot.pc);
      if(kind==="software")pointReason=pxText("Flash 软件断点");
      else if(kind==="unknown")pointReason=pxText("断点");
    }
    s.reason={exception:scene.armException?.name,entry:medium(t)+pxText(" 下载已校验")+(t.stopAt?" · "+t.stopAt:""),step:pxText("单步"),pause:pxText("暂停"),breakpoint:pointReason,"data breakpoint":pxText("数据断点 · {0}{1}",operation?operation+" ":"",data?.name)}[reason];
    s.stopReason=reason;
    s.phase="paused";
    s.owner="human";
    s.identity=this.id+"/"+(++s.stop);
    s.scene={...scene,phase:s.phase,generation:s.generation,stop:s.stop};
    this.savedThreads=new Map();
    this.live.stop(snapshot);
    s.stops.unshift({stop:s.stop,pc:snapshot.pc,file,line,function:scene.function});
    s.stops.length=Math.min(32,s.stops.length);
    this.record("ProbeX",s.reason+" #"+s.stop+" · "+hex(snapshot.pc)+(file && line?" · "+file+":"+line:""));
    this.event("stopped",{reason,threadId:1,allThreadsStopped:true,
      ...(reason==="exception" && {description:scene.armException.name,text:scene.armException.flags?.join(", ")}),
      ...(hit && decision?.counts?.length && {description:s.reason+" · "+pxText("命中 {0} 次",decision.counts.join(" / "))}),
      ...(hit && {hitBreakpointIds:[data?.id??point.id]})});
    this.onChange(this);
  }

  async setPoints(specs,source,kind=source?"source":"instruction") {
    const s=this.session,t=this.target,byLine=kind==="source",byName=kind==="function";
    const file=sourceKey(t,source);
    const group=byLine?"source:"+source.path:kind;
    if(specs.length)this.pointSpecs.set(group,{specs,source,kind});
    else this.pointSpecs.delete(group);
    // VS Code owns breakpoints in other projects. Preserve their specifications
    // for symbol reload without scheduling them on this core.
    if(byLine && !file){
      if(t.request==="attach" && !s.controlRequested && specs.length)this.pendingPoints.set(group,{specs,source,kind});
      else this.pendingPoints.delete(group);
      return {breakpoints:specs.map(({line})=>({verified:false,line,message:pxText("当前 ELF 不包含此源文件")}))};
    }
    const rules=new Map();
    const entries=specs.map(spec=>{
      let address;
      try {
        const addresses=byLine?locations(t,file,spec.line):undefined;
        address=byName?functionEntry(t,this.functions,spec):
          byLine?addresses[0]:Number(spec.instructionReference)+(spec.offset??0);
        const row=t.byAddress.get(address);
        if(!row)throw Error(byLine?pxText("请选择可执行的源码行"):pxText("请选择 ELF 指令起点"));
        if(rules.has(address))throw Error(pxText("同一指令已有断点"));
        const old=byLine?s.breaks.get(file+":"+spec.line):
          byName?s.functionBreaks.get(address):this.native.get(address);
        rules.set(address,{file,address,addresses,id:address,...(byName && {name:spec.name.trim()}),rule:ruleFor(spec,old?.rule)});
        return {verified:true,...(row.line && {line:row.line,column:1}),id:address,instructionReference:hex(address),
          ...(byName && row.file && t.paths[row.file] && {source:location(t,row.file)})};
      }catch(e){return {verified:false,line:spec.line,message:e.message}}
    });
    if(t.request==="attach" && !s.controlRequested) {
      // DAP sends editor points at startup. Resolve against the local ELF, but
      // defer hardware installation until an explicit pause, retaining IDs.
      this.pendingPoints.set(group,{specs,source,kind});
      for(const p of entries)if(p.verified)Object.assign(p,{verified:false,message:pxText("仅附加 · 手动暂停后启用")});
      return {breakpoints:entries};
    }
    const points=entries.filter(item=>item.verified).map(item=>{
      const point=rules.get(item.id);
      return {item,point,pcs:point.addresses??[item.id],installed:[]};
    });
    // While halted the DAP tables own the desired layout. A verified
    // location has resolved against the ELF, with no target access here.
    let errors=new Map();
    if(this.deferPoints)this.layoutPending=true;
    else {
      const keep=new Set(this.insight);
      if(kind!=="instruction")for(const pc of this.native.keys())keep.add(pc);
      if(!byName)for(const pc of s.functionBreaks.keys())keep.add(pc);
      for(const p of s.breaks.values())if(!byLine || p.file!==file)
        for(const pc of p.addresses??[p.address])keep.add(pc);
      if(this.returnPc!==undefined)keep.add(this.returnPc);
      for(const pc of this.frame?.destinations??[])keep.add(pc);
      errors=await this.applyPoints(points.map(p=>p.point),keep);
    }
    for(const p of points)for(const pc of p.pcs){
      if(errors.has(pc))p.error=errors.get(pc);
      else p.installed.push(pc);
    }
    for(const {item,point,pcs,installed,error} of points){
      if(!installed.length){
        item.verified=false;
        item.message=error;
        rules.delete(item.id);
        continue;
      }
      if(byLine){
        point.addresses=installed;
        item.instructionReference=hex(installed[0]);
        const coverage=installed.length<pcs.length?pxText("断点覆盖 {0}/{1} 个位置 · {2}",installed.length,pcs.length,error):"";
        const version=t.sourceStatus?.get(file);
        const warning=version==="edited" || version==="mismatch"?pxText("源码已改动 · ELF 行号未更新"):"";
        if(coverage || warning)item.message=[coverage,warning].filter(Boolean).join(" · ");
      }
      const waiting=this.waitingStatus(point);
      if(waiting){
        Object.assign(item,waiting);
        point.installError=waiting.message;
      }
    }
    if(byLine) {
      for(const [key,p] of s.breaks) if(p.file===file) s.breaks.delete(key);
      for(const [address,p] of rules)s.breaks.set(file+":"+t.byAddress.get(address).line,p);
    }else if(byName)s.functionBreaks=rules;
    else this.native=rules;
    this.syncPoints();
    return {breakpoints:entries};
  }
  get deferPoints(){
    const t=this.target;
    return t.request==="launch" && t.flashBreakpoints && this.session.phase!=="running" &&
      t.plan.ranges.some(r=>r.type==="flash");
  }
  waitingStatus(point){
    const waiting=this.board.waitingHardware;
    if(!waiting?.size)return;
    const pcs=point.addresses??[point.address];
    const n=pcs.filter(pc=>!waiting.has(pc)).length;
    if(n===pcs.length)return;
    const reason=pxText("此指令需要硬件断点，正在等待空闲槽位");
    return {verified:n>0,message:n?pxText("断点覆盖 {0}/{1} 个位置 · {2}",n,pcs.length,reason):reason};
  }
  reportPlacement(point,errors){
    const failed=(point.addresses??[point.address]).find(pc=>errors.has(pc));
    const status=failed!==undefined?{verified:false,message:errors.get(failed)}:this.waitingStatus(point);
    if(!status && !point.installError)return;
    point.installError=status?.message;
    this.event("breakpoint",{reason:"changed",breakpoint:{id:point.id,...(status??{verified:true})}});
  }
  async applyPoints(rules,keep=new Set()){
    const b=this.board,rounds=[];
    // A running edit replaces only one DAP group. A freed trigger can
    // also satisfy a pending point in a different file or group.
    const retry=[...(b.waitingHardware??[])].filter(pc=>keep.has(pc));
    for(const pc of retry)keep.delete(pc);
    if(retry.length)rounds.push(retry);
    // Every logical breakpoint gets its first location before extra ranges.
    for(const p of rules){
      const pcs=p.addresses??[p.address];
      for(let i=0;i<pcs.length;i++)(rounds[i]??=[]).push(pcs[i]);
    }
    const desired=new Set(keep);
    for(let i=0;i<rounds.length;i++){
      rounds[i]=rounds[i].filter(pc=>{
        if(desired.has(pc))return false;
        desired.add(pc);
        return true;
      });
    }
    if(b.target?.flashRecovery)
      await b.target.flashRecovery.arm([...desired].filter(pc=>b.canFlashPoint(pc,true)));
    for(const pc of b.waitingHardware??[])if(!desired.has(pc))b.waitingHardware.delete(pc);
    const remove=[];
    for(const pc of b.points)if(!desired.has(pc)){
      if(b.flashPoints?.has(pc) && b.installPoints)remove.push(pc);
      else await b.point(pc,false,true);
    }
    if(b.installPoints){
      const errors=await b.installPoints(rounds,remove,this.deferPoints);
      if(retry.length){
        const s=this.session;
        for(const p of [...s.breaks.values(),...s.functionBreaks.values(),...s.instructionBreaks.values()])
          if(retry.some(pc=>covers(p,pc)))this.reportPlacement(p,errors);
      }
      return errors;
    }
    const errors=new Map();
    for(const round of rounds)for(const pc of round){
      try{await b.point(pc,true,true)}catch(e){errors.set(pc,e.message)}
    }
    return errors;
  }
  async flushPoints(){
    if(this.board?.layoutError)throw this.board.layoutError;
    if(!this.layoutPending)return;
    const s=this.session;
    const rules=[...s.breaks.values(),...s.functionBreaks.values(),...s.instructionBreaks.values()];
    const errors=await this.applyPoints(rules);
    for(const p of rules)this.reportPlacement(p,errors);
    if(errors.size)throw Error(errors.values().next().value);
    this.layoutPending=false;
  }
  syncPoints() {
    const map=this.session.instructionBreaks;
    map.clear();
    for(const address of this.insight)map.set(address,{id:address,address});
    for(const [address,p] of this.native)map.set(address,p);
    if(this.frame?.origin!==undefined && !this.userPoint(this.frame.origin))this.frame.origin=undefined;
    if(this.ready) this.onChange(this);
  }
  toggleInstruction(address) {
    return this.enqueue(async()=>{
      if(this.session.phase==="attached") throw Error(pxText("仅附加期间请先手动暂停，再设置指令断点"));
      if(!this.ready || this.native.has(address) || !this.target.byAddress.has(address)) return false;
      if(this.deferPoints)this.layoutPending=true;
      if(this.insight.has(address)) {
        if(!this.deferPoints && !this.atDestination(address) && !this.session.functionBreaks.has(address) && !this.hasSourcePoint(address)) await this.board.point(address,false,true);
        this.insight.delete(address);
      } else {
        if(!this.deferPoints)await this.board.point(address,true,true);
        this.insight.add(address);
      }
      this.syncPoints();
      return true;
    });
  }
  globalSymbol(name) {
    return this.globals.get(name)??this.target.image.bindingInfo?.resolve?.(name);
  }
  globalVariable(name,format) {
    const object=this.target.image.bindingInfo?.aggregates?.get(name);
    if(object)return this.debugInfo.aggregate(this.debugInfo.frame(),name,object,true);
    const values=this.session.scene.variables,symbol=this.globalSymbol(name);
    const type=symbol?.typeName??"uint"+(symbol?.size??4)*8+"_t";
    if(Object.hasOwn(values,name)){
      const value=values[name];
      return variable(name,symbol?valueText(symbol,value,format?.hex):value,type,symbol?.address);
    }
    const info=this.debugInfo;
    if(!info.lazyGlobals.has(name))info.lazyGlobals.set(name,info.handle({lazyGlobal:name}));
    return {...variable(name,"…",type,symbol.address,info.lazyGlobals.get(name)),presentationHint:{lazy:true}};
  }
  async readGlobal(name,format) {
    const symbol=this.globalSymbol(name);
    const scene=this.session.scene;
    if(symbol && !Object.hasOwn(scene.variables,name)){
      const raw=await this.readMemory({memoryReference:symbol.address,count:symbol.size});
      const value=printable(scalar(Buffer.from(raw.data,"base64"),symbol));
      scene.variables={...scene.variables,[name]:value};
      if(!this.live.data.variables.some(v=>v.name===name))this.live.data.variables=[...this.live.data.variables,symbol];
      this.onChange(this);
    }
    return this.globalVariable(name,format);
  }
  variables(ref,format,start=0,count) {
    const {registers,variables}=this.session.scene;
    if(ref===1){
      const names=new Set([...this.globals.keys(),...Object.keys(variables),...(this.target.image.bindingInfo?.aggregates?.keys()??[])]);
      return [...names].slice(start,count?start+count:undefined).map(name=>this.globalVariable(name,format));
    }
    if(ref===2)return Object.entries(registers).map(([k,v])=>{
      const {csr}=this.session.scene;
      const ref=csr?.fields[k]?this.debugInfo.registerGroup(k,()=>annotations(csr,k)):0;
      return {...variable(k,hex(v),"uint32_t",undefined,ref),evaluateName:"$"+k};
    });
    return [];
  }
  async refreshSavedFrames(tcb){
    if(this.debugInfo.saved.has(tcb))return;
    if(!this.savedThreads.size)await this.threads();
    const task=[...this.savedThreads.values()].find(t=>t.tcb===tcb);
    if(task)await this.debugInfo.savedFrames(task,task.context);
  }
  async focusTask(tcb,identity){
    // Reuse the thread list for this stop. Thread 1 represents the executing
    // context, which can belong to a different TCB at the next stop.
    const s=this.session;
    if(s.phase!=="paused" || s.identity!==identity)return;
    await this.threads();
    const os=this.live.data.rtos;
    if(!os?.valid || os.stop_identity!==identity || s.identity!==identity || s.phase!=="paused")return;
    const threadId=os.current===tcb?1:this.threadIds.get(tcb);
    if(threadId!==1 && this.savedThreads.get(threadId)?.tcb!==tcb)return;
    // VS Code picks the top frame from stackTrace and publishes the selection
    // through onDidChangeActiveStackItem. Do not land again or touch the CPU.
    this.event("stopped",{reason:"pause",threadId,allThreadsStopped:true,preserveFocusHint:false});
  }
  async threads() {
    const s=this.session,t=this.target;
    const cpu={id:1,name:t.core+" · "+t.access+pxText(" · 真机")};
    const threads=[cpu];
    // Never turn an attach or a running Threads request into target I/O.
    if(s.phase!=="paused" || s.scene.atImageEntry || !this.rtos.info || this.rtos.info.unavailable)return {threads};
    this.savedThreads.clear();
    const os=await this.live.pausedTasks();
    if(!os || os.stop!==s.stop || !os.valid)return {threads};
    for(const task of os.tasks){
      const label=task.name+" · "+hex(task.tcb);
      if(task.tcb===os.current){cpu.name=label+" · "+t.access;continue}
      // Unwinding can be unavailable on this port. Still list the task,
      // returning an empty stack rather than the live core's frames.
      if(!Number.isInteger(task.tcb))continue;
      if(!this.threadIds.has(task.tcb))this.threadIds.set(task.tcb,this.nextThread++);
      const id=this.threadIds.get(task.tcb);
      this.savedThreads.set(id,task);
      threads.push({id,name:label+" · "+task.state});
    }
    return {threads};
  }
  async evaluate(expression,frameId,format) {
    const name=expression.trim();
    const frame=this.debugInfo.frame(frameId??this.session.scene.selectedFrameId??this.debugInfo.frames?.[this.session.scene.selectedFrame??0]?.id);
    const reg=name.replace(/^\$/,"");
    const canonical=this.arch.register(reg);
    const explicit=/^\$[a-z]\w*$/i.test(name);
    // A variable can be named pc, x15 or sp. Explicit register Watches
    // always retain their namespace, including after changing stack frame.
    if(frame.task!=null && explicit){
      const n=frame.savedRegisters?.[canonical];
      if(!Number.isInteger(n))throw pxText.error("任务保存的现场中没有寄存器 {0}",name);
      return {result:hex(n),type:"uint32_t",variablesReference:0};
    }
    if(explicit && Object.hasOwn(this.session.scene.registers,canonical)){
      if(frame.level)throw Error(pxText("寄存器仅在当前执行帧中可用"));
      return {result:hex(this.session.scene.registers[canonical]),type:"uint32_t",variablesReference:0};
    }
    if(name.includes("$") && !explicit){
      const registers=frame.task!=null?frame.savedRegisters:frame.level?undefined:this.session.scene.registers;
      const expanded=name.replace(/\$([a-z]\w*)/gi,(token,alias)=>{
        const key=this.arch.register(alias);
        if(!key)return token;
        if(!Number.isInteger(registers?.[key]))throw pxText.error("寄存器仅在当前执行帧中可用");
        return hex(registers[key]);
      });
      return this.debugInfo.evaluate(frame,expanded,format);
    }
    const root=/^[a-z_]\w*/i.exec(name)?.[0];
    if(frame.items.some(item=>item.name===root))return this.debugInfo.evaluate(frame,name,format);
    if(this.target.image.bindingInfo?.aggregates?.has(name)){
      const {value,evaluateName,name:label,...details}=this.globalVariable(name,format);
      return {result:value,...details};
    }
    const v=this.globalSymbol(name) || Object.hasOwn(this.session.scene.variables,name)
      ? await this.readGlobal(name,format)
      : frame.task==null && !frame.level && this.variables(2).find(v=>v.name===canonical);
    if(!v)return this.debugInfo.evaluate(frame,name,format);
    return {result:v.value,type:v.type,variablesReference:v.variablesReference??0,memoryReference:v.memoryReference};
  }
  async readMemory({memoryReference,offset=0,count}) {
    const address=Number(memoryReference)+offset;
    const pad=address%4;
    const start=address-pad, length=Math.ceil((pad+count)/4)*4;
    const {memoryMap,board}=this.target.plan;
    const bank=memoryMap.find(r=>start>=r.start && start+length<=r.end);
    if(!Number.isSafeInteger(address) || address<0 || !Number.isSafeInteger(count) || count<=0 || !bank)
      throw Error(pxText("请选择 {0} 单个 RAM 或 Flash 区域内的有效范围",board));
    if(this.session.phase==="attached")await this.board.completeAttach();
    const path=memoryAccess(this.target,start,length,this.session.phase==="paused");
    const parts=[];
    for(let pos=0;pos<length;pos+=4096){
      const n=Math.min(4096,length-pos);
      const part=path==="progbuf"?await this.board.cpuBytes(start+pos,n):
        await this.board.read(probeAddress(this.target.plan,bank,start+pos),n);
      if(part.length!==n)throw pxText.error("目标内存读取不完整 {0}",hex(start+pos));
      parts.push(part);
    }
    const bytes=parts.length===1?parts[0]:Buffer.concat(parts);
    return {address:hex(address),data:bytes.subarray(pad,pad+count).toString("base64")};
  }

  hasSourcePoint(address) {
    return [...this.session.breaks.values()].some(p=>covers(p,address));
  }
  userPoint(pc) {
    if(this.board.waitingHardware?.has(pc))return false;
    return this.session.instructionBreaks.has(pc) || this.session.functionBreaks.has(pc) || this.hasSourcePoint(pc);
  }
  get returnPc() {return this.frame?.destination}
  async temporaryPoint(destination) {
    try {await this.board.point(destination,true);return false}
    catch(e){
      if(e.code==="breakpoint_slot_exhausted" || /Breakpoint slot exhausted|BreakpointSlotExhausted/i.test(e.message))return true;
      throw e;
    }
  }
  atDestination(pc){
    return this.frame?.destinations?.has(pc)??(this.frame!=null && pc===this.returnPc);
  }
  async runToCursor(addresses){
    if(!this.ready || this.session.phase!=="paused")throw pxText.error("请先暂停 {0}",this.target.access);
    const destinations=new Set(addresses);
    if(destinations.has(this.session.scene.pc))return;
    await this.flushPoints();
    const task=await this.currentTask?.(this.board,true);
    const frame={kind:"cursor",destinations,task,skipped:0,stepping:false};
    this.frame=frame;
    try{
      for(const address of destinations){
        if(this.board.points.has(address))continue;
        if(await this.temporaryPoint(address)){frame.stepping=true;break}
      }
      return await this.advance("continue");
    }catch(error){
      if(this.frame===frame)await this.clearTemporary();
      throw error;
    }
  }
  async clearTemporary(){
    const f=this.frame;
    if(!f)return;
    for(const pc of f.destinations??(f.stepping?[]:[f.destination])){
      if(!this.userPoint(pc) && (!f.destinations || this.board.points.has(pc)))await this.board.point(pc,false);
    }
    this.frame=undefined;
  }
  async reset(mode){
    if(!this.ready)throw pxText.error("当前会话未连接");
    const resume=mode==="resetRun" || mode==="reset" && this.session.phase!=="paused";
    await this.finishTrace();
    await this.halt();
    const b=this.board;
    if(this.session.phase!=="paused")throw pxText.error("当前会话未连接");
    const watches=[...this.dataPoints.active.values()];
    try{
      this.layoutPending=true;
      for(const pc of [...b.points])if(!b.flashPoints?.has(pc))await b.point(pc,false,true);
      for(const point of watches)await b.watch(point,false);
      await b.resetAndHalt();
      if(this.target.postResetScript)await require("./init-script.cjs").run(b,"postResetScript");
      await this.flushPoints();
      for(const point of watches)await b.watch(point,true);
      let snapshot;
      if(b.captureReset)snapshot=await b.captureReset();
      else{
        const state=await b.control("status");
        if(state.state!=="halted")throw pxText.error("请先暂停 {0}",this.target.access);
        snapshot=await b.capture(state.observation);
      }
      await this.land(snapshot,"pause",{reset:true});
      if(resume)await this.advance("continue");
    }catch(error){await this.recover(error);throw error}
  }
  async armReturn(call,destination,callerSp,origin) {
    // A prologue or argument setup on this source line may have moved SP.
    const {scene}=this.session, b=this.board;
    const key=this.arch.stackPointer;
    const sp=callerSp??(call===scene.pc?scene.registers[key]:(await b.registers([key]))[key]);
    const task=origin?origin.task:await this.currentTask?.(b,true);
    let stepping;
    try {stepping=await this.temporaryPoint(destination)}
    catch(e) {throw Error(pxText("无法在返回地址 {0} 设置临时硬件断点，调用尚未执行。{1}",hex(destination),e.message))}
    this.frame={stepping,destination,sp,task,kind:callerSp==null?"over":"out",origin:this.userPoint(scene.pc)?scene.pc:undefined,skipped:0};
  }
  // Evaluate only when a rule actually asks for a value. Skipped hits
  // never replace the public stop or acquire globals, RTT or sample windows.
  async decide(obs,watch) {
    const pc=Number(obs.pc), t=this.target, row=t.byAddress.get(pc);
    const decision={halt:!watch && this.insight.has(pc),counts:[]};
    if(watch){
      const {name,address,size,id,accessType}=watch.point;
      decision.data={name,address:hex(address),size,id,accessType,evidence:watch.evidence};
    }
    const points=watch?[watch.point]:[...this.session.breaks.values(),this.native.get(pc),this.session.functionBreaks.get(pc)]
      .filter(p=>p && covers(p,pc));
    const evaluate=async expr=>{
      if(/^\d+$/.test(expr))return expr;
      if(!decision.prepared){
        const registers=await this.board.registers();
        if(registers.pc!==pc)throw Error(pxText("断点处的 PC 已改变"));
        decision.prepared={pc,registers};
        decision.warning=await this.debugInfo.capture(decision.prepared);
      }
      return (await this.debugInfo.evaluate(this.debugInfo.frame(),expr)).result;
    };
    const output=(line,category="console")=>{
      const body={category,output:line+"\n"};
      if(row?.line && t.paths[row.file])Object.assign(body,{source:location(t,row.file),line:row.line,column:1});
      this.event("output",body);
    };
    for(const point of points){
      try {
        const halt=await point.rule.visit(evaluate,line=>{
          output(line);
          const logs=this.session.logpoints??=[];
          logs.push({pc:hex(pc),hit:point.rule.hits,text:line.slice(0,512)});
          if(logs.length>32)logs.shift();
        });
        decision.halt||=halt;
      }catch(e){
        decision.halt=true;
        decision.error=e.message;
        output(pxText("断点 {0} · {1}",hex(pc),e.message),"stderr");
      }
      decision.counts.push(point.rule.hits);
    }
    return decision;
  }
  async resumeHit(obs) {
    const b=this.board;
    // No spare comparator. Keep all user breakpoints intact and use the
    // same return, task and condition checks as the fast path.
    while(this.frame?.stepping){
      if(this.controlWaiting)return this.finishRun(obs,"pause");
      obs=await b.step(Number(obs.pc),obs.stop_id!=null?{if_stop_id:obs.stop_id}:{});
      const pc=Number(obs.pc);
      if(obs.reason==="single_step" && !this.atDestination(pc) && !this.userPoint(pc))continue;
      if(await this.acceptStop(obs,undefined,true)!==true)return;
    }
    // Filtered hits must cross the same instruction as F5. A neighbouring
    // breakpoint may already be the next stop, with no resume in between.
    for(;;){
      if(this.controlWaiting)return this.finishRun(obs,"pause");
      if(this.frame)this.frame.skipped++;
      const pc=Number(obs.pc);
      if(!b.flashPoints?.size || !b.rvAuto?.has(pc))break;
      obs=await b.step(pc,obs.stop_id!=null?{if_stop_id:obs.stop_id}:{});
      if(obs.reason==="trigger_hit" || patchHit(b,obs))return this.acceptStop(obs);
      if(this.controlWaiting || obs.reason && obs.reason!=="single_step")return this.finishRun(obs,"pause");
      if(this.atDestination(Number(obs.pc)))return this.acceptStop(obs);
      if(!this.userPoint(Number(obs.pc)))break;
      const decision=await this.decide(obs);
      if(decision.halt)return this.finishRun(obs,"pause",decision);
    }
    const guard=obs.stop_id!=null?{if_stop_id:obs.stop_id}:{};
    const r=await b.control("resume",guard);
    if(r.guard_accepted===false || r.resumed===false)throw Error(pxText("停机位置已改变，单步已中止"));
    this.board.pausedByUs=false;
    this.schedule(r,guard.if_stop_id);
  }
  async acceptStop(obs,snapshot,iterating=false) {
    const pc=Number(obs.pc), b=this.board, f=this.frame;
    if(obs.vectorCatch)return this.finishRun(obs,"pause");
    const match=await this.dataPoints.match(obs,snapshot);
    const watch=match?.point?match:undefined;
    b.pausedByUs=b.points.has(pc) || !!watch;
    const patch=patchHit(b,obs);
    const steppedReturn=obs.reason==="single_step" && (this.atDestination(pc) || iterating);
    if(obs.reason!=="trigger_hit" && !patch && !steppedReturn)return this.finishRun(obs,"pause");
    if(this.dataPoints.active.size && !match && !patch && !steppedReturn){
      const error=pxText("硬件触发，无法确定命中的断点");
      this.record("ProbeX",error);
      return this.finishRun(obs,"pause",{halt:false,error});
    }
    const returning=this.atDestination(pc);
    if(!watch && !returning && !this.userPoint(pc))return this.finishRun(obs,"pause");
    const decision=await this.decide(obs,watch);
    // An explicit breakpoint in the callee takes priority. A re-entry
    // into the starting point on another stack does not end a step-over.
    if(decision.halt && (watch || !f || returning || pc!==f.origin))
      return this.finishRun(obs,"pause",decision);
    if(f && !watch && (returning || pc===f.origin && decision.halt)){
      if(f.kind==="cursor"){
        if(f.task===undefined || f.task===await this.currentTask(b,false))
          return this.finishRun(obs,"step",decision);
        if(iterating){f.skipped++;return true}
        return this.resumeHit(obs);
      }
      const key=this.arch.stackPointer;
      const expected=returning?f.sp:this.session.scene.registers[key];
      const sp=decision.prepared?.registers[key]??(await b.registers([key]))[key];
      if(sp===expected && (f.task===undefined || f.task===await this.currentTask(b,false))){
        if(returning && f.continuation && !this.controlWaiting){
          if(!f.stepping && !this.userPoint(pc))await b.point(pc,false);
          this.frame=undefined;
          return this.execute(f.continuation.kind,{...f.continuation,stopId:obs.stop_id});
        }
        return this.finishRun(obs,returning?"step":"pause",decision);
      }
    }
    if(iterating){f.skipped++;return true}
    return this.resumeHit(obs);
  }
  async finishRun(obs,reason,decision) {
    const f=this.frame;
    if(f)await this.clearTemporary();
    const snapshot=await this.board.capture(obs,decision?.prepared?.registers);
    if(f && f.kind!=="cursor" && reason==="step")snapshot[f.kind==="out"?"stepOut":"stepOver"]={
      sp:hex(f.sp),task:f.task==null?undefined:hex(f.task),skipped:f.skipped};
    if(f && reason==="step")snapshot.stepContext=this.stepContext(f.task);
    await this.land(snapshot,reason,decision);
  }
  stepContext(task){
    if(task!=null)return {identity:"task",task:hex(task)};
    if(this.rtos.info || this.currentTask || this.rtos.ambiguous)return {identity:"unconfirmed",kernel:this.rtos.info?.label};
    return {identity:"no_rtos_detected"};
  }
  async rejoinTask(obs,task,active,step){
    // Only an actual switch warrants walking saved contexts. Never infer
    // the continuation from PC + instruction size (the step may branch).
    const pc=Number(obs.pc);
    let saved;
    if(this.rtos.info && !this.rtos.info.unavailable)
      saved=await readTasks(this.live,{task,active,pc});
    if(saved && !this.controlWaiting){
      const {destination,sp}=saved;
      const stepping=await this.temporaryPoint(destination);
      // A preempted instruction may still be pending. Resume this same
      // command only at its current or next planned instruction.
      const index=step.path?.[step.index]===destination?step.index:step.index+1;
      const continuation=step.path?.[index]===destination?
        {pc:destination,plan:step.plan,index,origin:step.origin,kind:step.kind}:undefined;
      this.frame={stepping,destination,sp,task,kind:"over",skipped:0,continuation,
        origin:this.userPoint(this.session.scene.pc)?this.session.scene.pc:undefined};
      return this.resumeHit(obs);
    }
    const message=pxText("单步期间任务发生切换，当前停在另一任务中");
    this.event("output",{category:"console",output:message+"\n"});
    return this.finishRun(obs,"pause",{halt:false,error:message});
  }
  async advance(kind,owner="human",count=1,reply) {
    const s=this.session,b=this.board;
    if(!this.ready || s.phase!=="paused") throw Error(pxText("请先暂停 {0}",this.target.access));
    await this.flushPoints();
    if(owner==="ai" && kind==="continue" && !b.points.size && !this.dataPoints.active.size) throw Error(pxText("请先添加源码或指令断点"));
    reply?.(kind==="continue"?{allThreadsContinued:true}:{});
    s.phase="running";
    s.owner=owner;
    s.scene={...s.scene,phase:s.phase};
    this.event("continued",thread);
    this.onChange(this);
    return this.execute(kind,undefined,count);
  }
  async execute(kind,continuation,count=1){
    const s=this.session,b=this.board;
    try {
      let pc=continuation?.pc??s.scene.pc;
      let receipt=continuation?continuation.stopId:s.scene.deviceStop;
      const guard=()=>receipt?{if_stop_id:receipt}:{};
      if(kind!=="out" && (kind!=="continue" || b.points.has(pc))) {
        const sourceStep=kind==="over" || kind==="into";
        const plan=continuation?.plan??(sourceStep?this.debugInfo.plan:undefined);
        // As in Insight's targetControl, a deviation from the planned PC
        // sequence ends a source step, even inside an identical line range.
        const path=plan && (plan.call?[...plan.line,plan.call[0]]:plan.line);
        let index=continuation?.index??0;
        const origin=continuation?.origin??(sourceStep?{task:await this.currentTask?.(b,true)}:undefined);
        const visited=new Set();
        const complete=async obs=>{
          const snapshot=await b.capture(obs);
          if(origin)snapshot.stepContext=this.stepContext(origin.task);
          return this.land(snapshot,"step");
        };
        for(;;) {
          if(this.controlWaiting)return await this.finishRun({pc,stop_id:receipt},"pause");
          visited.add(pc);
          const current=this.target.byAddress.get(pc);
          // Trust the DWARF plan at its own PC only. A branch may leave
          // that linear path, or a stripped image may have no plan.
          let after=plan?.call?.[0]===pc?plan.call[1]:sourceStep && plan?.tail!==pc?
            callReturnAddress(this.target.image.machine,current):undefined;
          if(kind==="over" && plan?.tail===pc)after=await this.debugInfo.tailReturn(pc,s.scene);
          if(kind==="over" && after!==undefined) {
            await this.armReturn(pc,after,undefined,origin);
            break;
          }
          const obs=await b.step(pc,guard(),count);
          receipt=obs.stop_id;
          pc=Number(obs.pc);
          const row=this.target.byAddress.get(pc);
          if(obs.vectorCatch)return await this.finishRun(obs,"pause");
          if(obs.reason==="trigger_hit" || patchHit(b,obs) || this.atDestination(pc))return await this.acceptStop(obs);
          if(this.userPoint(pc)){
            const decision=await this.decide(obs);
            if(decision.halt)return await this.finishRun(obs,"step",decision);
            if(kind==="continue")return await this.resumeHit(obs);
          }
          if(this.controlWaiting)return await this.finishRun(obs,"pause");
          if(origin?.task!=null){
            const active=await this.currentTask(b,false);
            if(active!==origin.task)return await this.rejoinTask(obs,origin.task,active,{plan,path,index,origin,kind});
          }
          if(path && path[++index]!==pc)return await complete(obs);
          if(!row || b.points.has(pc) && !this.userPoint(pc) || kind==="instruction" || after!==undefined ||
              (obs.reason && obs.reason!=="single_step") || sourceStep &&
              (visited.has(pc) || this.target.statements?.has(pc)))
            return await complete(obs);
          if(kind==="continue") break;
          if(!row.line || row.file!==s.scene.file || row.line!==s.scene.line)
            return await complete(obs);
        }
      }
      if(this.controlWaiting)return await this.finishRun({pc,stop_id:receipt},"pause");
      if(this.frame?.stepping)return await this.resumeHit({pc,stop_id:receipt});
      const resumed=await b.control("resume",guard());
      if(resumed?.guard_accepted===false || resumed?.resumed===false)throw pxText.error("停机位置已改变，单步已中止");
      b.pausedByUs=false;
      this.schedule(resumed,receipt);
    } catch(e) {
      await this.recover(e);
    }
  }
  disconnected(error) {
    if(!this.ready)return;
    const s=this.session;
    s.connectionError=error.message;
    this.ready=false;
    clearTimeout(this.timer);
    this.live.stop();
    // A dead runtime cannot restore a launch or release triggers. End DAP
    // after any pending request has received its own error response.
    this.end();
  }
  async recover(e) {
    if(this.session.connectionError || this.session.phase==="attached")return;
    this.report(e.message);
    try {
      const r=await this.board.control("status");
      const obs=r.state==="running"?(await this.board.control("halt")).observation:r.observation;
      if(r.state==="running" || this.board.points.has(Number(obs?.pc))) this.board.pausedByUs=true;
      await this.finishRun(obs,"pause");
    } catch {await this.close()}
  }
  schedule(resume,previousStop) {
    // A short run can hit a breakpoint before the probe returns from resume.
    // Consume only a new, confirmed hit through the usual queued stop handler.
    const hit=resume?.observation;
    const immediate=resume?.stopped && resume.stop_snapshot?.command_accepted &&
      hit?.state==="halted" && hit.reason==="trigger_hit" && hit.stop_id!=null &&
      hit.stop_id!==previousStop && !this.frame && !this.dataPoints.active.size;
    this.timer=setTimeout(()=>this.enqueue(async()=>{
      if(!this.ready || this.controlWaiting || this.session.phase!=="running") return;
      try {
        if(immediate)return await this.acceptStop(hit,resume.stop_snapshot);
        const context=this.frame && this.board.returnContext;
        // A continuous producer owns the port until STOP. Armed points and
        // stepping use bounded windows so that halt notifications still win.
        // Consume the last stream frame before yielding the port. Live
        // reads and the halt check can now use the same STOP.
        const streaming=this.live.streamingScope;
        if(streaming && await this.live.poll())this.onChange(this,"instruments");
        if(!this.controlWaiting && this.live.stopPollDue!==false){
          if(this.live.window?.producer && await this.live.drainScope())this.live.stopSample();
          if(this.live.window)this.live.window.nextStatus=Date.now()+200;
          const timeout_ms=streaming?1:Math.min(this.live.observeDelay??55,this.live.window?10:55);
          const r=await this.board.control("wait_stop",{timeout_ms,...(context && {context})});
          if(r.stopped)return await this.acceptStop(r.observation,r.stop_snapshot);
        }
        if(!streaming && !this.controlWaiting && await this.live.poll()) this.onChange(this,"instruments");
        this.schedule();
      } catch(e) {await this.recover(e)}
    }),immediate || (resume && this.board.flashPoints?.size)?0:this.live.window?this.live.observeDelay:Math.min(12,this.live.observeDelay??12));
  }
  setSignals(names) {
    return this.enqueue(()=>{
      if(!this.ready || this.session.phase==="detached")return false;
      const t=this.target,channels=selectSignals(t.image.bindingInfo,names);
      if(channels.length===t.sampleVariables.length && channels.every((v,i)=>v===t.sampleVariables[i]))return false;
      // Changing the display must never start, stop or interrogate the CPU.
      // Do not retarget an existing timer. An explicitly saved window stays pinned.
      this.live.stopSample();
      if(this.session.phase==="attached" && !this.live.observing)clearTimeout(this.timer);
      const d=this.live.data;
      d.sampleVariables=t.sampleVariables=t.summary.sampleVariables=channels;
      d.sampling=channelPlan(t);
      d.signalRevision=(d.signalRevision??0)+1;
      d.capture=null;
      d.error="";
      this.onChange(this,"instruments");
      return true;
    });
  }
  setWatches(names){
    return this.enqueue(()=>{
      if(!this.ready || this.session.phase==="detached")return false;
      const d=this.live.data;
      const {configureWatch}=require("./live-watch.cjs");
      const watch=configureWatch(this.target,names,d.watch.interval);
      if(watch.variables.length===d.watch.variables.length && watch.variables.every((v,i)=>v.name===d.watch.variables[i].name))return false;
      d.watch=watch;
      if(this.session.phase==="attached" && !this.live.observing)clearTimeout(this.timer);
      this.onChange(this,"instruments");
      return true;
    });
  }
  instrument(msg) {
    if(msg.type==="stopSample" && msg.generation===this.target.generation)this.live.stopSample();
    return this.enqueue(async()=>{
      if(!this.ready || msg.generation!==this.target.generation) return;
      if(this.controlWaiting && ["sample","readTasks","watchStart","startRtt","readRam"].includes(msg.type))return;
      if(msg.type==="readTasks" && this.runWaiting)return;
      const passive=this.session.phase==="attached";
      await this.live.handle(msg);
      if(passive && this.live.observing && ["sample","watchStart","startRtt","readRam"].includes(msg.type)) this.observeWindow();
    });
  }
  observeWindow() {
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.enqueue(async()=>{
      if(!this.ready || this.session.phase!=="attached" || !this.live.observing) return;
      // Explicit capture only. Never run the stop/recovery loop while attached.
      if(!this.controlWaiting && await this.live.poll()) this.onChange(this,"instruments");
      if(this.live.observing)this.observeWindow();
    }),this.live.observeDelay);
  }
  step() {return this.enqueue(()=>this.advance("instruction"),"run")}
  aiStep(id) {return this.fromPanel("instruction",id)}
  aiContinue(id) {return this.fromPanel("continue",id)}
  fromPanel(kind,id) {
    return this.enqueue(()=>{
      if(this.session.identity!==id || this.session.phase!=="paused") return false;
      this.record(pxText("AI 协作"),kind==="continue"?pxText("运行到下个断点"):pxText("单指令对比"));
      return this.advance(kind,"ai");
    },"run");
  }
  pause() {return this.enqueue(()=>this.halt(),true)}
  async halt() {
    if(this.session.phase==="attached") {
      this.session.controlRequested=true;
      clearTimeout(this.timer);
      const b=this.board;
      await b.completeAttach();
      const status=await b.control("status");
      const stopped=status.state==="halted" ? status : await b.control("halt");
      b.pausedByUs=status.state!=="halted";
      await this.land(await b.capture(stopped.observation),"pause");
      for(const {specs,source,kind} of this.pendingPoints.values()) {
        const {breakpoints}=await this.setPoints(specs,source,kind);
        for(const point of breakpoints)if(point.id!=null)this.event("breakpoint",{reason:"changed",breakpoint:{source,...point}});
      }
      this.pendingPoints.clear();
      if(this.pendingData){
        const {specs,ids}=this.pendingData;
        const result=await this.dataPoints.replace(specs,ids);
        result.breakpoints.forEach((point,i)=>this.event("breakpoint",{
          reason:"changed",breakpoint:{id:ids[i],...point}}));
        this.pendingData=undefined;
      }
      return;
    }
    if(this.session.phase!=="running") return;
    clearTimeout(this.timer);
    try {
      const r=await this.board.control("halt");
      this.board.pausedByUs=true;
      await this.finishRun(r.observation,"pause");
    } catch(e) {await this.recover(e)}
  }
  // Only adjacent, explicit instruction requests may coalesce. Source steps,
  // conditions, watchpoints and every non-step request are ordering barriers.
  instruction(request){
    const reply=(req,message)=>this.out.fire({type:"response",seq:++this.seq,request_seq:req.seq,
      command:req.command,success:!message,message,body:{}});
    let work=this.batch;
    if(!work){
      work=this.batch={jobs:[],steps:new StepQueue()};
      this.enqueue(async()=>{
        const s=this.session;
        let error,stopped=false;
        const execute=async(_,count)=>{
          if(!this.ready || s.phase!=="paused" || this.controlWaiting){stopped=true;return 0}
          await this.advance("instruction","human",count,()=>{
            for(const req of work.jobs.splice(0,count))reply(req);
          });
          stopped=s.phase!=="paused" || s.stopReason!=="step";
          return stopped?0:count;
        };
        try{
          const guarded=this.layoutPending || this.board.points.size>0 || this.dataPoints.active.size>0 ||
            !!this.currentTask || !!this.rtos.info || !!this.rtos.ambiguous || !s.scene.deviceStop;
          // Feed Insight one queue window at a time. New DAP requests wait
          // in order and must never run past a breakpoint or manual pause.
          while(work.jobs.length && !stopped){
            const window=Math.min(16,work.jobs.length);
            let drain;
            for(let i=0;i<window;i++)drain=work.steps.submit("inst",execute,undefined,guarded);
            await drain;
          }
        }catch(e){error=e.message}
        finally{
          if(this.batch===work)this.batch=undefined;
          for(const req of work.jobs)reply(req,error??pxText("停机位置已改变，单步已中止"));
        }
      },"batch");
    }
    work.jobs.push(request);
  }
  handleMessage(request) {
    if(request.type!=="request") return;
    const args=request.arguments;
    if(["stepIn","next"].includes(request.command) && args?.granularity==="instruction" &&
        (args.threadId==null || args.threadId===1))return this.instruction(request);
    this.enqueue(async()=>{
      let sent=false;
      const reply=(body={},message)=>{
        sent=true;
        this.out.fire({type:"response",seq:++this.seq,request_seq:request.seq,command:request.command,success:!message,body,message});
      };
      try {
        await this.request(request.command,request.arguments??{},reply);
      } catch(e) {
        if(["launch","attach","configurationDone","restart"].includes(request.command)){
          // VS Code can destroy the adapter as soon as a launch fails. Release
          // and restore the target before sending the failure and terminated.
          if(sent)this.report(e.message);
          return this.close(sent?undefined:()=>reply({},e.message));
        }
        if(!sent) reply({},e.message);
        else this.report(e.message);
      }
    },["continue","next","stepIn","stepOut"].includes(request.command)?"run":
      ["pause","disconnect","terminate","restart"].includes(request.command));
  }
  async finishTrace(){
    // Deliver the final RTT bytes while the original session and channel
    // still own them, including a STOP already in flight from the panel.
    await this.live.drainScope();
    if(!this.live.stopTrace)return;
    try{await this.live.stopTrace()}
    catch(error){this.event("output",{category:"stderr",output:"SystemView · "+error.message+"\n"})}
  }
  async restart(reply){
    const s=this.session;
    let t=this.target;
    if(!this.ready || s.connectionError)throw pxText.error("当前会话未连接");
    const old=this.board;
    await this.closePeers?.();
    const link=old.link?.ports.size>1?old.link:undefined;
    const previous=this.moduleInfo();
    const frameId=this.debugInfo.nextFrame,ref=this.debugInfo.nextRef;
    clearTimeout(this.timer);
    await this.finishTrace();
    this.ready=false;
    this.unsubscribe?.();
    this.live.stop();
    // Only an explicit DAP restart replays the selected launch. Losing
    // transport never gets here and never causes a second Flash transfer.
    await old.disconnect();
    this.frame=undefined;
    this.id=randomUUID();
    if(this.reloadTarget && t.elfPath){
      const next=await this.reloadTarget(t);
      if(t.image.fingerprint!==next.image.fingerprint){
        // Address-only breakpoints belong to the previous link layout.
        this.pointSpecs.delete("instruction");
        this.insight.clear();
        // DataPoints resolves global names again after opening the new ELF.
        this.event("module",{reason:"removed",module:previous});
      }
      t.debugIndex?.dispose?.();
      this.target=t=next;
      s.generation=t.generation;
      if(previous.id!==t.binding)this.event("module",{reason:"new",module:this.moduleInfo()});
    }else s.generation=t.generation=t.summary.generation=this.nextGeneration();
    const specs=[...this.pointSpecs.values()];
    const instructions=[...this.insight];
    this.pendingPoints.clear();
    this.layoutPending=false;
    this.pendingData=undefined;
    this.native.clear();
    this.insight.clear();
    this.threadIds.clear();
    this.savedThreads=new Map();
    const nextDataId=this.dataPoints.nextId;
    this.dataPoints=new DataPoints(this);
    this.dataPoints.nextId=nextDataId;
    s.breaks.clear();
    s.instructionBreaks.clear();
    s.functionBreaks.clear();
    Object.assign(s,{phase:"connecting",scene:{phase:"connecting"},controlRequested:false,
      previous:undefined,identity:undefined,logpoints:[],stops:[],reason:undefined,owner:"human"});
    delete t.download;
    delete t.flash;
    this.board=this.openBoard(t,link);
    this.useSymbols(t);
    this.debugInfo.nextFrame=frameId;
    this.debugInfo.nextRef=ref;
    await this.open();
    for(const group of specs){
      const result=await this.setPoints(group.specs,group.source,group.kind);
      for(const point of result.breakpoints)this.event("breakpoint",{reason:"changed",breakpoint:{source:group.source,...point}});
    }
    if(this.dataSpecs?.length){
      const result=await this.setDataPoints(this.dataSpecs,this.dataIds);
      for(const point of result.breakpoints)this.event("breakpoint",{reason:"changed",breakpoint:point});
    }
    if(t.request==="launch")for(const address of instructions){
      if(this.deferPoints)this.layoutPending=true;
      else await this.board.point(address,true,true);
      this.insight.add(address);
    }
    this.syncPoints();
    return this.request("configurationDone",{},body=>{
      reply(body);
      if(t.request==="attach")this.event("continued",thread);
    });
  }
  async open(){
    const t=this.target;
    if(t.connection?.apv2){
      this.board.onNativeCapabilities=caps=>{
        const points=caps.apv2_points===true;
        this.event("capabilities",{capabilities:{supportsDataBreakpoints:points,
          supportsInstructionBreakpoints:points,supportsFunctionBreakpoints:points}});
      };
    }
    try{
      this.initial=await this.board.open();
      const owner=this.groupOwner?.adapter;
      if(t.request==="attach" && owner?.target.request==="launch" &&
         owner.board.link===this.board.link && owner.target.secondaryCores?.some(
           peer=>peer.attach && peer.coreId===t.coreId && peer.ap===this.board.ap)){
        await this.board.joinLaunch();
        this.session.controlRequested=true;
      }
    }catch(e){
      const stage=this.board.opened?pxText("目标初始化"):pxText("连接探针");
      const detail=/INVALID_STATE|SWD FAULT|IO_FAULT/.test(e.message)?
        pxText("请检查目标供电、复位状态和所选内核是否已启动"):e.code==="ENOENT"?pxText("请检查工程路径及构建产物"):"";
      throw Error([stage,t.plan?.chip,t.access,e.message,detail].filter(Boolean).join(" · "),{cause:e});
    }
    for(const line of t.initResults??[])this.record(line.key,line.output);
    if(t.sampleVariables?.length)this.live.data.sampling=channelPlan(t);
    if(this.initial?.ramBytes && t.request!=="attach")await this.live.bind(this.initial);
    this.record("ProbeX",t.probe.address+" · "+(t.plan?.name??t.board)+" / "+t.core+" · "+t.clock+" MHz · "+(t.image.name?t.image.name:pxText("未加载 ELF")));
    if(t.download)this.record("ProbeX",medium(t)+" · "+t.download.map(d=>d.address+" "+d.bytes+" B").join(" + ")+pxText(" · 回读一致"));
  }
  async setDataPoints(specs,previous=[]){
    // Keep VS Code's handles across relinks even when a symbol disappears
    // or two symbols swap addresses. The board only sees resolved points.
    const ids=specs.map((_,i)=>previous[i]??this.dataPoints.nextId++);
    let breakpoints;
    if(this.target.request==="attach" && !this.session.controlRequested){
      this.pendingData={specs,ids};
      breakpoints=ids.map(id=>({id,verified:false,message:pxText("仅附加 · 手动暂停后启用")}));
    }else{
      const result=await this.dataPoints.replace(specs,ids);
      if(this.board.waitingHardware?.size)this.layoutPending=true;
      breakpoints=result.breakpoints.map((point,i)=>({id:ids[i],...point}));
    }
    this.dataSpecs=specs;
    this.dataIds=breakpoints.map(point=>point.id);
    return {breakpoints};
  }
  async request(cmd,a,reply) {
    const t=this.target,s=this.session;
    switch(cmd) {
      case "initialize":
        this.supportsInvalidatedEvent=a.supportsInvalidatedEvent===true;
        return reply({...supported,supportsExceptionInfoRequest:t.image.machine===40});
      case "launch":case "attach":
        if(cmd!==t.request)throw Error(pxText("VS Code 调试请求与当前配置不一致，请重新选择仅附加或下载并调试"));
        await this.open();
        reply();
        return this.event("initialized");
      case "restart":return this.restart(reply);
      case "configurationDone":
        if(this.board.client?.closed)throw this.board.client.closed;
        if(s.phase==="detached" || this.ready)throw Error(pxText("调试会话已结束或配置已完成"));
        this.ready=true;
        this.unsubscribe=this.board.client?.onDisconnect?.(error=>this.disconnected(error));
        reply();
        if(t.request==="attach") {
          if(s.controlRequested){
            // The peer can hit a comparator before configurationDone. Consume
            // that stop with the normal per-session wait, never resume blindly.
            s.phase="running";
            s.scene={phase:s.phase,generation:s.generation};
            this.onChange(this);
            this.schedule();
            return;
          }
          s.phase="attached";
          s.scene={phase:s.phase,generation:s.generation};
          this.record("ProbeX",pxText("仅附加 · 已连接探针，未访问目标核"));
          this.onChange(this);
          this.restorePeers?.();
          return;
        }
        await this.land(this.initial,"entry");
        // Never await a second DAP startup on the owning adapter queue.
        if(t.secondaryCores?.length)this.joinPeers?.(this.board);
        return;
      case "threads":return reply(await this.threads());
      case "setExceptionBreakpoints":return reply({breakpoints:[]});
      case "setBreakpoints":return reply(await this.setPoints(a.breakpoints??(a.lines||[]).map(line=>({line})),a.source??{}));
      case "setInstructionBreakpoints":return reply(await this.setPoints(a.breakpoints??[]));
      case "setFunctionBreakpoints":return reply(await this.setPoints(a.breakpoints??[],undefined,"function"));
      case "dataBreakpointInfo":return reply(this.dataPoints.info(a));
      case "setDataBreakpoints":return reply(await this.setDataPoints(a.breakpoints??[]));
      case "breakpointLocations":{
        const file=sourceKey(t,a.source);
        const lines=[...(t.lines.get(file)?.keys()??[])];
        return reply({breakpoints:lines.filter(l=>l>=a.line && l<=(a.endLine??a.line)).map(line=>({line,column:1}))});
      }
      case "loadedSources":return reply({sources:Object.keys(t.paths).map(k=>location(t,k))});
      case "modules":return reply({modules:a.startModule>0 || t.image.empty?[]:[this.moduleInfo()],totalModules:t.image.empty?0:1});
      case "disconnect":case "terminate":return this.close(reply);
      case "pause":await this.halt();return reply();
      case "readMemory":
        if(!this.ready)throw Error(pxText("当前会话未连接"));
        try{return reply(await this.readMemory(a))}
        catch(e){
          if(e.code==="flash_requires_halt")
            return reply({address:hex(Number(a.memoryReference)+(a.offset??0)),unreadableBytes:a.count});
          throw e;
        }
      case "disassemble":return reply(disassemble(t,a));
    }
    // VS Code can queue scopes behind continue, or behind the next stop.
    // Never bind an expired frame to the new PC or read a running target.
    const issuedFrame=cmd==="scopes" && Number.isSafeInteger(a.frameId) &&
      a.frameId>0 && a.frameId<this.debugInfo?.nextFrame;
    if(cmd==="scopes" && (s.phase==="detached" || (issuedFrame && s.phase!=="paused")))
      return reply({scopes:[]});
    if(!this.ready || s.phase!=="paused") throw Error(t.access+pxText(" 未暂停"));
    if(s.scene.refreshError && ["stackTrace","variables","evaluate","scopes"].includes(cmd)){
      const snapshot=await this.board.capture({stop_id:s.scene.deviceStop});
      await this.land(snapshot,s.stopReason,{edit:true});
      this.onChange(this);
    }
    if(a.threadId!=null && a.threadId!==1 && ["stepIn","next","stepOut"].includes(cmd))
      throw pxText.error("保存的任务现场只读，请选择当前执行线程");
    switch(cmd) {
      case "stackTrace":{
        if(a.threadId==null || a.threadId===1)return reply(this.debugInfo.trace(a));
        const task=this.savedThreads.get(a.threadId);
        if(!task)throw pxText.error("调用栈已更新，请重新选择栈帧");
        const frames=await this.debugInfo.savedFrames(task,task.context);
        return reply(this.debugInfo.trace(a,frames));
      }
      case "exceptionInfo":{
        const arm=a.threadId===1 && s.scene.armException;
        if(!arm)return reply({exceptionId:"none",breakMode:"never"});
        const site=arm.stacked;
        const source=site?.file && site.line?site.file+":"+site.line:site?.pc;
        return reply({exceptionId:arm.name,breakMode:s.stopReason==="exception"?"always":"never",
          description:[arm.name,source,site?.instruction,...(arm.flags??[]),arm.exc_return].filter(Boolean).join(" · "),
          details:{typeName:arm.name,message:JSON.stringify({ipsr:arm.ipsr,...arm.status,stacked:arm.stacked})}});
      }
      case "scopes":{
        const info=this.debugInfo;
        if(a.frameId!=null && !info.frameById.has(a.frameId)){
          // Saved task stacks are normally unwound lazily by stackTrace.
          for(const [tcb,frames] of info.editFrames){
            if(!frames.some(f=>f.id===a.frameId))continue;
            if(tcb!=null)await this.refreshSavedFrames(tcb);
            // A PC/SP edit may have removed this frame entirely.
            if(!info.frameById.has(a.frameId))return reply({scopes:[]});
            break;
          }
        }
        if(issuedFrame && !info.frameById.has(a.frameId))return reply({scopes:[]});
        return reply(info.scopes(a.frameId));
      }
      case "variables":{
        if(a.variablesReference===1)return reply({variables:a.filter==="indexed"?[]:this.variables(1,a.format,a.start,a.count)});
        const lazy=this.debugInfo.nodes.get(a.variablesReference)?.lazyGlobal;
        if(lazy)return reply({variables:[await this.readGlobal(lazy,a.format)]});
        if(a.variablesReference>2)return reply({variables:await this.debugInfo.children(a)});
        const variables=this.variables(a.variablesReference,a.format).slice(a.start??0,a.count?(a.start??0)+a.count:undefined);
        return reply({variables});
      }
      case "setVariable":case "setExpression":case "writeMemory":
        return reply(await edit(this,cmd,a));
      case "evaluate":{
        const set=a.context==="repl" && /^set\s+(.+?)\s*(?<![=!<>])=(?!=)\s*(.+)$/.exec(a.expression.trim());
        if(set)return reply(await edit(this,"console",{expression:set[1],value:set[2],frameId:a.frameId}));
        return reply(await this.evaluate(a.expression,a.frameId,a.format));
      }
      case "continue":return this.advance("continue","human",1,reply);
      case "stepIn":case "next":return this.advance(a.granularity==="instruction"?"instruction":cmd==="next"?"over":"into","human",1,reply);
      case "stepOut":{
        const out=this.debugInfo.out;
        if(!out)throw Error(pxText("调用栈中没有可用的返回地址"));
        await this.flushPoints();
        await this.armReturn(s.scene.pc,out.destination,out.sp);
        reply();
        return this.advance("out");
      }
      default:throw Error(pxText("当前硬件会话不支持 {0}",cmd));
    }
  }
  async close(reply) {
    const s=this.session;
    if(s.phase==="detached") return reply?.();
    if(this.board.client?.closed && this.ready)s.connectionError=this.board.client.closed.message;
    clearTimeout(this.timer);
    await this.finishTrace();
    this.ready=false;
    this.unsubscribe?.();
    this.frame=undefined;
    this.live.stop();
    const stopError=await this.live.draining;
    if(stopError)s.connectionError??=stopError.message;
    this.live.data.rtt.streaming=false;
    this.debugInfo=undefined;
    this.target.debugIndex?.dispose?.();
    try {
      await this.closePeers?.();
      await this.board.disconnect();
      if(s.connectionError) {
        this.record("ProbeX",pxText("连接中断 · {0}",s.connectionError));
      }else if(this.target.download){
        const {ranges}=this.target.plan,halted=this.board.originalState==="halted";
        const results=[];
        if(ranges.some(r=>r.type==="ram"))results.push(pxText("复位{0}",halted?pxText("后保持暂停"):pxText("运行板上程序")));
        if(ranges.some(r=>r.type==="flash"))results.push(results.length?pxText("Flash 内容已保留"):pxText("Flash 程序{0}",halted?pxText("保持暂停"):pxText("继续运行")));
        this.record("ProbeX",results.join(" · "));
      }
    } catch(e) {
      s.connectionError??=e.message;
      this.report(pxText("ProbeX 断开时未能确认恢复完成 · {0}",e.message));
    }
    s.phase="detached";
    s.scene={...s.scene,phase:s.phase};
    reply?.();
    this.event("terminated");
    this.onChange(this);
  }
  end() {return this.enqueue(()=>this.close(),true)}
  dispose() {this.end().finally(()=>this.out.dispose())}
}
module.exports={HardwareAdapter};
