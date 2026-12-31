// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const path=require("node:path");
const {text}=require("../prototype/i18n.js");

function portable(file,folder){
  if(!file || !folder?.uri?.fsPath)return file;
  const relative=path.relative(folder.uri.fsPath,file);
  return path.isAbsolute(relative) || /^\.\.(?:[\\/]|$)/.test(relative)?file:relative.split(path.sep).join("/")||".";
}
function sourceKey(target,folder){
  return "probex.sources."+JSON.stringify([folder?.name,portable(target.elfPath,folder)??target.imageUri]);
}
// VS Code runs preLaunchTask before the adapter is created. Resolve build
// outputs here, including extensionless CMake executables from the File API.
async function cmakeImages(vscode,folder,configuration,buildDir){
  if(!folder && !buildDir)return [];
  const {workspace,RelativePattern}=vscode;
  if(!RelativePattern && !buildDir)return [];
  const fs=require("node:fs/promises");
  const json=async file=>JSON.parse(await fs.readFile(file,"utf8"));
  const reply=buildDir && path.join(buildDir,".cmake/api/v1/reply");
  const indexes=reply?(await fs.readdir(reply).catch(e=>{if(e.code==="ENOENT")return [];throw e})).filter(f=>/^index-.*\.json$/.test(f))
    .map(f=>({fsPath:path.join(reply,f)})):await workspace.findFiles(new RelativePattern(folder,"**/.cmake/api/v1/reply/index-*.json"),null);
  const dirs=new Map(),images=[];
  for(const {fsPath:file} of indexes){
    const dir=path.dirname(file);
    if(!dirs.has(dir) || file>dirs.get(dir))dirs.set(dir,file);
  }
  for(const [dir,file] of dirs){
    try{
      const model=(await json(file)).objects.find(o=>o.kind==="codemodel" && o.version.major===2);
      if(!model)continue;
      const data=await json(path.join(dir,model.jsonFile));
      for(const cfg of data.configurations){
        if(configuration && cfg.name.toLowerCase()!==configuration.toLowerCase())continue;
        for(const ref of cfg.targets){
          const t=await json(path.join(dir,ref.jsonFile));
          if(t.type!=="EXECUTABLE")continue;
          for(const a of t.artifacts??[]){
            const output=path.resolve(data.paths.build,a.path);
            images.push(output);
          }
        }
      }
    }catch{ /* A clean build can remove the previous reply. */ }
  }
  return images;
}
// A configured tree belongs to its provider. Only configure private trees
// when their inputs change. CMake handles file dependencies and regeneration.
async function buildCMake(vscode,folder,plan,configured){
  const {dir,source,root,exe,env,buildType,configureArgs,label}=plan;
  const fs=require("node:fs/promises");
  const invoke=async(args,extra)=>{
    const task=new vscode.Task({type:"probex",command:args[0]},folder??vscode.TaskScope.Workspace,
      label+" · "+args[0],"ProbeX",new vscode.ProcessExecution(exe,args,
        {cwd:root,env:{...env,...extra}}),"$gcc");
    task.presentationOptions={reveal:vscode.TaskRevealKind.Silent,focus:false};
    await runTask(vscode,task,plan.signal);
  };
  const inputs={exe,env,source,configureArgs,extra:plan.configureEnvironment};
  const reuse=plan.shared || plan.matches && require("node:util").isDeepStrictEqual(configured.get(dir),inputs);
  if(!reuse || !(await cmakeImages(vscode,folder,buildType,dir)).length){
    const query=path.join(dir,".cmake/api/v1/query");
    await fs.mkdir(query,{recursive:true});
    await fs.writeFile(path.join(query,"codemodel-v2"),"");
    await invoke(["-S",source,"-B",dir,...(plan.shared?[]:configureArgs)],plan.configureEnvironment);
    if(!plan.shared)configured.set(dir,inputs);
  }
  await invoke(["--build",dir,"--config",buildType,"--parallel"],plan.buildEnvironment);
  return cmakeImages(vscode,folder,buildType,dir);
}

async function isElf(file,machine){
  let handle;
  try{
    handle=await require("node:fs/promises").open(file,"r");
    const {buffer,bytesRead}=await handle.read(Buffer.alloc(20),0,20,0);
    return bytesRead===20 && buffer.readUInt32BE()===0x7f454c46 &&
      (!machine || (buffer[5]===2?buffer.readUInt16BE(18):buffer.readUInt16LE(18))===machine);
  }catch{return false}
  finally{await handle?.close()}
}
async function chooseImage(vscode,folder,state,remember,config={}){
  const {workspace,window}=vscode;
  const files=(await require("./setup.cjs").workspaceImages(workspace))
    .filter(u=>u.scheme==="file" && (!folder || workspace.getWorkspaceFolder(u)?.uri.toString()===folder.uri.toString()));
  const key="probex.image."+JSON.stringify([folder?.name,config.board,config.coreId??config.hart,config.buildConfiguration]);
  const peers=new Set((config.secondaryCores??[]).map(c=>c.elf));
  const cmake=(await cmakeImages(vscode,folder,config.buildConfiguration)).filter(f=>!peers.has(f));
  const discovered=files.map(u=>u.fsPath).filter(f=>!peers.has(f));
  const paths=[...new Set([...cmake,...discovered])];
  const {findTarget,chooseCore}=require("./catalog.cjs");
  const target=findTarget(config.board);
  const machine=target && chooseCore(target,config.coreId??config.hart).machine;
  const choices=[];
  for(const file of paths){
    if(!await isElf(file,machine))continue;
    choices.push({label:portable(file,folder),file});
  }
  const saved=remember && choices.find(c=>c.label===state.get(key));
  const choice=saved || (config.buildConfiguration && cmake.length===1 && choices.find(c=>c.file===cmake[0])) || (choices.length===1?choices[0]:choices.length?
    await window.showQuickPick(choices,{placeHolder:text("选择 ELF")}):undefined);
  const file=choice?.file??(!choices.length?(await window.showOpenDialog({canSelectMany:false,defaultUri:folder?.uri}))?.[0]?.fsPath:undefined);
  if(file && remember)await state.update(key,portable(file,folder));
  return file;
}

// VS Code runs preLaunchTask itself during a native restart. For an explicitly
// requested build without preLaunchTask, wait for this exact task execution.
async function build(vscode,folder){
  const {tasks,TaskGroup,window}=vscode;
  const available=(await tasks.fetchTasks()).filter(t=>t.group?.id===TaskGroup.Build.id &&
    (!folder || !t.scope?.uri || t.scope.uri.toString()===folder.uri.toString()));
  if(!available.length)throw Error(text("请在 VS Code 中配置构建任务"));
  const defaults=available.filter(t=>t.group.isDefault);
  const task=defaults.length===1?defaults[0]:available.length===1?available[0]:
    (await window.showQuickPick(available.map(task=>({task,label:task.name,description:task.source})),
      {placeHolder:text("选择构建任务")}))?.task;
  if(!task)return false;
  return runTask(vscode,task);
}
async function runTask(vscode,task,signal){
  signal?.throwIfAborted();
  const {tasks}=vscode;
  let finish;
  const done=new Promise(resolve=>{finish=resolve});
  let execution;
  const cancel=()=>execution.terminate();
  const process=tasks.onDidEndTaskProcess(e=>{if(e.execution===execution)finish(e.exitCode===0)});
  const end=tasks.onDidEndTask(e=>{if(e.execution===execution)finish(false)});
  try{
    execution=await tasks.executeTask(task);
    if(signal?.aborted)cancel();
    else signal?.addEventListener("abort",cancel,{once:true});
    const ok=await done;
    signal?.throwIfAborted();
    if(!ok){
      if(task.definition?.type==="probex")
        await vscode.commands.executeCommand("workbench.actions.view.problems");
      throw Error(text("构建未成功，保留当前调试会话"));
    }
    return true;
  }finally{signal?.removeEventListener("abort",cancel);process.dispose();end.dispose()}
}
function restoreHardware(saved,folder){
  if(!saved?.probe || !saved.board || saved.remember===false)return;
  const c={...saved,hardware:true};
  if(c.relativeElf){
    if(!folder || c.folder!==folder.name)return;
    c.elfPath=path.resolve(folder.uri.fsPath,c.relativeElf);
  }
  if(c.elfPath && !require("node:fs").existsSync(c.elfPath))return;
  if(c.request==="launch" && !c.elfPath)return;
  delete c.imageFingerprint;
  return c;
}
// Persist only a peer's passive symbol context. Never replay startup scripts.
function peerChoices(entries,owner){
  return entries.filter(e=>e.adapter.groupOwner===owner && e.adapter.joined)
    .map(({adapter:{target:p}})=>({coreId:p.coreId,ap:p.connection.ap,...(p.connection.hart!=null && {hart:p.connection.hart}),elf:p.elfPath,
      sourceFileMap:p.sourceFileMap,attach:true}));
}
module.exports={buildCMake,runTask,peerChoices,isElf,portable,sourceKey,chooseImage,build,restoreHardware,cmakeImages};
