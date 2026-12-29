// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const path=require("node:path");
const {text}=require("../prototype/i18n.js");

function portable(file,folder){
  if(!file || !folder)return file;
  const relative=path.relative(folder.uri.fsPath,file);
  return path.isAbsolute(relative) || /^\.\.(?:[\\/]|$)/.test(relative)?file:relative.split(path.sep).join("/")||".";
}
function sourceKey(target,folder){
  return "probex.sources."+JSON.stringify([folder?.name,portable(target.elfPath,folder)??target.imageUri]);
}
// VS Code runs preLaunchTask before the adapter is created. Resolve build
// outputs here, including extensionless CMake executables from the File API.
async function cmakeImages(vscode,folder,configuration){
  if(!folder)return [];
  const {workspace,RelativePattern}=vscode;
  if(!RelativePattern)return [];
  const fs=require("node:fs/promises");
  const json=async file=>JSON.parse(await fs.readFile(file,"utf8"));
  const indexes=await workspace.findFiles(new RelativePattern(folder,"**/.cmake/api/v1/reply/index-*.json"),null);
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
  let finish;
  const done=new Promise(resolve=>{finish=resolve});
  let execution;
  const process=tasks.onDidEndTaskProcess(e=>{if(e.execution===execution)finish(e.exitCode===0)});
  const end=tasks.onDidEndTask(e=>{if(e.execution===execution)finish(false)});
  try{
    execution=await tasks.executeTask(task);
    if(!await done)throw Error(text("构建未成功，保留当前调试会话"));
    return true;
  }finally{process.dispose();end.dispose()}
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
    .map(({adapter:{target:p}})=>({coreId:p.coreId,ap:p.connection.ap,elf:p.elfPath,
      sourceFileMap:p.sourceFileMap,attach:true}));
}
module.exports={peerChoices,isElf,portable,sourceKey,chooseImage,build,restoreHardware,cmakeImages};
