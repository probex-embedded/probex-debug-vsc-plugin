// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {isDeepStrictEqual}=require("node:util");
const fs=require("node:fs/promises");
const path=require("node:path");
const {text}=require("../prototype/i18n.js");
const {findTarget,chooseCore}=require("./catalog.cjs");
const {isElf}=require("./workflow.cjs");

function createProjects(vscode,context,changed){
  const entries=new Map();
  let disposed=false;
  function registerProjectProvider(provider){
    const {id,name}=provider;
    if(!id || !name || entries.has(id))throw Error("Invalid or duplicate project provider: "+id);
    const entry={provider};
    entries.set(id,entry);
    entry.listener=provider.onDidChange?.(()=>{
      entry.build?.check();
      changed();
    });
    changed();
    return new vscode.Disposable(()=>{
      if(entries.get(id)!==entry)return;
      entries.delete(id);
      entry.build?.abort();
      entry.listener?.dispose();
      changed();
    });
  }
  const active=(folder,id)=>{
    if(disposed || !vscode.workspace.isTrusted)return;
    for(const {provider} of entries.values()){
      if(id && id!==provider.id)continue;
      try{
        const project=provider.getProject(folder);
        if(project)return {provider,project};
      }catch(e){if(id)throw e}
    }
  };
  async function configurations(folder){
    if(!folder || !vscode.workspace.isTrusted)return [];
    await ready;
    const list=[];
    for(const {provider} of entries.values()){
      try{
        if(provider.getProject(folder))list.push({name:"ProbeX · "+provider.name,
          type:"probex",request:"launch",projectProvider:provider.id,stopAt:"main"});
      }catch{ /* No usable selection for this folder. */ }
    }
    return list;
  }
  async function preferred(folder){
    const id=context.workspaceState?.get("probex.launchProvider."+folder?.uri?.toString());
    if(id)return (await configurations(folder)).find(c=>c.projectProvider===id);
  }
  async function resolve(folder,config,restart=false){
    const id=config.projectProvider;
    if(!entries.has(id))await ready;
    const match=active(folder,id);
    if(!match)throw text.error("没有可用的工程配置：{0}",id);
    const {provider,project:p}=match;
    const before=structuredClone(p);
    const entry=entries.get(id);
    const projectSelection=selectionKey(id,p);
    if(restart && config.projectSelection!==projectSelection)
      throw text.error("已切换工程或构建配置，请结束当前调试后按 F5");
    const target=findTarget(p.board);
    if(!target)throw text.error("未配置的芯片或开发板 {0}",p.board);
    const core=chooseCore(target,config.coreId??config.hart??p.coreId);
    const launch=config.request!=="attach";
    let built;
    if(launch && !config.preLaunchTask){
      if(entry.build)throw text.error("工程正在构建");
      const job=new AbortController();
      job.check=()=>{
        try{
          if(isDeepStrictEqual(provider.getProject(folder),before))return;
        }catch{ /* Selection no longer available. */ }
        job.abort();
      };
      entry.build=job;
      try{
        built=await provider.build(p,job.signal);
        job.signal.throwIfAborted();
      }catch(error){
        if(job.signal.aborted)throw new vscode.CancellationError();
        throw error;
      }finally{delete entry.build}
    }
    const current=()=>{
      if(entries.get(id)?.provider!==provider || !isDeepStrictEqual(provider.getProject(folder),before))
        throw text.error("当前工程已切换，请重新启动调试");
    };
    current();
    const artifacts=built??await provider.getArtifacts(p);
    const valid=[];
    for(const file of new Set(artifacts)){
      if(path.isAbsolute(file) && await isElf(file,core.machine))valid.push(file);
    }
    if(!valid.length)throw text.error("当前构建未生成可调试的 ELF：{0}",p.source);
    let elf=valid.includes(config.elfPath)?config.elfPath:valid[0];
    if(valid.length>1 && !valid.includes(config.elfPath)){
      const item=await vscode.window.showQuickPick(valid.map(file=>({label:path.basename(file),description:file})),
        {placeHolder:text("选择 ELF")});
      if(!item)throw new vscode.CancellationError();
      elf=item.description;
    }
    const key=connectionKey(provider.id,p);
    const saved=context.workspaceState?.get(key);
    const history=context.workspaceState?.get("probex.debug.bindings")?.hardware;
    const manual=history?.board===p.board && history.remember!==false?history:undefined;
    const last=saved??manual??context.workspaceState?.get(connectionKey(provider.id,{...p,source:null}));
    const probe=config.probe || await selectProbe(vscode,context,p.board,config.remember===false?null:last?.probe);
    const prefs=probe===last?.probe && config.remember!==false?last:{};

    current();
    return {...config,hardware:true,board:p.board,coreId:config.coreId??p.coreId,probe,elf,elfPath:elf,
      debugInterface:config.debugInterface??prefs.debugInterface,clockMHz:config.clockMHz??prefs.clockMHz,
      buildConfiguration:p.buildType,projectSelection,projectConnectionKey:key,projectBoardKey:connectionKey(provider.id,{...p,source:null})};
  }
  async function remember(config,target,folder){
    const key=config?.projectConnectionKey;
    if(!config?.projectProvider || !key?.startsWith("probex.projectConnection.") || !target.hardware)return;
    if(folder && config.request==="launch"){
      const name="probex.launchProvider."+folder.uri.toString();
      const id=config.remember===false?undefined:config.projectProvider;
      if(context.workspaceState.get(name)!==id)await context.workspaceState.update(name,id);
    }
    const value=config.remember===false?undefined:{probe:target.probe.address,
      debugInterface:target.connection?.transport,clockMHz:target.clock};
    for(const name of [key,config.projectBoardKey]){
      if(name?.startsWith("probex.projectConnection.") && !isDeepStrictEqual(context.workspaceState.get(name),value))
        await context.workspaceState.update(name,value);
    }
  }
  let sdk,revision=0;
  async function connect(epoch){
    if(!vscode.workspace.isTrusted)return;
    const provider=await require("./hpm-sdk.cjs").connect(vscode,context);
    if(provider && !disposed && epoch===revision)sdk=registerProjectProvider(provider);
  }
  let ready;
  function start(){
    if(disposed || !vscode.workspace.isTrusted || entries.has("hpm-sdk"))return;
    // Workspace trust and enabling Explorer can arrive in either order.
    const epoch=revision;
    ready=Promise.resolve(ready).then(()=>{
      if(!disposed && epoch===revision && !entries.has("hpm-sdk"))return connect(epoch);
    }).catch(e=>console.warn("ProbeX project discovery:",e.message));
  }
  function reconnect(){
    revision++;
    sdk?.dispose();
    sdk=undefined;
    for(const entry of entries.values())entry.build?.check();
    changed();
    start();
  }
  if(vscode.extensions.onDidChange)context.subscriptions.push(vscode.extensions.onDidChange(()=>{
    if(sdk && !vscode.extensions.getExtension("rcsn.hpm-sdk-explorer"))reconnect();
    else start();
  }));
  if(vscode.workspace.onDidChangeWorkspaceFolders)
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(reconnect));
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(start),
    new vscode.Disposable(()=>{
      disposed=true;
      for(const entry of entries.values()){entry.build?.abort();entry.listener?.dispose()}
      entries.clear();
    }));
  start();
  return {registerProjectProvider,active,configurations,preferred,resolve,remember};
}
function selectionKey(id,p){
  return JSON.stringify([id,p.root,p.source,p.board,p.coreId,p.memory,p.buildType,p.toolchain,p.variant]);
}
function connectionKey(id,p){
  return "probex.projectConnection."+JSON.stringify([id,p.root,p.source,p.board,p.coreId]);
}

async function selectProbe(vscode,context,board,previous){
  const last=previous===null?undefined:previous??context.workspaceState.get("probex.sdkProbe."+board);
  const probes=await require("./hardware.cjs").discover();
  if(!probes.length)throw text.error("未找到调试探针");
  let probe=probes.find(x=>x.address===last)?.address;
  if(!probe && probes.length===1)probe=probes[0].address;
  if(!probe){
    const item=await vscode.window.showQuickPick(probes.map(x=>({label:x.name,description:x.address})),
      {placeHolder:board+" · "+text("选择探针")});
    if(!item)throw new vscode.CancellationError();
    probe=item.description;
  }
  return probe;
}

// Prefer the SDK's own source location. Before a first build no ELF exists.
async function entrySource(vscode,p){
  if(p.entrySource)return path.resolve(p.source,p.entrySource);
  const files=await vscode.workspace.findFiles(new vscode.RelativePattern(p.source,"**/*.{c,cc,cpp,cxx,C}"),
    "**/{build,out,.git,CMakeFiles}/**");
  const priority=file=>/^main\./i.test(path.basename(file))?0:
    path.parse(file).name===path.basename(p.source)?1:2;
  const candidates=files.map(f=>f.fsPath).sort((a,b)=>priority(a)-priority(b)||a.length-b.length);
  for(const file of candidates){
    const source=await fs.readFile(file,"utf8");
    if(/^[ \t]*(?:(?:int|void|auto|signed|int32_t)\s+)?main\s*\([^;{}]*\)\s*\{/m.test(
        source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g," ")))return file;
  }
}
module.exports={createProjects,entrySource,selectionKey};
