"use strict";
const {text:pxText}=require("./prototype/i18n.js");
const {memoryLocation}=require("./native/memory-map.cjs");
const {instrumentView}=require("./native/rtt.cjs");

const vscode = require("vscode");
const path = require("node:path");
const fs = require("node:fs/promises");
const os = require("node:os");
const { ProbeAdapter } = require("./native/adapter.cjs");
const { HardwareAdapter } = require("./native/hardware-adapter.cjs");
const { createBoard, capabilities } = require("./native/drivers.cjs");
const { canShareHart } = require("./native/hart-link.cjs");
const { canShareSwd } = require("./native/swd-link.cjs");
const { findTarget } = require("./native/catalog.cjs");
const { Views } = require("./native/views.cjs");
const uiLanguage=require("./native/language.cjs");
const { createModelController } = require("./native/model.cjs");
const { catalog, sidebarState, sourcePreview, hasObject } = require("./native/sidebar.cjs");
const { CodeLink } = require("./native/link.cjs");
const {activeFrame,selectFrame}=require("./native/frames.cjs");
const { attachChoice, fingerprint, selection, buildTarget, prepareHardwareTarget, projectFor, bundledProject, bindWorkspace } = require("./native/targets.cjs");
const {watchElf}=require("./native/elf-watch.cjs");
const { createSetup, workspaceImages, loadImage } = require("./native/setup.cjs");
const { hex, pwmEntry } = require("./prototype/session.js");
const { registerChat, chatContext, snapshot } = require("./native/chat.cjs");

exports.activate = function activate(context) {
  const {window:win,commands,debug,workspace,Uri}=vscode;
  const languageStatus=uiLanguage.activate(vscode,context);
  require("./native/theme.cjs").activate(vscode,context);
  const setup=createSetup(context);
  const development=context.extensionMode===vscode.ExtensionMode.Development;
  const views=new Views(context,receive);
  const link=new CodeLink(context,views);
  const status=win.createStatusBarItem(vscode.StatusBarAlignment.Left,45);
  status.command="probex.preview";

  let current,debugSession,generation=0,plan,lastStop,lastGeneration,opening,creating=false,reconnecting=false,lastAttach;
  const workflow=require("./native/workflow.cjs");
  const reconnectKey="probex.lastAttach";
  lastAttach=context.workspaceState.get(reconnectKey);
  commands.executeCommand("setContext","probex.canReattach",!!lastAttach);
  function rememberAttach(){
    const folder=debugSession?.workspaceFolder;
    const saved=lastAttach && {...lastAttach,folder:folder?.name,choice:{...lastAttach.choice}};
    if(saved){
      delete saved.choice.imageFingerprint;
      if(saved.peers)saved.peers=saved.peers.map(p=>({...p,elf:workflow.portable(p.elf,folder)}));
      for(const key of ["elfPath","svdFile","cmsisPack"])if(saved.choice[key])
        saved.choice[key]=workflow.portable(saved.choice[key],folder);
    }
    return context.workspaceState.update(reconnectKey,saved);
  }
  const sessions=new Map();
  const liveSessions=()=>[...sessions.values()].filter(e=>e.adapter.session.phase!=="detached");
  // VS Code can terminate a DAP session before the final FLM restore returns.
  // Keep teardown reachable even after the session leaves the visible list.
  const closingSessions=new Set();
  exports.deactivate=()=>Promise.all([...closingSessions,...[...sessions.values()].map(e=>e.adapter.end())]);
  const capture=()=>workspace.isTrusted && require("./native/chat-capture.cjs").bindCapture(()=>current);
  let liveOutput;
  function logMeasurement(input,value){
    if(!liveOutput){
      liveOutput=win.createOutputChannel("ProbeX Live");
      context.subscriptions.push(liveOutput);
    }
    const {session,id,rate,count,attempts,accepted,rejected,gaps,passed,closed,error}=value;
    liveOutput.appendLine(JSON.stringify({time:Date.now(),action:input?.action,session,id,rate,count,
      attempts,accepted,rejected,gaps,passed,closed,error}));
    if(value.checkedObservations)liveOutput.appendLine(value.checkedObservations);
    if(value.details)liveOutput.appendLine(value.details);
    if(value.report)liveOutput.appendLine(value.closed?
      "── ProbeX Live ──\n"+value.report+"\n─────────────────":value.report);
  }
  const chatAvailable=registerChat(vscode,context,()=>chatContext(current,link.focus),capture,logMeasurement);
  const language=createModelController({vscode,capture,
    send:m=>views.send("ai",m),read:items=>{
    const scene=chatContext(current,link.focus);
    const id=items?.find(i=>i.windowId!=null)?.windowId;
    if(scene.instruments && Number.isInteger(id))scene.instruments.cited=current.live?.frameFor(id);
    if(running())scene.sourcePreview=sourcePreview(current.target,link.focus);
    return scene;
  }});
  context.subscriptions.push(language,require("./native/acp.cjs").configure(vscode,language));
  const command=(name,fn)=>context.subscriptions.push(commands.registerCommand("probex."+name,
    async (...args)=>{
      if(!workspace.isTrusted && !["offline","insight","savedRegisters"].includes(name))return;
      try{return await fn(...args)}catch(e){if(!(e instanceof vscode.CancellationError))win.showErrorMessage(e.message)}
    }));
  const running=()=>current && current.session.phase!=="detached";
  const root=elfPath=>{
    const uri=elfPath?Uri.file(elfPath):win.activeTextEditor?.document.uri;
    return (uri && workspace.getWorkspaceFolder(uri)) ?? workspace.workspaceFolders?.[0];
  };

  let selectedProject,shownProject,history,previewRevision=0;
  const stopPackets=new WeakMap();
  function clearHistory(){
    if(history?.cpu){
      commands.executeCommand("setContext","probex.lastCpu",false);
      views.send("registers",{type:"end"});
    }
    history=null;
  }
  const projects=require("./native/projects.cjs").createProjects(vscode,context,refreshProject);
  function sdkLaunch(folder){
    const match=folder && projects.active(folder);
    return match?.provider.ownsLaunch?.(folder)?match.provider:undefined;
  }
  function refreshProject(){
    const folder=root();
    selectedProject=projects.active(folder)?.project;
    commands.executeCommand("setContext","probex.projectLaunch",!!sdkLaunch(folder));
    if(running() || creating)return updateStatus();
    const previous=shownProject;
    shownProject=selectedProject;
    if(previous && !link.target?.offline && (!selectedProject ||
        ["source","board","coreId","memory","buildType","root","toolchain","variant"].some(k=>previous[k]!==selectedProject[k]))){
      const version=++previewRevision;
      clearHistory();
      if(link.target?.hardware){
        link.clear();
        commands.executeCommand("setContext","probex.hasImage",false);
      }
      views.send("tools",{type:"end"});
      if(selectedProject && previous.source!==selectedProject.source){
        require("./native/projects.cjs").entrySource(vscode,selectedProject).then(file=>{
          if(!file || version!==previewRevision || running() || creating || link.target?.offline)return;
          return win.showTextDocument(Uri.file(file),{preview:true,preserveFocus:true,viewColumn:vscode.ViewColumn.One});
        }).catch(e=>console.warn("ProbeX source preview:",e.message));
      }
    }
    const target=link.target;
    const chip=target?.plan?.chip??(selectedProject && findTarget(selectedProject.board)?.chip);
    commands.executeCommand("setContext","probex.hasPeripheralTarget",!!chip);
    peripherals.preview(chip,target?.plan,target?.svdFile);
    updateStatus();
    navigatorState();
  }
  function projectLabel(){
    const p=selectedProject;
    return p && [p.label||path.basename(p.source),p.board,p.memory,p.buildType].filter(Boolean).join(" · ");
  }
  function updateStatus() {
    const t=link.target;
    if(!workspace.isTrusted && !t?.offline){languageStatus.hide();return status.hide()}
    status.name=pxText("ProbeX 调试配置");
    if(t)languageStatus.show();else languageStatus.hide();
    const lost=t && !running() && current?.target===t && current.session.connectionError;
    status.backgroundColor=lost?new vscode.ThemeColor("statusBarItem.warningBackground"):undefined;
    status.command=lost && lastAttach?"probex.reattach":"probex.preview";
    if(selectedProject && !running() && !lost && !t?.offline){
      status.text="$(circuit-board) ProbeX · "+selectedProject.board;
      status.tooltip=projectLabel()+"\n"+pxText("选择探针、设备和 ELF");
      return status.show();
    }
    if(t?.offline){
      status.text="$(file-binary) "+[t.image.name,t.chip,t.plan&&t.core,t.access,pxText("离线")].filter(Boolean).join(" · ");
      status.tooltip=[t.image.isa,workspace.isTrusted?pxText("配置探针、设备与 ELF"):pxText("离线查看其他 ELF")].join("\n");
      status.command=workspace.isTrusted?{command:"probex.preview",title:pxText("调试配置"),arguments:[t.imageUri,t.plan?.board,t.plan?.coreId]}:"probex.offline";
      status.show();
      return;
    }
    if(t?.hardware && running()){
      const phase=current.session.phase;
      const mode=phase==="paused"?pxText("已暂停"):phase==="running"?pxText("运行中"):pxText("仅附加");
      const probe=/^ProbeX\b/i.test(t.probe.name)?t.probe.name:"ProbeX · "+t.probe.name;
      const target=[t.plan?.chip||t.core,t.access].filter(Boolean).join(" ");
      status.text="$(debug-alt) "+[probe,target,t.link+" "+t.clock+" MHz",mode].join(" · ");
    }else if(t){
      const mode=lost?pxText("连接中断"):!running()?pxText("已分离"):t.local?pxText("镜像预览"):
        (t.request==="attach"?pxText("附加"):pxText("启动"))+pxText(" · 模拟");
      status.text="$(circuit-board) "+t.probe.name+" · "+t.core+" · "+t.access+"   "+mode;
    }else status.text=pxText("$(settings-gear) ProbeX · 选择探针");
    status.tooltip=t?[t.probe.name+"  "+t.probe.address,t.board+"  "+t.link+"  "+t.clock+" MHz",
      t.image.name?t.image.name:pxText("未加载 ELF"),t.image.isa,lost && lastAttach?pxText("重新附加，不自动采集"):pxText("更换探针、设备或 ELF")].join("\n"):pxText("选择探针、设备和 ELF");
    const config=debugSession?.configuration;
    if(running() && selectedProject && config?.projectProvider &&
        config.projectSelection!==require("./native/projects.cjs").selectionKey(config.projectProvider,selectedProject))
      status.tooltip+="\n"+pxText("下次启动：{0}",projectLabel());
    status.show();
  }

  let lastBrowse;
  function browsing(){
    if(!running())return;
    const row=current.target.byAddress.get(link.focus);
    if(!row)return;
    const {file,line,mnemonic,operands,address}=row;
    return {file,line,mnemonic,operands,address:hex(address)};
  }
  function navigatorState(full=false) {
    if(views.aiReady && running() && link.focus!==lastBrowse){
      lastBrowse=link.focus;
      views.send("ai",{type:"browsing",position:browsing()});
    }
    if(!views.targetReady)return;
    if(!running())return views.send("target",{type:"end",lastAttach:lastAttach?.summary,project:projectLabel()});
    if(full)views.send("target",catalog(current.target,workspace));
    views.send("target",sidebarState(current,link.focus));
  }

  const {registerState}=require("./native/register-state.cjs");

  const memoryEditors=new Set();
  function toolsState() {
    for(const update of memoryEditors)update();
    navigatorState();
    if(!running()){
      views.broadcast({type:"end"},history?.cpu);
      if(history)views.send("tools",history);
      return;
    }
    const s=current.session;
    const packet=snapshot(current,false),cpu=registerState(current);
    if(current.target.hardware && s.phase==="paused" && !s.scene.refreshError)
      stopPackets.set(current,{generation:s.generation,packet,cpu});
    return views.broadcast({type:"state",chatAvailable,browsing:browsing(),target:current.target.summary,scene:s.scene,identity:s.identity,instruments:instrumentView(current.live?.data,current),
      reason:s.reason,owner:s.owner,canPropose:current.canApprove,plan,snapshot:packet,log:s.log.slice(0,12)},cpu);
  }

  async function present(target) {
    await commands.executeCommand("setContext","probex.hasImage",!target.image.empty);
    const valid=()=>link.target===target && (target.offline || running() && current.target===target);
    if(!valid()) return;
    const addr=target.offline?link.focus:current.session.scene.pc;
    if(!target.offline){
      let tab=target.local?null:target.image.empty?"memory":"scope";
      if(target.hardware && target.request==="launch" && !target.image.empty){
        const hasWatch=current.live?.data.watch?.variables?.length;
        const hasValues=Object.keys(current.session.scene.variables??{}).length;
        tab=hasWatch?"watch":hasValues?"variables":"protocol";
      }
      await views.showSession(tab);
    }
    if(!valid() || target.image.empty)return;
    await link.reveal(addr,false,false);
    if(!valid()) return;
    views.showAsm();
    updateStatus();
  }

  function changed(adapter,kind) {
    if(adapter.groupOwner && adapter.ready)adapter.joined=true;
    if(adapter.session.phase==="detached" && adapter.session.connectionError && adapter.board?.link){
      const owner=adapter.groupOwner??[...sessions.values()].find(e=>e.adapter===adapter);
      if(owner)owner.lostPeers??=workflow.peerChoices([...sessions.values()],owner);
    }
    if(current!==adapter) return;
    const s=adapter.session,t=adapter.target;
    if(s.phase==="detached"){
      const other=liveSessions().find(e=>e.adapter.ready);
      if(other)return focusSession(other);
    }
    if(kind==="memory"){
      if(adapter.ready)views.send("tools",{type:"memoryPage",generation:s.generation,identity:s.identity,
        memory:adapter.live.data.memory,memoryInterval:adapter.live.data.memoryInterval});
      return;
    }
    if(kind==="watch"){
      if(adapter.ready)views.broadcast({type:"watch",watch:adapter.live.data.watch,protocol:adapter.board.protocol,generation:s.generation,identity:s.identity});
      return;
    }
    if(kind==="instruments") {
      peripherals.publish();
      if(adapter.ready){
        views.broadcast({type:kind,instruments:instrumentView(adapter.live.data,adapter),identity:s.identity,snapshot:snapshot(adapter,false)});
      }
      return;
    }
    const first=lastStop===undefined || lastGeneration!==s.generation;
    lastGeneration=s.generation;
    const attached=s.phase==="attached", paused=s.phase==="paused", moved=paused && lastStop!==s.stop;
    if (paused) {
      if(plan==="working") plan=s.index===pwmEntry && s.stopReason!=="pause"?"done":"taken";
      else if(moved) plan="ready";
      if(moved) {
        lastStop=s.stop;
        // A fresh launch resets the example. Attach resumes the same bound image.
        const key="probex.position."+t.binding;
        if(!t.hardware) context.workspaceState.update(key,{stop:s.stop,pc:s.scene.pc});
      }
    }
    if(first || s.phase==="detached"){
      commands.executeCommand("setContext","probex.hasSession",paused||attached||s.phase==="running");
      if(s.phase!=="detached")commands.executeCommand("setContext","probex.hasCpu",!t.local);
      commands.executeCommand("setContext","probex.live",!!t.hardware && s.phase!=="detached");
    }
    if(first && (paused || attached || s.phase==="running")){
      const entry=sessions.get(debugSession?.id);
      const returning=entry?.presented;
      if(entry)entry.presented=true;
      clearHistory();
      ++previewRevision;
      if(!returning && entry)projects.remember(entry.session.configuration,t,entry.session.workspaceFolder).catch(reportBuild);
      const choice=attachChoice(t,s,debugSession?.configuration.remember);
      lastAttach=choice && {choice,summary:{generation:t.generation,probe:choice.probe,board:t.plan?.name??t.plan?.chip??t.board,
        core:t.access,file:t.image.name}};
      commands.executeCommand("setContext","probex.canReattach",false);
      if(t.hardware && debugSession?.configuration.remember!==false)rememberAttach();
      if(!paused)lastStop=s.stop;
      language.reset();
      link.attach(t,s);
      navigatorState(true);
      if(!returning)present(t).catch(e=>win.showErrorMessage(e.message));
    }
    if(s.phase==="detached"){
      if(t.plan?.chip){
        commands.executeCommand("setContext","probex.hasPeripheralTarget",true);
        peripherals.preview(t.plan.chip,t.plan,t.svdFile);
      }
      const last=stopPackets.get(adapter);
      if(last && last.generation===s.generation){
        stopPackets.delete(adapter);
        try{
          const packet=JSON.parse(last.packet);
          packet.instruments=adapter.live?.data;
          history=require("./native/archive.cjs").savedScene(packet);
          if(history){
            history.transient=true;
            if(last.cpu.reading){
              history.cpu=last.cpu;
              history.cpu.target.archived=true;
              history.scene.generation=last.generation;
              commands.executeCommand("setContext","probex.lastCpu",true);
            }
          }
        }catch(e){console.warn("ProbeX last stop:",e.message)}
      }
      commands.executeCommand("setContext","probex.hasCpu",false);
      if(t.hardware && s.connectionError){
        // The USB loss can surface on a child first. Reconnect the original
        // controller and only the peers which actually joined this session.
        const owner=adapter.groupOwner??sessions.get(debugSession?.id);
        const primary=owner?.adapter.target??t;
        const choice=attachChoice(primary,s,owner?.session.configuration.remember);
        lastAttach=choice && {choice,peers:owner?.lostPeers,summary:{generation:primary.generation,probe:choice.probe,
          board:primary.plan?.name??primary.plan?.chip??primary.board,core:primary.access,file:primary.image.name}};
      }else if(s.controlRequested || s.stop)lastAttach=undefined;
      commands.executeCommand("setContext","probex.canReattach",!!lastAttach);
      if(s.connectionError){
        const passive=t.request==="attach" && !s.controlRequested && !s.stop;
        const message=passive?pxText("ProbeX 连接中断，采集已停止。"):pxText("ProbeX 连接中断，无法确认处理器、断点和程序的当前状态。");
        if(lastAttach)lastAttach.summary.lost=true;
        if(!lastAttach || !passive)win.showWarningMessage(message);
      }
      if(t.hardware && (adapter.groupOwner?.session??debugSession)?.configuration.remember!==false)rememberAttach();
      language.reset();
    }
    hovers.sync();
    if(link.target===t) link.state(moved?true:null,moved?s.scene.pc:null);
    toolsState();
    peripherals.publish();
    if(s.phase==="detached")refreshProject();else updateStatus();
  }

  const activeHardware=()=>running() && current.ready && current.target.hardware;
  const hovers=require("./native/source-expression.cjs").sourceHovers(vscode,
    ()=>activeHardware() && debug.activeDebugSession?.id===debugSession?.id?current:undefined,
    document=>link.keyOf(document));
  context.subscriptions.push(hovers);
  const selectedSymbol=()=>{
    const editor=win.activeTextEditor;
    if(!editor || !link.keyOf(editor.document))return;
    const range=editor.selection.isEmpty?
      editor.document.getWordRangeAtPosition(editor.selection.active,/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d+\])*/):editor.selection;
    if(range)return editor.document.getText(range).trim();
  };
  // SDK projects can share an ELF output path or move between build trees.
  // Never restore the old setup page's implicitly chosen samples.
  const {selectNames}=require("./native/channel-picker.cjs");
  const {MAX_CHANNELS,MAX_WATCHES}=require("./native/signals.cjs");
  const storedBoard=t=>t.plan?.dfp?[t.plan.dfp,t.plan.chip]:t.board;
  const channelKey=(t,watch=false)=>(watch?"probex.watch.":"probex.scope.")+JSON.stringify(t.projectKey?[t.projectKey,storedBoard(t),t.coreId]:[t.probe.address,storedBoard(t),t.coreId,t.elfPath]);
  async function chooseSignals(symbol,tab="scope") {
    if(!activeHardware())return;
    const adapter=current,t=adapter.target;
    const {sampleCandidates}=t.image.bindingInfo;
    if(tab!=="watch" && !symbol && !sampleCandidates.length)return win.showInformationMessage(pxText("ELF 中未找到适合采样的 RAM 标量。"));
    const watch=tab==="watch",limit=watch?MAX_WATCHES:MAX_CHANNELS;
    const names=(watch?adapter.live.data.watch.variables:t.sampleVariables).map(v=>v.name);
    const selected=symbol && (t.image.bindingInfo.resolve?.(symbol)??sampleCandidates.find(v=>v.name===symbol));
    let next;
    if(selected){
      next=[...names];
      if(!names.includes(symbol)){
        if(names.length<limit)next.push(symbol);
        else{
          const replace=await win.showQuickPick(names,{title:pxText("将 {0} 添加到{1}",symbol,watch?pxText("实时变量"):pxText("示波器")),placeHolder:pxText("选择要替换的变量")});
          if(!replace)return;
          next[names.indexOf(replace)]=symbol;
        }
      }
    }else{
      next=await selectNames(win,t,names,watch?pxText("实时变量"):pxText("示波器通道"),limit,watch);
      if(!next)return;
    }
    if(current!==adapter || adapter.target!==t || !activeHardware())return;
    const changed=await (watch?adapter.setWatches(next):adapter.setSignals(next));
    if(current!==adapter || !activeHardware())return;
    if(changed && debugSession.configuration.remember!==false){
      await context.workspaceState.update(channelKey(t,watch),
        next.length?{fingerprint:t.image.fingerprint,names:next}:undefined);
    }
    if(current===adapter && activeHardware())await views.showTools(tab);
  }
  function viewMemory(name,at) {
    if(activeHardware())return views.showMemory(memoryLocation(current.target,name,at));
  }

  async function resolveLocation(a,expression){
    const name=expression.trim(),location=memoryLocation(a.target,name);
    if(a.session.phase==="paused" && /^\w+$/.test(name)){
      const local=a.debugInfo.frame(a.session.scene.selectedFrameId).items.find(v=>v.name===name);
      if(local){
        if(local.address==null)throw pxText.error("当前值不可用");
        return {name,address:local.address,size:local.byteSize,generation:a.target.generation};
      }
    }
    if(location.address!=null)return location;
    let address=/^(?:0x[\da-f]+|\d+)$/i.test(name)?Number(name):undefined;
    if(address==null && a.session.phase==="paused"){
      const value=await a.evaluate(name,undefined,{hex:true});
      address=Number(value.result);
    }
    if(!Number.isSafeInteger(address) || address<0 || address>0xffffffff)
      throw pxText.error("请输入有效的十六进制地址或当前 ELF 符号");
    return memoryLocation(a.target,name,address);
  }
  command("openMemory",async()=>{
    if(!activeHardware())return;
    const a=current,t=a.target,view={memory:null,identity:a.session.identity};
    const expression=await win.showInputBox({prompt:pxText("内存地址或符号"),value:selectedSymbol()??""});
    if(!expression || current!==a || a.target!==t || !a.ready)return;
    const initial=await a.enqueue(()=>resolveLocation(a,expression));
    if(current!==a || a.target!==t || !a.ready)return;
    const panel=views.memoryEditor(pxText("内存")+" · "+expression,async(_,msg)=>{
      if(msg.type==="ready"){
        memoryEditors.add(update);
        update();
        return post({type:"selectSymbol",...initial});
      }
      if(!valid())return;
      if(msg.type==="copy" || msg.type==="evidence")return receive("tools",msg);
      if(msg.generation!==t.generation)return;
      if(msg.type==="watchAddress")return receive("tools",msg);
      if(msg.type==="memorySymbols")return post({...msg,entries:[...t.image.addressSymbols]});
      if(msg.type==="exportMemory" && view.memory?.time===msg.time)
        return require("./native/exports.cjs").exportMemory(vscode,t,view.memory);
      if(msg.type==="memoryExpression" || msg.type==="readRam" || msg.type==="stopRam")return a.enqueue(async()=>{
        if(!valid())return;
        if(msg.type==="memoryExpression"){
          const location=await resolveLocation(a,msg.expression);
          if(valid())return post({type:"selectSymbol",...location});
        }else{
          try{
            await a.live.readPage(msg,view,refresh);
            if(view.memoryInterval && a.session.phase==="attached")a.observeWindow();
          }finally{refresh()}
        }
      });
    });
    const valid=()=>memoryEditors.has(update) && a===current && a.ready && a.target===t && workspace.isTrusted;
    function refresh(error){
      if(valid())post({type:"memoryPage",memory:view.memory,memoryInterval:view.memoryInterval,
        generation:t.generation,identity:a.session.identity,error:error?.message});
    }
    const post=data=>panel.webview.postMessage(data);
    function update(){
      if(!valid()){panel.dispose();return}
      const s=a.session;
      if(view.memory && (view.memory.phase!==s.phase || view.memory.stop!==s.stop || view.identity!==s.identity))
        view.memory.valid=false;
      view.identity=s.identity;
      post({type:"state",memoryEditor:true,target:t.summary,scene:s.scene,identity:s.identity,
        instruments:{ram:t.ram,memory:view.memory,memoryInterval:view.memoryInterval},reason:s.reason,owner:s.owner,snapshot:snapshot(a,false),log:[]});
    }
    panel.onDidDispose(()=>{memoryEditors.delete(update);a.live.stopPage(view)});
  });

  const svdKey=t=>"probex.svd."+JSON.stringify([storedBoard(t),t.coreId]);
  const peripherals=require("./native/peripheral-view.cjs").createPeripheralView({
    rememberFile:(a,file)=>context.workspaceState.update(svdKey(a.target),
      debugSession?.configuration.remember===false?undefined:file),
    views,getAdapter:()=>current,changed,openFile:async()=>{
      const [uri]=await win.showOpenDialog({canSelectMany:false,title:pxText("打开外设描述文件"),filters:{"CMSIS-SVD":["svd","xml"]}});
      return uri?.fsPath;
    }
  });

  async function receive(kind,message) {
    const {type,address,identity}=message;
    if(!workspace.isTrusted && kind!=="asm")return;
    if(kind==="peripherals" || kind==="tools" && ["citePeripheral","readPeripheral","exampleRegister","selectedPeripheralField"].includes(type))
      return peripherals.receive(message);
    if(kind==="registers"){
      if(type==="ready")return views.send("registers",running()?registerState(current):history?.cpu??{type:"end"});
      if(!running()){
        const saved=history?.cpu?.reading;
        if(!saved || message.generation!==saved.session || message.stop!==saved.stop)return;
        if(type==="copy" && typeof message.text==="string")return vscode.env.clipboard.writeText(message.text);
        if(type==="inspectRegister" && (message.name==null || Object.hasOwn(saved.registers,message.name)))
          return views.inspectRegister(message.name,saved.session,saved.stop);
        return;
      }
      if(!current.ready || current.target.local || message.generation!==current.session.generation || message.stop!==current.session.stop)return;
      if(type==="inspectRegister"){
        const bank=registerState(current).reading?.registers;
        if(!bank || message.name!=null && !Object.hasOwn(bank,message.name))return;
        return views.inspectRegister(message.name,message.generation,message.stop);
      }
      if(!["copy","evidence","go"].includes(type))return;
    }
    if(kind==="tools" && type==="selectedRegister"){
      if(message.generation!=null && message.generation===(running()?current.session.generation:history?.cpu?.current.session))
        return views.send("registers",{type:"selectedRegister",name:message.name,generation:message.generation,reveal:message.reveal});
      return;
    }
    if(type==="ready") return kind==="asm"?link.image():kind==="target"?navigatorState(true):toolsState();
    if(kind==="ai" && ["models","askModel","cancelModel"].includes(type))return language.handle(message);
    if(type==="showTab"){
      if(kind==="ai" && message.tab==="peripherals" && message.peripheral)
        return peripherals.receive({...message.peripheral,type:"locatePeripheral",generation:message.generation});
      if(kind==="ai" && message.tab==="rtos" && message.rtos){
        if(!activeHardware() || message.generation!==current.session.generation)return;
        return views.showTools("rtos",null,{...message.rtos,generation:message.generation});
      }
      if(kind==="ai" && message.tab==="scope" && activeHardware() && Number.isInteger(message.windowId)){
        const {data}=current.live;
        if(message.generation!==data.generation)return;
        const frame=current.live.frameFor(message.windowId);
        return views.showTools("scope",null,{id:message.windowId,generation:data.generation,frame});
      }
      return views.showTools(message.tab);
    }
    if((kind==="tools" || kind==="registers") && type==="evidence"){
      if(message.generation!=null && message.generation!==current?.session.generation)return;
      return views.showAI(message.text,message.windowId,message.rtos,undefined,message.parts);
    }
    if(kind==="ai" && type==="openChat")return commands.executeCommand("workbench.action.chat.open");
    if((kind==="target" || kind==="tools") && type==="nativeDebug")return commands.executeCommand("workbench.view.debug");
    if(kind==="target" && type==="files")return commands.executeCommand("workbench.view.explorer");
    if(kind==="target" && type==="reattach" && Number.isInteger(message.generation))
      return commands.executeCommand("probex.reattach",message.generation);
    if(kind==="target" && type==="loadSymbols" && current?.target.generation===message.generation)
      return loadSymbols();
    if(kind==="tools" && type==="focusTask" && activeHardware() &&
       current.session.identity===identity && current.target.generation===message.generation &&
       debug.activeDebugSession?.id===debugSession?.id){
      const adapter=current;
      const task=adapter.live.data.rtos?.tasks?.find(t=>t.tcb===message.tcb);
      if(!task)return;
      await adapter.focusTask(task.tcb,identity);
      if(task.pc!=null && current===adapter && adapter.session.identity===identity && adapter.session.phase==="paused")
        return receive("tools",{type:"go",address:task.pc,generation:message.generation});
      return;
    }
    if(kind==="tools" && type==="timeline")return commands.executeCommand("probex.timeline");
    if(type==="configure"){
      const t=link.target;
      return configure(t?.offline?{imageUri:t.imageUri,board:t.plan?.board,coreId:t.plan?.coreId}:undefined);
    }
    if(type==="copy" && typeof message.text==="string") return vscode.env.clipboard.writeText(message.text);
    if(type==="saveSnapshot" && activeHardware() && typeof message.text==="string" &&
       (kind==="tools" || kind==="ai") && message.generation===current.target.generation)
      return require("./native/archive.cjs").saveSnapshot(vscode,current.target,message.text);
    const t=link.target;
    if(!t) return;
    if(kind==="tools" && t.hardware && message.generation===t.generation){
      if(type==="watchInterval" && activeHardware() && t===current.target){
        if(!require("./native/live-watch.cjs").watchIntervals.includes(message.interval))return;
        current.live.data.watch.interval=t.watchInterval=message.interval;
        if(debugSession.configuration.remember!==false)
          await context.workspaceState.update(channelKey(t,true)+".interval",message.interval);
        return;
      }
      if(type==="scopeSettings" && activeHardware() && t===current.target){
        const d=current.live.data;
        if(message.revision!==d.signalRevision || !d.sampleVariables.length)return;
        const settings=require("./native/acquisition.cjs").scopeSettings(message,d.sampling,d.sampleVariables);
        d.scopeSettings=t.scopeSettings=settings;
        if(debugSession.configuration.remember!==false)
          await context.workspaceState.update(channelKey(t)+".settings",settings);
        return;
      }
      if(type==="memoryExpression" && activeHardware() && current.target===t){
        const a=current;
        const location=await a.enqueue(()=>resolveLocation(a,message.expression));
        if(a===current && a.target===t)return views.showMemory(location);
        return;
      }
      if(type==="memorySymbols")return views.send("tools",{type,generation:t.generation,entries:[...t.image.addressSymbols]});
      if(type==="watchAddress" && activeHardware() && t===current.target){
        if(!Number.isSafeInteger(address) || address<0 || address>0xffffffff ||
           !["u8","u16","u32","f32"].includes(message.format))return;
        const name="0x"+address.toString(16).padStart(8,"0")+":"+message.format;
        if(!t.image.bindingInfo.resolve?.(name))throw pxText.error("采样变量不在当前核的 RAM 范围");
        return chooseSignals(name,"watch");
      }
      if(type==="chooseWatch")return chooseSignals(undefined,"watch");
      if(type==="plotWatch")return chooseSignals(message.name);
      if(type==="viewWatch")return viewMemory(message.name);
      if(type==="taskMemory" && activeHardware() && Number.isSafeInteger(address)){
        const os=current.live.data.rtos;
        if(os?.tasks?.some(task=>[task.tcb,task.stackBase,task.savedSp,task.sp].includes(address)) ||
           os?.objects?.some(o=>o.address===address) || os?.timers?.some(timer=>timer.address===address))
          return viewMemory(null,address);
      }
    }
    if(kind==="tools" && type==="chooseSignals" && message.generation===t.generation)
      return chooseSignals(undefined,message.tab==="sampling"?"sampling":"scope");
    if(kind==="target" && type==="variable" && hasObject(t,message))return viewMemory(message.name,address);
    if((kind==="ai" || (kind==="target" || kind==="tools" || kind==="registers") && message.generation===t.generation) && type==="go" && t.byAddress.has(address)){
      link.state(false,address);
      const file=t.byAddress.get(address).file,wasBound=t.files.has(file);
      await link.reveal(address,false);
      navigatorState(!wasBound && t.files.has(file));
      return;
    }
    if(kind==="asm") {
      if(type==="pc") {
        const pc=t.offline?t.entry:current?.session.scene.pc;
        if(pc!=null){link.state(false,pc);await link.reveal(pc,true,false)}
        return;
      }
      if(type==="stepInstruction" && running()) return current.step("instruction",true);
      const row=t.byAddress.get(address);
      if(!row) return;
      if(type==="browse" || type==="reveal"){
        link.focus=address;navigatorState();
        if(type==="reveal")return link.reveal(address);
        return;
      }
      if(type==="breakpoint") return link.toggle(address);
      if(type==="instruction" && running()) {
        if(!await current.toggleInstruction(address))
          win.setStatusBarMessage(current.native.has(address)?pxText("请在原生反汇编中移除此断点"):t.hardware?pxText("当前会话无法在此地址设置指令断点"):pxText("该指令不在当前示例轨迹中"),2400);
        return;
      }
      if(type==="evidence" && running()) return views.showTools("ai",
        [hex(address),row.mnemonic+" "+(row.operands||""),row.file?row.file+":"+row.line:t.image.name].join(" · "));
      return;
    }
    if(!running()) return;
    const s=current.session;
    if(t.hardware && kind==="tools" && type==="exportMemory" && message.generation===t.generation){
      const memory=current.live.data.memory;
      if(memory && memory.address===message.address && memory.time===message.time)
        return require("./native/exports.cjs").exportMemory(vscode,t,memory);
      return win.showInformationMessage(pxText("内存已更新，请选择当前窗口重新保存。"));
    }
    if(t.hardware && kind==="tools" && type==="exportRtt" && message.generation===t.generation && typeof message.text==="string")
      return require("./native/exports.cjs").save(vscode,t,"rtt",{log:[pxText("RTT 日志"),()=>message.text],txt:[pxText("文本文件"),()=>message.text]});
    if(t.hardware && kind==="tools" && type==="exportWindow" && message.generation===t.generation){
      const f=current.live.frameFor(message.id)??message.frame;
      if(f && f.id===message.id)return require("./native/exports.cjs").exportWindow(vscode,t,f);
      return;
    }
    if(t.hardware && type==="selectRtt" && activeHardware() && current.target===t){
      const adapter=current;
      await adapter.instrument(message);
      if(adapter.target!==t || adapter!==current || debugSession?.configuration.remember===false)return;
      const rtt=adapter.live.data.rtt,dir=message.direction;
      if(!["up","down"].includes(dir) || rtt[dir+"Channel"]!==message.index)return;
      const channel=rtt.channels?.[dir]?.find(c=>c.index===message.index);
      if(channel){
        t.rttPreferences={...t.rttPreferences,[dir]:{index:channel.index,name:channel.name}};
        await context.workspaceState.update(channelKey(t)+".rtt",t.rttPreferences);
      }
      return;
    }
    if(t.hardware && ["readRam","stopRam","readTasks","sendRtt","readRtt","startRtt","stopRtt","peekRtt","clearRtt","sample","stopSample","citeWindow","watchOnce","watchStart","watchStop","watchReset"].includes(type))
      return current.instrument(message);
    if(type==="open") {
      const row=t.image.instructions.find(i=>(i.file===message.file || (!t.local && i.file?.endsWith("/"+message.file))) && i.line===message.line);
      if(row){link.state(false,row.address);return link.reveal(row.address,false)}
      return;
    }
    if(type==="pause") return current.pause();
    if(s.identity!==identity) return toolsState();
    if(type==="aiStep") return current.aiStep(identity);
    if(type==="aiContinue" && t.hardware) return current.aiContinue(identity);
    if(type==="approve" && current.canApprove) {
      plan="working";
      if(!current.approve(identity)) plan="ready";
    }
    toolsState();
  }

  async function makeTarget(config,folder) {
    if(config.hardware) {
      if(config.cmsisPack){
        const device=await require("./native/providers/pack.cjs").load(config.cmsisPack,config.device,config.coreId);
        config={...config,board:device.board};
      }
      const scripts={};
      if(config.request==="launch"){
        for(const key of ["initScript","postResetScript"]){
          if(config[key])scripts[key]=require("./native/init-script.cjs").prepare(await fs.readFile(config[key],"utf8"),key);
        }
      }
      if(config.probe && !config.probeFirmware?.capabilities){
        const shared=running() && current.target.probe.address===config.probe?current.target:undefined;
        const probeFirmware=shared?shared.probe.firmware:await require("./native/hardware.cjs").firmwareInfo(config.probe);
        config={...config,probeFirmware,debugInterface:config.debugInterface??shared?.connection.transport};
      }
      const t=await prepareHardwareTarget(config,folder,++generation);
      try{
        Object.assign(t,scripts);
        if(t.driver==="riscv-jtag")Object.defineProperty(t,"triggerState",{value:require("./native/trigger-state.cjs").triggerState(context)});
        if(t.driver==="cortex-swd")Object.defineProperty(t,"fpbState",{value:require("./native/trigger-state.cjs").triggerState(context,"arm-points")});
        if(t.request==="launch")Object.defineProperty(t,"flashRecovery",{value:require("./native/flash-recovery.cjs")
          .recovery(t,require("./native/trigger-state.cjs").triggerState(context,"flash-points"))});
        if(t.request==="launch" && vscode.window.withProgress)Object.defineProperty(t,"withFlashProgress",{
          // Leave the final sector counts visible without delaying debug startup.
          value:task=>new Promise((resolve,reject)=>{
            vscode.window.withProgress({location:vscode.ProgressLocation.Notification,
              title:pxText("ProbeX 烧写"),cancellable:false},async progress=>{
              await task(progress);
              resolve();
              await new Promise(done=>setTimeout(done,2000));
            }).then(undefined,reject);
          })
        });
        t.catchFaults=config.catchFaults===true && t.request==="launch" && t.driver==="cortex-swd";
        if(t.request==="launch" && config.secondaryCores?.length)
          t.secondaryCores=await require("./native/secondary.cjs").prepare(t,config.secondaryCores);
        t.projectKey=config.projectConnectionKey;
        const key=channelKey(t),saved=context.workspaceState.get(key);
        t.rttPreferences=config.remember===false?undefined:context.workspaceState.get(key+".rtt");
        if(config.remember===false && context.workspaceState.get(key+".rtt"))
          await context.workspaceState.update(key+".rtt",undefined);
        t.svdFile=config.svdFile || (config.remember!==false?context.workspaceState.get(svdKey(t)):undefined);
        t.scopeSettings=context.workspaceState.get(key+".settings");
        if(config.remember===false){
          if(context.workspaceState.get(svdKey(t)))await context.workspaceState.update(svdKey(t),undefined);
          if(t.scopeSettings)await context.workspaceState.update(key+".settings",undefined);
          t.scopeSettings=undefined;
          if(saved)await context.workspaceState.update(key,undefined);
        }else if(config.samples==null && saved){
          // Resolve names against this ELF. A removed symbol never blocks debug.
          const info=t.image.bindingInfo;
          const channels=saved.names.map(name=>info.resolve?.(name)??info.sampleCandidates.find(v=>v.name===name)).filter(v=>v && !v.haltOnly);
          if(channels.length<=MAX_CHANNELS)t.summary.sampleVariables=t.sampleVariables=channels;
        }
        const watchKey=channelKey(t,true),watches=context.workspaceState.get(watchKey);
        t.watchInterval=context.workspaceState.get(watchKey+".interval");
        if(config.remember===false && t.watchInterval!=null){
          t.watchInterval=undefined;
          await context.workspaceState.update(watchKey+".interval",undefined);
        }
        if(watches){
          const keep=config.remember!==false && Array.isArray(watches.names) && watches.names.length<=MAX_WATCHES;
          if(keep)t.watches=watches.names.filter(name=>t.image.bindingInfo.resolve?.(name));
          else await context.workspaceState.update(watchKey,undefined);
        }
        await bindWorkspace(t,workspace,config,folder,context.workspaceState);
        return t;
      }catch(e){t.debugIndex?.dispose?.();throw e}
    }
    const requestGeneration=++generation;
    const image=config.request==="offline" && config.board && config.imageUri
      ?(await require("./native/elf-worker.cjs").load({mode:"offline",file:Uri.parse(config.imageUri,true).fsPath,board:config.board,core:config.coreId})).image
      :config.imageUri?await loadImage(config.imageUri):config.image;
    const t=buildTarget(config,projectFor(folder),requestGeneration,image);
    if(image){t.imageUri=config.imageUri;await bindWorkspace(t,workspace,config,folder,context.workspaceState)}
    if(t.request==="attach") t.resume=context.workspaceState.get("probex.position."+t.binding);
    return t;
  }

  let offlineWatcher;
  context.subscriptions.push({dispose(){offlineWatcher?.dispose();for(const e of sessions.values())e.watcher?.dispose()}});
  const reportBuild=e=>win.showWarningMessage(e.message);
  async function offline(config) {
    const t=await makeTarget({...config,request:"offline"},root(config.imageUri?Uri.parse(config.imageUri).fsPath:undefined));
    if(t.generation!==generation || running()) return;
    offlineWatcher?.dispose();
    clearHistory();
    views.send("tools",{type:"end"});
    link.attach(t,null);
    commands.executeCommand("setContext","probex.hasPeripheralTarget",!!t.plan?.chip);
    peripherals.preview(t.plan?.chip,t.plan,t.svdFile);
    const uri=config.imageUri && Uri.parse(config.imageUri);
    if(uri?.scheme==="file")offlineWatcher=watchElf(uri.fsPath,async()=>{
      if(!running() && link.target===t)await offline(config);
    },reportBuild);
    await present(t);
  }

  function nameForHardware(c){
    const board=c.board && findTarget(c.board);
    const core=board?.cores?.length>1 && board.cores.find(x=>x.id===c.coreId);
    if(core?.driver==="cortex-swd")
      return [core.name,"AP"+core.ap,c.elfPath && path.basename(c.elfPath)].filter(Boolean).join(" · ");
    return ["ProbeX",c.request==="launch"?pxText("下载并调试"):pxText("仅附加"),(c.device??c.profile??c.chip??c.board??"").toUpperCase(),c.probe].filter(Boolean).join(" · ");
  }
  const sessionName=c=>c.hardware?nameForHardware(c):"ProbeX · "+c.profile+
    (c.imageUri||c.elf?pxText(" · 镜像预览"):c.request==="attach"?pxText(" · 模拟附加"):pxText(" · 模拟启动"));
  // VS Code owns the Call Stack and Watch selection. A change of focus is
  // purely local and must never cause a halt, a resume, or a new USB request.
  let frameListener;
  function focusSession(entry){
    if(!entry || current===entry.adapter || entry.adapter.session.phase==="detached")return;
    const returnToSource=link.keyOf(win.activeTextEditor?.document);
    current=entry.adapter;
    debugSession=entry.session;
    lastBrowse=lastAttach=undefined;
    lastStop=entry.presented?current.session.stop:undefined;
    lastGeneration=current.session.generation;
    plan="ready";
    if(!current.ready)return;
    const s=current.session;
    if(entry.presented){
      language.reset();
      link.attach(current.target,s);
      navigatorState(true);
    }
    changed(current);
    // Re-project a previously presented core even if its stop id has not
    // changed. Leave unrelated editor tabs alone.
    if(returnToSource && entry.presented && s.phase==="paused"){
      const frame=activeFrame(debugSession,current,frameListener && debug.activeStackItem);
      link.reveal(frame?.address??s.scene.pc,true,false).catch(e=>win.showWarningMessage(e.message));
    }
  }
  function attachOptions(options={}){
    if(!running() || !current.ready || !["cortex-swd","riscv-jtag"].includes(current.target.driver))return options;
    const t=current.target;
    const occupied=liveSessions().map(e=>e.adapter.target.coreId);
    const core=findTarget(t.board)?.cores.find(c=>c.driver===t.driver && capabilities(c).attach && !occupied.includes(c.id));
    const next=(!options.request || options.request==="attach") && !options.board && !options.probe && core;
    return {...options,...(next && {request:"attach",board:t.board,coreId:next.id,clockMHz:t.clock,probe:t.probe.address}),
      connected:{probe:t.probe,debugInterface:t.connection.transport,board:t.board,clockMHz:t.clock,coreIds:occupied}};
  }
  const setupOptions=config=>({request:config.request,probe:config.probe,board:config.board,hart:config.hart,coreId:config.coreId,
    debugInterface:config.debugInterface,clockMHz:config.clockMHz,imageUri:config.imageUri,connectUnderReset:config.connectUnderReset});
  const provider={
    async resolveDebugConfiguration(folder,config) {
      if(!workspace.isTrusted) return null;
      if(running() && (!["cortex-swd","riscv-jtag"].includes(current.target.driver) || config.request!=="attach"))return null;
      if(!running() && !config.request && !config.name && !config.board && !config.elf && !config.elfPath &&
          !config.probe && !config.profile && !config.projectProvider && !config.cmsisPack && folder)
        config=await projects.preferred(folder)??config;
      if(config.projectProvider || config.hpmSdkExplorer){
        config=await projects.resolve(folder,{...config,projectProvider:config.projectProvider||"hpm-sdk"});
        refreshProject();
      }
      if(!development)delete config.profile;
      if(!running() && !config.board && !config.profile && !config.elf && !config.elfPath && !config.probe && !config.cmsisPack && !config.coreId && !config.hart){
        const last=workflow.restoreHardware(context.workspaceState.get("probex.debug.bindings")?.hardware,folder);
        if(last && (!config.request || config.request===last.request))config={...last,type:"probex",...config};
      }
      if(config.cmsisPack)config.hardware=true;
      if(config.request==="launch" && config.hardware && config.probe && (config.board || config.cmsisPack)
         && !config.elf && !config.elfPath)config.elf="auto";
      const direct=config.hardware===true && (config.board || config.cmsisPack) && config.probe &&
        (config.request==="attach" || config.elf || config.elfPath);
      if(!direct && !config.profile && !config.elf) {
        const choice=await setup.open(attachOptions(setupOptions(config)));
        if(!choice) return null;
        if(choice.request==="offline"){await offline({...choice,sourceFileMap:config.sourceFileMap});return null}
        delete config.hart;
        delete config.coreId;
        Object.assign(config,choice);
      }
      config.name=sessionName(config);
      config.type="probex";
      config.request??=config.hardware?"attach":"launch";
      config.internalConsoleOptions="neverOpen";
      return config;
    },
    async resolveDebugConfigurationWithSubstitutedVariables(folder,config) {
      if(!workspace.isTrusted)return null;
      const base=folder??root();
      for(const key of ["cmsisPack","initScript","postResetScript"]){
        if(config[key] && !path.isAbsolute(config[key]))
          config[key]=path.resolve(base?.uri.fsPath??path.dirname(config.elfPath??config.elf??"."),config[key]);
      }
      if(config.request==="launch" && config.secondaryCores){
        for(const peer of config.secondaryCores){
          for(const key of ["elf","cmsisPack","prepareScript","startScript","stopScript"])
            if(peer[key])peer[key]=path.resolve(base?.uri.fsPath??".",peer[key]);
        }
      }
      if(config.svdFile && !path.isAbsolute(config.svdFile))
        config.svdFile=path.resolve(base?.uri.fsPath??path.dirname(config.elfPath??config.elf??"."),config.svdFile);
      if(config.hardware && config.request==="launch" && config.elf==="auto")return config;
      if(!config.elf)return config;
      if(!path.isAbsolute(config.elf) && !base)throw Error(pxText("请为 ELF 指定绝对路径或打开对应工程"));
      const file=path.isAbsolute(config.elf)?config.elf:path.resolve(base.uri.fsPath,config.elf);
      if(config.hardware) {
        config.elfPath=file;
      } else {
        config.imageUri=Uri.file(file).toString();
        if(!config.profile) {
          const choice=await setup.open(setupOptions(config));
          if(!choice) return null;
          if(choice.request==="offline"){await offline({...choice,sourceFileMap:config.sourceFileMap});return null}
          delete config.imageUri;
          delete config.elf;
          delete config.hart;
          delete config.coreId;
          Object.assign(config,choice);
          config.name=sessionName(config);
        }
      }
      return config;
    }
  };
  async function joinCores(entry,board,peers=entry.adapter.target.secondaryCores){
    const {adapter,session}=entry;
    const t=adapter.target;
    for(const peer of peers??[]){
      if(!adapter.ready || adapter.board!==board || sessions.get(session.id)!==entry)return;
      if(!peer.attach || board.link.ports.has(peer.ap??peer.hart))continue;
      const config={type:"probex",name:peer.processor??peer.coreId,hardware:true,request:"attach",
        probe:t.probe.address,board:t.board,coreId:peer.coreId,debugInterface:t.connection.transport,clockMHz:t.clock,elf:peer.elf,
        remember:false,sourceFileMap:peer.sourceFileMap??session.configuration.sourceFileMap};
      try{
        if(!await debug.startDebugging(session.workspaceFolder,config,{parentSession:session}))
          throw Error(pxText("未连接"));
      }catch(error){
        if(adapter.ready)win.showWarningMessage(pxText("副核 {0} 附加失败，主核仍可调试 · {1}",peer.coreId,error.message));
      }
    }
  }
  const factory={
    async createDebugAdapterDescriptor(session) {
      if(!workspace.isTrusted)throw Error(pxText("受限模式下可离线查看 ELF"));
      if(creating)throw Error(pxText("已有一个活动 ProbeX 会话"));
      creating=true;
      let t;
      try {
        let config=session.configuration;
        if(config.hardware && config.request==="launch" && config.elf==="auto"){
          const elfPath=await workflow.chooseImage(vscode,session.workspaceFolder,context.workspaceState,config.remember!==false,config);
          if(!elfPath)throw new vscode.CancellationError();
          config={...config,elfPath,elf:elfPath};
        }
        try{t=await makeTarget(config,session.workspaceFolder)}
        catch(error){
          if(error.code==="ENOENT")throw Error(pxText("请检查工程路径及构建产物")+" · "+(error.path??error.message),{cause:error});
          throw error;
        }
      }
      finally {creating=false}
      const peers=liveSessions();
      try{
        if(peers.some(e=>!e.adapter.ready || !(canShareSwd(e.adapter.target,t) || canShareHart(e.adapter.target,t))))
          throw pxText.error("请在同一探针、设备和时钟下附加到另一个核");
        const board=t.hardware?createBoard(t,peers[0]?.adapter.board.link):undefined;
        const adapter=t.hardware?new HardwareAdapter(vscode,t,changed,board,createBoard,()=>++generation):new ProbeAdapter(vscode,t,changed);
        const entry={adapter,session,generatedTitle:session.configuration.name};
        sessions.set(session.id,entry);
        const parent=sessions.get(session.parentSession?.id);
        if(parent && board?.link && board.link===parent.adapter.board.link)adapter.groupOwner=parent;
        if(t.request==="attach" && session.configuration.restorePeers?.length && board?.link){
          adapter.restorePeers=()=>joinCores(entry,adapter.board,session.configuration.restorePeers);
        }
        if(t.request==="launch" && board?.link){
          adapter.joinPeers=board=>joinCores(entry,board);
          adapter.closePeers=async()=>{
            const siblings=liveSessions().filter(e=>e!==entry && e.adapter.board.link===adapter.board.link);
            for(const sibling of siblings)await sibling.adapter.end();
          };
        }
        offlineWatcher?.dispose();
        if(t.hardware){
          adapter.reloadTarget=async old=>{
            // A restart is still the same session, including when workspace
            // persistence is off. Re-resolve the user's current channels only.
            const elfPath=entry.restartImage??old.elfPath;
            const next=await makeTarget({...session.configuration,elf:elfPath,elfPath,samples:undefined,
              imageFingerprint:old.image.fingerprint},session.workspaceFolder);
            const info=next.image.bindingInfo;
            const resolve=name=>info.resolve?.(name)??info.sampleCandidates.find(v=>v.name===name);
            next.summary.sampleVariables=next.sampleVariables=old.sampleVariables
              .map(v=>resolve(v.name)).filter(v=>v && !v.haltOnly);
            const {watch,scopeSettings}=adapter.live.data;
            next.watches=watch.variables.map(v=>v.name).filter(resolve);
            next.watchInterval=watch.interval;
            next.scopeSettings=scopeSettings;
            next.svdFile=old.svdFile;
            return next;
          };
          observeSymbols(entry);
        }
        commands.executeCommand("setContext","probex.canReattach",false);
        // A second Attach can leave VS Code focused on the paused sibling.
        // Do not project the new core until the native debugger selects it.
        if(!peers.length || debug.activeDebugSession?.id===session.id)focusSession(entry);
        return new vscode.DebugAdapterInlineImplementation(adapter);
      }catch(e){t.debugIndex?.dispose?.();throw e}
    }
  };
  // VS Code owns frame selection. Follow its exact call instruction even
  // when several recursive invocations share the same source line.
  const followFrame=item=>{
    focusSession(sessions.get(item?.session?.id));
    const frame=activeFrame(debugSession,current,item);
    if(!frame)return;
    selectFrame(current,frame);
    if(current.target.byAddress.has(frame.address))link.selectFrame(frame);
    toolsState();
  };
  // Older hosts expose debugFocus but throw when a stable extension subscribes.
  try{
    frameListener=debug.onDidChangeActiveStackItem?.(followFrame);
  }catch(error){
    if(!/debugFocus/.test(error.message))throw error;
  }
  if(frameListener)context.subscriptions.push(frameListener);
  context.subscriptions.push(setup,status,
    workspace.onDidChangeConfiguration(e=>{if(e.affectsConfiguration("launch"))refreshProject()}),
    win.onDidChangeActiveTextEditor(()=>{if(workspace.workspaceFolders?.length>1)refreshProject()}),
    win.onDidChangeTextEditorSelection(e=>{if(link.keyOf(e.textEditor.document))navigatorState()}),
    debug.registerDebugConfigurationProvider("probex",provider),
    debug.registerDebugConfigurationProvider("probex",{
      provideDebugConfigurations:projects.configurations
    },vscode.DebugConfigurationProviderTriggerKind.Dynamic),
    debug.registerDebugAdapterDescriptorFactory("probex",factory),
    debug.onDidChangeActiveDebugSession(s=>focusSession(sessions.get(s?.id))),
    debug.onDidTerminateDebugSession(s=>{
      const entry=sessions.get(s.id);
      if(!entry)return;
      const {adapter}=entry;
      entry.watcher?.dispose();
      sessions.delete(s.id);
      const closing=adapter.end();
      closingSessions.add(closing);
      closing.finally(()=>{
        closingSessions.delete(closing);
        if(debugSession?.id===s.id){
          debugSession=null;
          focusSession(liveSessions()[0]);
        }
        updateStatus();
      });
    }));

  async function switchTo(choice) {
    if(!choice) return;
    if(running()) {
      const t=current.target;
      if(choice.hardware && choice.request==="attach" && ["cortex-swd","riscv-jtag"].includes(t.driver) &&
          choice.probe===t.probe.address && choice.board===t.board && choice.coreId!==t.coreId){
        if(choice.clockMHz!==t.clock || liveSessions().some(e=>e.adapter.target.coreId===choice.coreId))
          throw pxText.error("请在同一探针、设备和时钟下附加到另一个核");
        return debug.startDebugging(root(choice.elfPath),{name:"ProbeX",type:"probex",...choice});
      }
      if(liveSessions().length>1)throw pxText.error("请先在调用堆栈中断开多余的内核会话");
      const old=debugSession,adapter=current;
      let sub;
      const closed=new Promise(resolve=>{
        sub=debug.onDidTerminateDebugSession(s=>{if(s.id===old.id) resolve()});
      });
      try {
        await debug.stopDebugging(old);
        await closed;
        await adapter.end();
      } finally {sub.dispose()}
    }
    if(choice.image || choice.request==="offline") return offline(choice);
    return debug.startDebugging(root(choice.elfPath),{name:"ProbeX",type:"probex",...choice});
  }
  function configure(options) {
    if(!workspace.isTrusted)return commands.executeCommand("probex.offline");
    if(opening){
      if(options?.request)setup.reselect(options.request);
      return opening;
    }
    if(!options && selectedProject && !running())options={board:selectedProject.board};
    opening=setup.open(attachOptions(options)).then(switchTo).finally(()=>{opening=undefined});
    return opening;
  }
  command("preview",(imageUri,board,coreId)=>configure(typeof imageUri==="string"?{imageUri,board,coreId}:undefined));
  for(const mode of ["reset","resetHalt","resetRun"])command(mode,()=>{
    const a=current;
    if(activeHardware())return a.enqueue(()=>a.reset(mode),true);
  });
  command("runToCursor",()=>{
    const a=current,editor=win.activeTextEditor;
    if(!activeHardware() || !editor)return;
    const file=link.keyOf(editor.document);
    const addresses=require("./native/source-index.cjs").locations(a.target,file,editor.selection.active.line+1);
    if(!addresses?.length)throw pxText.error("光标所在行没有可执行指令");
    return a.enqueue(()=>a.runToCursor(addresses),"run");
  });
  command("buildAndRestart",async()=>{
    const session=debugSession;
    if(!activeHardware() || session.configuration.request!=="launch")throw pxText.error("请先启动下载调试");
    if(session.configuration.preLaunchTask)return commands.executeCommand("workbench.action.debug.restart");
    if(session.configuration.projectProvider){
      const entry=sessions.get(session.id),before=current.target;
      if(!entry || entry.rebuilding)return;
      entry.rebuilding=true;
      try{
        const folder=session.workspaceFolder;
        for(const doc of workspace.textDocuments){
          if(doc.isDirty && doc.uri.scheme==="file" && folder &&
              workspace.getWorkspaceFolder(doc.uri)?.uri.toString()===folder.uri.toString() && !await doc.save())return;
        }
        if(session!==debugSession || !activeHardware() || current.target!==before)return;
        const next=await projects.resolve(session.workspaceFolder,{...session.configuration,elfPath:before.elfPath},true);
        if(session!==debugSession || !activeHardware() || current.target!==before)return;
        entry.restartImage=next.elfPath;
        return await session.customRequest("restart",{});
      }finally{delete entry.restartImage;delete entry.rebuilding}
    }
    if(await workflow.build(vscode,session.workspaceFolder) && session===debugSession && activeHardware())
      return session.customRequest("restart",{});
  });
  command("attach",()=>configure({request:"attach"}));
  command("reattach",async id=>{
    const previous=lastAttach;
    const valid=()=>previous && previous===lastAttach && !running() && !opening && !creating &&
      (id==null || id===previous.summary.generation);
    if(!valid() || reconnecting)return;
    reconnecting=true;
    try {
      const choice={...previous.choice};
      const folder=workspace.workspaceFolders?.find(f=>f.name===previous.folder)??root();
      for(const key of ["elfPath","svdFile","cmsisPack"])if(folder && choice[key] && !path.isAbsolute(choice[key]))
        choice[key]=path.resolve(folder.uri.fsPath,choice[key]);
      // USB handles change after re-enumeration. Resolve only the original
      // serial and leave all other attached probes untouched.
      if(previous.summary.lost){
        const probes=await require("./native/hardware.cjs").discover();
        if(!valid())return;
        if(!probes.some(p=>p.serial===choice.probe))
          return win.showWarningMessage(pxText("未找到探针 {0}，请重新连接后再附加",choice.probe));
      }

      if(choice.elfPath && !await workflow.isElf(choice.elfPath)){
        win.showWarningMessage(pxText("找不到原 ELF，先仅附加，稍后可重新加载符号 · {0}",choice.elfPath));
        delete choice.elfPath;
      }
      if(previous.summary.lost && previous.peers?.length){
        choice.restorePeers=await Promise.all(previous.peers.map(async p=>{
          const elf=p.elf && path.resolve(folder?.uri.fsPath??".",p.elf);
          return {...p,elf:elf && await workflow.isElf(elf)?elf:undefined};
        }));
      }
      return await debug.startDebugging(folder,{name:"ProbeX",type:"probex",...choice});
    }finally{reconnecting=false}
  });
  command("launch",()=>configure({request:"launch"}));
  command("startProject",async()=>{
    const folder=root(),provider=sdkLaunch(folder);
    if(!provider)return commands.executeCommand("workbench.action.debug.start");
    if(opening || creating || debug.activeDebugSession)return;
    opening=true;
    try{
      const config=(await projects.configurations(folder)).find(c=>c.projectProvider===provider.id);
      if(config)return await debug.startDebugging(folder,config);
    }finally{opening=false}
  });
  function observeSymbols(entry){
    entry.watcher?.dispose();
    const {adapter,session}=entry,t=adapter.target;
    if(t.request!=="attach" || !t.elfPath)return;
    const file=t.elfPath;
    entry.watcher=watchElf(file,async()=>{
      const s=adapter.session,old=adapter.target;
      if(!adapter.ready || s.phase!=="attached" || s.controlRequested || old.elfPath!==file)return;
      const before=s.generation;
      if(fingerprint(await fs.readFile(file))===old.image.fingerprint)return;
      const next=await adapter.reloadTarget(old);
      if(!await adapter.loadSymbols(next,before)){next.debugIndex?.dispose?.();return}
      if(adapter!==current || !sessions.has(session.id))return;
      lastBrowse=lastStop=undefined;
      changed(adapter);
    },reportBuild);
  }
  async function loadSymbols(uri){
    const adapter=current,session=debugSession;
    if(!activeHardware() || adapter.session.phase!=="attached")return;
    if(!uri)[uri]=await win.showOpenDialog({canSelectMany:false,title:pxText("加载符号文件…"),filters:{ELF:["elf","axf","out","ELF","AXF","OUT"]}})??[];
    if(!uri || adapter!==current)return;
    const t=adapter.target;
    const config={...session.configuration,hardware:true,board:t.board,coreId:t.coreId,probe:t.probe.address,
      clockMHz:t.clock,request:"attach",elfPath:uri.fsPath,imageFingerprint:undefined,samples:undefined};
    const next=await makeTarget(config,session.workspaceFolder??root(uri.fsPath));
    if(adapter!==current || !await adapter.loadSymbols(next)){next.debugIndex?.dispose?.();return}
    const entry=sessions.get(session.id);
    if(!entry)return;
    observeSymbols(entry);
    if(current!==adapter)return;
    language.reset();
    lastBrowse=undefined;
    lastStop=undefined;
    sessions.get(session.id).presented=false;
    session.name=nameForHardware(config);
    changed(adapter);
  }
  command("bindElf",uri=>activeHardware() && current.session.phase==="attached"?loadSymbols(uri):configure({imageUri:uri?.toString()}));
  if(development)command("quick",async()=>switchTo(await selection(vscode).configure()));
  command("offline",async uri=>{
    if(running() || creating)return;
    if(!uri?.scheme){
      const files=await workspaceImages(workspace);
      if(files.length){
        const options=files.map(file=>({label:"$(file-binary) "+path.basename(file.path),
          description:workspace.asRelativePath(file),file}));
        const pick=await win.showQuickPick([...options,{label:pxText("$(folder-opened) 浏览其他文件…")}],
          {title:pxText("ProbeX · 离线查看 ELF"),placeHolder:pxText("按文件名或目录查找"),matchOnDescription:true});
        if(!pick)return;
        uri=pick.file;
      }
      if(!uri)[uri]=await win.showOpenDialog({title:pxText("离线查看 ELF"),canSelectMany:false,
        filters:{"ELF":["elf","axf","out","ELF","AXF","OUT"]}})??[];
    }
    if(!uri || running() || creating)return;
    return offline({imageUri:uri.toString()});
  });
  command("insight",()=>link.target?.image.empty?loadSymbols():link.target?views.showAsm():configure());
  command("tools",()=>views.showTools());
  command("showRegisters",()=>views.showTools("registers"));
  command("peripherals",()=>views.showTools("peripherals"));
  command("ai",()=>views.showTools("ai"));
  command("channels",()=>chooseSignals());
  command("plotSymbol",()=>chooseSignals(selectedSymbol()));
  command("watchSymbol",()=>chooseSignals(selectedSymbol(),"watch"));
  command("viewMemory",()=>viewMemory(selectedSymbol()));
  require("./native/recordings.cjs").register(vscode,context,command,()=>current,views);
  command("saveSnapshot",async()=>{
    if(!activeHardware())return;
    return require("./native/archive.cjs").saveSnapshot(vscode,current.target,snapshot(current));
  });
  command("savedRegisters",async file=>{
    const uri=file?.scheme?file:(await win.showOpenDialog({title:pxText("打开调试快照"),canSelectMany:false,
      filters:{"ProbeX 调试快照":["json"]}}))?.[0];
    if(!uri)return;
    if(uri.scheme!=="file")
      throw Error(pxText("请选择本地 JSON 快照"));
    const data=require("./native/archive.cjs").savedScene(JSON.parse(await fs.readFile(uri.fsPath,"utf8")));
    if(!data){
      win.showInformationMessage(pxText("这份快照没有可复查的寄存器或波形，已打开原始 JSON。"));
      return win.showTextDocument(uri);
    }
    views.showHistory(data,uri);
  });
  command("snapshot",async()=>{
    if(!running() || current.session.phase!=="paused" && !current.target.hardware) return win.showInformationMessage(pxText("无可用的调试快照"));
    await vscode.env.clipboard.writeText(snapshot(current));
    win.setStatusBarMessage(current.target.hardware?pxText("ProbeX · 已复制真机快照"):current.target.local?pxText("ProbeX · 已复制 ELF 快照"):pxText("ProbeX · 已复制模拟快照"),2000);
  });
  command("share",()=>{
    const editor=win.activeTextEditor;
    const key=link.keyOf(editor?.document);
    if(!key || !running()) return win.showInformationMessage(pxText("请选择当前调试镜像对应的源文件"));
    const line=editor.selection.active.line;
    const text=editor.selection.isEmpty?editor.document.lineAt(line).text:editor.document.getText(editor.selection);
    return views.showTools("ai",key+":"+(line+1)+" · "+text.trim().slice(0,400));
  });
  async function openProject(project) {
    const dest=path.join(await fs.mkdtemp(path.join(os.tmpdir(),"probex-")),path.basename(project));
    await fs.cp(project,dest,{recursive:true});
    return commands.executeCommand("vscode.openFolder",Uri.file(dest),{forceNewWindow:true});
  }
  if(development){
    const {registerStandalone}=require("./native/standalone.cjs");
    command("hardwareExample",()=>openProject(path.join(__dirname,"hpm5151-project")));
    command("example",()=>openProject(bundledProject));
    if(workspace.isTrusted)registerStandalone(context);
    else context.subscriptions.push(workspace.onDidGrantWorkspaceTrust(()=>{registerStandalone(context);updateStatus()}));
  } else context.subscriptions.push(workspace.onDidGrantWorkspaceTrust(updateStatus));
  context.subscriptions.push(uiLanguage.onChange((language,mode,previous)=>{
    updateStatus();
    if(language!==previous){
      for(const entry of liveSessions()){
        if(entry.session.name===entry.generatedTitle){
          entry.generatedTitle=sessionName(entry.session.configuration);
          entry.session.name=entry.generatedTitle;
        }
        uiLanguage.refreshScopes(entry.adapter);
      }
    }
  }));
  updateStatus();
  return Object.freeze({registerAcpProvider:language.registerAcpProvider,registerProjectProvider:projects.registerProjectProvider,
    searchTargets:require("./native/catalog.cjs").searchTargets});
};
