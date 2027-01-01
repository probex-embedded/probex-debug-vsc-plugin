const vscode=require('vscode'),fs=require('node:fs');
const path=require('node:path'),os=require('node:os');

// Only the disposable HIL window owns this channel. Never infer ownership
// from activeDebugSession or issue an unscoped stopDebugging().
function lifecycle(ctx,log) {
 const dir=process.env.PROBEX_HIL_CONTROL,probe=process.env.PROBEX_HIL_PROBE;
 if(!dir || !probe || !path.isAbsolute(dir) || !fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory())return;
 const relative=path.relative(fs.realpathSync(os.tmpdir()),fs.realpathSync(dir));
 if(!relative || relative===".." || relative.startsWith(".."+path.sep) || path.isAbsolute(relative))return;
 const sessions=new Map();
 const state={stopping:false,owns:session=>sessions.has(session.id)};
 const publish=(file,value)=>{
   const dest=path.join(dir,file),tmp=dest+"."+process.pid+".tmp";
   fs.writeFileSync(tmp,JSON.stringify(value));
   fs.renameSync(tmp,dest);
 };
 const matches=s=>s.type==="probex" && s.configuration?.probe===probe;
 ctx.subscriptions.push(vscode.debug.onDidStartDebugSession(session=>{
   if(!matches(session))return;
   let finish;
   const ended=new Promise(resolve=>{finish=resolve});
   sessions.set(session.id,{session,ended,finish});
 }),vscode.debug.onDidTerminateDebugSession(session=>{
   const entry=sessions.get(session.id);
   if(!entry)return;
   sessions.delete(session.id);
   entry.finish();
 }));
 async function stop({session,ended},deadline) {
   let timeout;
   try {
     await Promise.race([
       Promise.all([ended,vscode.debug.stopDebugging(session)]),
       new Promise((_,reject)=>{
         timeout=setTimeout(()=>reject(Error("等待调试会话结束超时 "+session.id)),deadline-Date.now());
       })
     ]);
   } finally {clearTimeout(timeout)}
 }
 const reply=path.join(dir,"stopped.json");
 let last=fs.existsSync(reply)?JSON.parse(fs.readFileSync(reply,"utf8")).id:-1,pending;
 const timer=setInterval(async()=>{
   if(state.stopping)return;
   try {
     if(pending) {
       publish("stopped.json",pending);
       pending=undefined;
     }
     const request=path.join(dir,"stop.json");
     if(!fs.existsSync(request))return;
     const {id}=JSON.parse(fs.readFileSync(request,"utf8"));
     if(!Number.isSafeInteger(id) || id<=last)return;
     last=id;
     state.stopping=true;
     // The fixture waits 75 s. A Flash operation already in progress can
     // legitimately take up to 60 s before normal termination can proceed.
     const deadline=Date.now()+70000;
     let stopped=0;
     const errors=[];
     for(const entry of [...sessions.values()]) {
       const {session}=entry;
       if(sessions.get(session.id)!==entry || !matches(session))continue;
       try {await stop(entry,deadline);stopped++}
       catch(e){errors.push(session.id+" · "+(e.message??String(e)))}
     }
     pending=errors.length?{id,ok:false,error:errors.join("\n"),stopped}:{id,ok:true,stopped};
     publish("stopped.json",pending);
     pending=undefined;
   } catch(e) {log({controlError:e.message})}
   finally {state.stopping=false}
 },75);
 ctx.subscriptions.push({dispose:()=>clearInterval(timer)});
 publish("ready.json",{ok:true,pid:process.pid});
 return state;
}

exports.activate=function(ctx) {
 const observe=process.env.PROBEX_OBSERVE_OUT;
 const output=process.env.PROBEX_HIL_ARTIFACTS||process.env.HOME;
 const fn=(process.env.PROBEX_HIL_ARTIFACTS||observe||output)+'/test-log.jsonl';
 const log=o=>fs.appendFileSync(fn,JSON.stringify(o)+'\n');
 log({lm:typeof vscode.lm?.invokeTool});
 if(process.env.PROBEX_HIL_CONTEXT==="frames"){
   const focus=(item={})=>{
     const active=vscode.debug.activeDebugSession;
     log({focus:active?.configuration.imageFingerprint,stack:item.session?.configuration.imageFingerprint,
       frame:item.frameId,thread:item.threadId});
   };
   ctx.subscriptions.push(vscode.debug.onDidChangeActiveDebugSession(()=>focus()),
     vscode.debug.onDidChangeActiveStackItem(item=>focus(item)));
 }
 ctx.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory("probex",{
   createDebugAdapterTracker(session){
    const trace=m=>{
     if(!process.env.PROBEX_HIL_ARTIFACTS)return;
     // Record protocol order, not the text of commands or potentially large
     // variables. Shutdown and UI messages have independent evidence.
     const {type,seq,request_seq,command,event,success}=m;
     const data={time:Date.now(),elf:session.configuration.imageFingerprint,
       type,seq,request_seq,command,event,success};
     if(type==="request" && /^set.*Breakpoints$/.test(command))
       data.count=m.arguments?.breakpoints?.length??m.arguments?.lines?.length??0;
     if(type==="request" && command==="initialize")data.fields=Object.keys(m.arguments??{});
     if(["frames","persistent"].includes(process.env.PROBEX_HIL_CONTEXT) && command==="evaluate"){
       if(type==="request" && m.arguments?.expression!=null)
         Object.assign(data,{frame:m.arguments.frameId,context:m.arguments.context??"fixture",expr:m.arguments.expression});
       if(type==="response")data.result=m.body?.result;
     }
     fs.appendFileSync(path.join(output,"dap-events.jsonl"),JSON.stringify(data)+"\n");
    };
    return {
    onWillReceiveMessage(m){
     trace(m);
     if(process.env.PROBEX_HIL_POINTS && ["setBreakpoints","setDataBreakpoints","dataBreakpointInfo","setInstructionBreakpoints"].includes(m.command))
       log({request:m.command,args:m.arguments});
     if(session.configuration.request!=="attach" || m.type!=="request")return;
     const args=m.arguments??{};
     log({elf:session.configuration.imageFingerprint,attachCommand:m.command,
       points:args.breakpoints?.length??args.lines?.length??0});
    },
    onDidSendMessage(m){
     trace(m);
     if(process.env.PROBEX_HIL_FUNCTIONS==="1" && m.command==="setFunctionBreakpoints" ||
        process.env.PROBEX_HIL_POINTS && ["setDataBreakpoints","dataBreakpointInfo","setInstructionBreakpoints"].includes(m.command))
       log({response:m.command,body:m.body});
     const elf=session.configuration.imageFingerprint;
     if(m.event==="output") {
       const line=m.body.output.trim();
       const restored=/^ProbeX · (?:已恢复 RAM 下载区域，复位(?:运行板上程序|后保持暂停)(?: · Flash 内容已保留)?|Flash 程序(?:保持暂停|继续运行))$/.test(line);
       log({elf,output:line,...(restored?{restored:line}:{})});
     }
     if(m.type==="response" && m.command==="setBreakpoints") log({elf,breakpoints:m.body?.breakpoints});
     if(m.event==="stopped") log({elf,reason:m.body.reason,hits:m.body.hitBreakpointIds});
     if(m.type==="response" && !m.success) log({elf,failed:m.command,message:m.message});
   }}}
 }));
 ctx.subscriptions.push(vscode.debug.onDidTerminateDebugSession(session=>log({ended:session.configuration.imageFingerprint})));
 let prev,busy,browse,lastStatus,prevMeasurements,measured=false;
 const timer=setInterval(async()=>{
   if(observe && fs.existsSync(observe+'/complete')) return clearInterval(timer);
   if(control?.stopping)return;
   const tool=vscode.lm.tools.find(t=>t.name==='probex_debugSnapshot');
   const session=vscode.debug.activeDebugSession;
   if(!tool || !session?.configuration.hardware || busy || control && !control.owns(session))return;
   busy=true;
   try{
     const result=await vscode.lm.invokeTool(tool.name,{input:{},toolInvocationToken:undefined},new vscode.CancellationTokenSource().token);
     if(control?.stopping || vscode.debug.activeDebugSession?.id!==session.id)return;
     const data=JSON.parse(result.content[0].value);
     const elf=data.elf_fingerprint;
     if(data.status!==lastStatus) {lastStatus=data.status;if(lastStatus) log({status:lastStatus})}
     // Observation cases read only the published tool snapshot, for either
     // request type. Do not inject any additional DAP or target queries.
     if(observe) {
         if(!measured && control?.owns(session) && process.env.PROBEX_HIL_CHAT_LIVE==="1" &&
            data.status==="running" && data.probe_id===process.env.PROBEX_HIL_PROBE && data.elf==="motor.elf"){
           measured=true;
           const source=new vscode.CancellationTokenSource();
           const invoke=async input=>{
             if(vscode.debug.activeDebugSession?.id!==session.id)throw Error("Session changed");
             const response=await vscode.lm.invokeTool("probex_live",{input,toolInvocationToken:undefined},source.token);
             return JSON.parse(response.content[0].value);
           };
           try{
             const search=await invoke({action:"search",query:"motor"});
             const names=["motor_rpm","motor_ia_ma","motor_ib_ma","motor_ic_ma"];
             if(!names.every(n=>search.variables?.some(v=>v.name===n)))throw Error(search.error||"Missing motor symbols");
             const request={session:search.session,names};
             const stale=await invoke({...request,session:"stale",action:"read"});
             const read=await invoke({...request,action:"read"});
             const capture=await invoke({...request,action:"capture",rate:5000,count:256});
             fs.writeFileSync(observe+"/native.json",JSON.stringify({search,stale,read,capture},null,2));
           }catch(e){fs.writeFileSync(observe+"/native.json",JSON.stringify({error:e.message}))}
           finally{source.dispose()}
         }
         const current=JSON.stringify(data,null,2);
         if(current!==prev) {
           fs.writeFileSync(observe+'/current.tmp',current);
           fs.renameSync(observe+'/current.tmp',observe+'/current.json');
           prev=current;
         }
         return;
     }
     if(session.configuration.request==="attach"){
       if(data.status==="attached") log({elf,tool:tool.name,time:Date.now(),attached:data});
       return;
     }
     if(process.env.PROBEX_HIL_RTOS_CASE && data.instruments?.rtos && data.status==="paused"){
       const rtos=data.instruments.rtos;
       if(!rtos.reading && (rtos.error || rtos.stop===data.stop_id)){
         const file=output+"/tasks-"+data.stop_id+".json";
         if(!fs.existsSync(file))fs.writeFileSync(file,JSON.stringify({pc:data.pc,elf,rtos},null,2));
       }
     }
     if(data.instruments) {
       const {memory,capture,cited,rtt,protocol,stream,busy:collecting}=data.instruments;
       const received=rtt.entries.filter(e=>e.dir==="rx").map(e=>e.text).join("");
       const echo=received.includes("ProbeX 回显 04");
       const key=JSON.stringify([elf,memory?.time,capture?.id,cited?.id,echo,data.status,stream,collecting]);
       if(prevMeasurements!==key) {
         prevMeasurements=key;
         // Preserve the actual response before the rolling RTT history rotates.
         const echoFile=output+"/echo-"+elf+".json";
         if(echo && rtt.tx && !fs.existsSync(echoFile))
           fs.writeFileSync(echoFile,JSON.stringify({elf,tool:tool.name,rtt},null,2));
         log({elf,tool:tool.name,live:data.status,regCount:Object.keys(data.registers??data.last_stop?.registers??{}).length,
           historical:data.last_stop?.pc,current:data.pc,ramAddress:memory?.address,ramHead:memory?.bytes.slice(0,12),
           rttAddress:rtt.address,ready:rtt.ready,channels:capture?.channels,addresses:capture?.addresses,
           echo,tx:rtt.tx,rx:rtt.rx,stream,collecting,window:capture?.id,cited:cited?.id,hz:capture?.hz,ramPhase:memory?.phase,
           late:capture?.late,count:capture?.count,stats:capture?.stats,commands:protocol.captures});
         if(capture && !collecting && !stream && data.status==="running") {
           fs.writeFileSync(output+"/window-"+capture.hz+".json",JSON.stringify(data.instruments));
           fs.writeFileSync(output+"/snapshot-"+elf+".json",JSON.stringify(data,null,2));
         }
       }
     }
     const editor=vscode.window.visibleTextEditors.find(e=>e.document.fileName.endsWith("/main.c"));
     if(data.pc && data.browsing && data.browsing.address!==data.pc && editor) {
       const event={browsing:data.browsing.address,pc:data.pc,sourceLine:editor.selection.active.line+1};
       if(JSON.stringify(event)!==browse) {log(event);browse=JSON.stringify(event)}
     }
     if(process.env.PROBEX_HIL_CONTEXT==="frames" && data.status==="paused" && data.selected_frame>0){
       const file=output+"/selected-"+data.stop_id+"-"+data.selected_frame+".json";
       if(!fs.existsSync(file))fs.writeFileSync(file,JSON.stringify(data,null,2));
     }
     if(!data.identity||prev===data.identity)return;
     const {stackFrames}=await session.customRequest('stackTrace',{threadId:1});
     const [frame]=stackFrames;
     if(control?.stopping)return;
     if(process.env.PROBEX_HIL_STEP==="native" && data.stop_id===1){
       const modules=await session.customRequest("modules",{startModule:0,moduleCount:1});
       const tail=await session.customRequest("modules",{startModule:1,moduleCount:1});
       const sources=await session.customRequest("loadedSources",{});
       fs.writeFileSync(output+"/symbols.json",JSON.stringify({modules,tail,sources},null,2));
     }
     const ram=data.instruments.ram;
     const bytes=await session.customRequest("readMemory",{memoryReference:"0x"+ram.toString(16),count:8});
     if(control?.stopping)return;
     const arm=data.register_abi==="AAPCS32";
     const reg=await session.customRequest("evaluate",{expression:arm?"$a1":"$a5",frameId:frame.id});
     if(control?.stopping)return;
     const asm=await session.customRequest("disassemble",{memoryReference:data.pc,instructionCount:1});
     if(control?.stopping)return;
     const names=data.instruments.variables.filter(v=>Object.hasOwn(data.variables,v.name)).slice(0,2).map(v=>v.name);
     const watch=await Promise.all(names.map(expression=>session.customRequest("evaluate",{expression,frameId:frame.id})));
     const observed={};
     for(const expression of (process.env.PROBEX_HIL_WATCH||"").split(",").filter(Boolean)){
       const value=await session.customRequest("evaluate",{expression,frameId:frame.id});
       observed[expression]=Number(value.result);
     }
     if(process.env.PROBEX_HIL_CONTEXT==="frames") {
       const frames=[];
       for(const f of stackFrames) {
         const {scopes}=await session.customRequest("scopes",{frameId:f.id});
         const local=scopes.find(s=>s.presentationHint==="locals");
         const vars=async variablesReference=>(await session.customRequest("variables",{variablesReference})).variables;
         const locals=local?await vars(local.variablesReference):[];
         const values={};
         if(data.stack[frames.length].function==="recurse"){
           for(const v of locals)if(v.variablesReference)v.children=await vars(v.variablesReference);
           for(const expression of ["level","sum","level + sum","reading.index","reading.delta","samples[2]","ptr->index","level + depth","level + samples[2] + ptr->index"]){
             try {values[expression]=(await session.customRequest("evaluate",{expression,frameId:f.id})).result}
             catch(e){values[expression]={error:e.message}}
           }
         }
         if(!frames.length){
           for(const expression of arm?["r0","$a1","$r0"]:["x15","$a5","$x15"])
             values[expression]=(await session.customRequest("evaluate",{expression,frameId:f.id})).result;
         }
         frames.push({f,fn:data.stack[frames.length].function,locals,values});
       }
       fs.writeFileSync(output+"/frames-"+data.stop_id+".json",JSON.stringify(frames,null,2));
     }
     fs.writeFileSync(output+"/stop-"+elf+"-"+data.stop_id+".json",JSON.stringify(data,null,2));
     log({tool:tool.name,mode:data.mode,probe:data.probe_id,
       ranges:data.load_ranges,rttAddress:data.instruments.rtt.address,channels:data.sample_variables,
       chip:data.chip,board:data.board,entry:data.entry,stopAt:data.stop_at,source:frame.source?.path,
       tap:data.jtag_idcode,elf:data.elf_fingerprint,stop:data.stop_id,pc:data.pc,instruction:data.instruction,
       statement:data.build_statement,vars:data.variables,...(arm?{a1:data.registers.r0}:{a5:data.registers.x15}),deviceStop:data.device_stop_id,
       download:data.download,previous:data.previous?.pc,frame:frame.instructionPointerReference,line:frame.line,
       ram,readMemory:bytes.data,register:reg.result,asm:asm.instructions[0].instruction,names,watch:watch.map(v=>v.result),
       ...(Object.keys(observed).length && {observed})});
     prev=data.identity;
   }catch(e){log({message:e.message})}finally{busy=false}
 },150);
 ctx.subscriptions.push({dispose:()=>clearInterval(timer)});
 const control=lifecycle(ctx,log);
};
