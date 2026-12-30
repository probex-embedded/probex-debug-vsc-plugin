// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const path=require("node:path");
const fs=require("node:fs/promises");
const {isDeepStrictEqual}=require("node:util");
const {text}=require("../prototype/i18n.js");
const {findTarget}=require("./catalog.cjs");
const {cmakeImages,buildCMake}=require("./workflow.cjs");

function selection(state){
  const {sampleId,board,memory,buildType,toolchain}=state.selection??{};
  const sample=state.samples?.find(s=>s.id===sampleId);
  const kit=state.boards?.find(b=>b.name===board);
  if(!state.workspace?.path || !sample?.directory || !kit || !memory || !buildType)
    throw text.error("请先在 HPM SDK Explorer 中选择示例、开发板和构建类型");
  const target=findTarget(board);
  if(target?.provider!=="hpm")throw text.error("ProbeX 目标目录没有开发板 {0}",board);
  if(sample.compatibility?.status==="unsupported")throw Error(sample.compatibility.reason);
  return {root:state.workspace.path,source:sample.directory,label:sample.relativePath||sample.name,board:target.board,memory,buildType,
    toolchain,variant:state.toolchainVariant,search:kit.searchPath};
}

// Ignore old SDK selections persisted as -D arguments, including typed and split forms.
function configureArgs(args){
  const result=[];
  for(let i=0;i<args.length;i++){
    const split=args[i]==="-D" && i+1<args.length;
    const arg=split?"-D"+args[i+1]:args[i];
    if(/^-D\s*(BOARD|BOARD_SEARCH_PATH|HPM_BUILD_TYPE|CMAKE_BUILD_TYPE)(?::[^=]+)?=/.test(arg)){
      if(split)i++;
    }else result.push(args[i]);
  }
  return result;
}

async function artifacts(vscode,context,state,p,launch,configured,signal){
  const folder=vscode.workspace.getWorkspaceFolder(vscode.Uri.file(p.root));
  const cmake=vscode.workspace.getConfiguration("cmake",folder?.uri);
  const tools=state.environment?.values??{};
  const env={...cmake.get("environment",{})};
  const configureEnvironment={...cmake.get("configureEnvironment",{})};
  for(const key of ["HPM_SDK_BASE","GNURISCV_TOOLCHAIN_PATH","HPM_SDK_TOOLCHAIN_VARIANT","CMAKE","NINJA","PYTHON3"]){
    if(configureEnvironment[key]!=null)env[key]=configureEnvironment[key];
    if(tools[key])env[key]=tools[key];
    delete configureEnvironment[key];
  }
  env.HPM_SDK_BASE=p.root;
  if(p.toolchain)env.GNURISCV_TOOLCHAIN_PATH=p.toolchain;
  if(p.variant)env.HPM_SDK_TOOLCHAIN_VARIANT=p.variant;
  const exe=env.CMAKE||cmake.get("cmakePath")||"cmake";
  // Reuse Explorer's configured tree. A staged selection has no current
  // build yet. Keep those builds separate from Explorer's shared SDK/build.
  async function matches(dir){
    const cache=await fs.readFile(path.join(dir,"CMakeCache.txt"),"utf8").catch(e=>{
      if(e.code==="ENOENT")return "";
      throw e;
    });
    const values=Object.fromEntries([...cache.matchAll(/^([^#/:=\r\n]+):[^=\r\n]+=(.*)$/gm)].map(m=>[m[1],m[2]]));
    return path.resolve(values.CMAKE_HOME_DIRECTORY||"")===path.resolve(p.source) &&
      values.BOARD===p.board && values.HPM_BUILD_TYPE===p.memory &&
      values.CMAKE_BUILD_TYPE?.toLowerCase()===p.buildType.toLowerCase();
  }
  const shared=(state.configured || state.applied) && state.buildDirectory && await matches(state.buildDirectory);
  // CMake caches compiler paths during the first configure. Separate private
  // trees when changing toolchains instead of reusing a different compiler.
  const generator=cmake.get("generator")||"Ninja";
  const compiler=require("node:crypto").createHash("sha256").update(JSON.stringify([
    p.root,generator,env.GNURISCV_TOOLCHAIN_PATH??process.env.GNURISCV_TOOLCHAIN_PATH,env.HPM_SDK_TOOLCHAIN_VARIANT,
    cmake.get("configureSettings",{}).CMAKE_TOOLCHAIN_FILE
  ])).digest("hex").slice(0,12);
  const dir=shared?state.buildDirectory:path.join(context.storageUri.fsPath,"hpm",compiler,p.board,p.memory,p.buildType,
    path.relative(p.root,p.source));
  const match=shared || await matches(dir);
  if(!launch && !match)throw text.error("当前构建未生成可调试的 ELF：{0}",dir);
  if(launch){
    const settings={...cmake.get("configureSettings",{}),BOARD:p.board,HPM_BUILD_TYPE:p.memory,
      CMAKE_BUILD_TYPE:p.buildType.toLowerCase()};
    if(p.search)settings.BOARD_SEARCH_PATH=p.search;
    else delete settings.BOARD_SEARCH_PATH;
    if(generator==="Ninja" && env.NINJA)settings.CMAKE_MAKE_PROGRAM=env.NINJA;
    if(env.PYTHON3)settings.PYTHON_EXECUTABLE=env.PYTHON3;
    const defs=Object.entries(settings).filter(([,v])=>v!=null)
      .map(([k,v])=>"-D"+k+"="+(Array.isArray(v)?v.join(";"):v));
    const files=await buildCMake(vscode,folder,{dir,source:p.source,root:p.root,exe,env,shared,matches:match,
      label:[path.basename(p.source),p.board,p.memory,p.buildType].join(" · "),buildType:p.buildType,
      configureArgs:["-G",generator,...configureArgs(cmake.get("configureArgs",[])),...defs],
      configureEnvironment,signal,
      buildEnvironment:cmake.get("buildEnvironment",{})},configured);
    if(!await matches(dir))throw text.error("构建目录与 HPM SDK Explorer 当前选择不一致");
    return files;
  }
  return cmakeImages(vscode,folder,p.buildType,dir);
}

// A bare cmake command can resolve to the SDK's cmake directory in Explorer.
// Use only local executable paths, never guess between installed SDK bundles.
async function localTools(values){
  const found={};
  for(const [key,name] of Object.entries({CMAKE:"cmake",NINJA:"ninja",PYTHON3:"python3",OPENOCD:"openocd"})){
    const command=values[key]||name;
    if(!path.isAbsolute(command) && /[\\/]/.test(command))return;
    const dirs=path.isAbsolute(command)?[""]:(process.env.PATH||"").split(path.delimiter).filter(d=>path.isAbsolute(d));
    for(const dir of dirs){
      const file=path.resolve(dir,command+(process.platform==="win32" && !/\.exe$/i.test(command)?".exe":""));
      if(await fs.stat(file).then(s=>s.isFile(),()=>false)){found[key]=file;break}
    }
    if(!found[key])return;
  }
  return found;
}

async function connect(vscode,context){
  if(!vscode.workspace.workspaceFolders?.length)return;
  const ext=vscode.extensions.getExtension("rcsn.hpm-sdk-explorer");
  if(!ext)return;
  const folders=vscode.workspace.workspaceFolders??[];
  const isSDK=await Promise.all(folders.map(f=>f.uri.scheme==="file" &&
    fs.stat(path.join(f.uri.fsPath,"cmake","hpm-sdk-config.cmake")).then(()=>true,()=>false)));
  if(!isSDK.some(Boolean) && !ext.isActive)return;
  const api=await ext.activate();
  if(!api?.getState)return;
  // Explorer may still be detecting tools after the sample list is available.
  if(!api.getState().workspace)await api.ready;
  if(!api.getState().workspace)return;
  function getProject(folder){
    const state=api.getState();
    if(!state.workspace?.path)return;
    const owner=vscode.workspace.getWorkspaceFolder(vscode.Uri.file(state.workspace.path));
    if(!owner || (folder && owner.uri.toString()!==folder.uri.toString()))return;
    return selection(state);
  }
  function onDidChange(notify){
    if(api.onDidChangeSelection)return api.onDidChangeSelection(notify);
    // Explorer 0.1.1 publishes status snapshots, but no selection event.
    // Avoid rebuilding its entire example catalog on every tick.
    const read=()=>JSON.stringify(api.getStatus?.().filter(item=>
      ["sample","board","memory","buildType","compiler"].includes(item.key))??api.getState().selection);
    let last=read();
    const tick=()=>{
      if(!vscode.window.state.focused)return;
      const next=read();
      if(next!==last){last=next;notify()}
    };
    let timer;
    function sync(){
      clearInterval(timer);
      if(!vscode.window.state.focused)return;
      tick();
      timer=setInterval(tick,300);
    }
    const focus=vscode.window.onDidChangeWindowState(sync);
    sync();
    return new vscode.Disposable(()=>{clearInterval(timer);focus.dispose()});
  }
  function snapshot(){
    const state=api.getState();
    if(state.busy || state.scanning)throw text.error("HPM SDK Explorer 正在更新工程，请稍后重试");
    return state;
  }
  const configured=new Map();
  // Explorer 0.1.1 completes its initial tool scan after publishing the
  // workspace. Only then are its resolved tools and dependency check final.
  // Reuse that check, even for an already configured build or without Cortex-Debug.
  async function syncEnvironment(){
    await api.ready;
    const state=api.getState();
    if(!api.execute || !state.workspace?.path || state.busy || state.environment?.status!=="missing" ||
        !vscode.workspace.isTrusted || !vscode.extensions.getExtension("ms-vscode.cmake-tools"))return;
    const folder=vscode.workspace.getWorkspaceFolder(vscode.Uri.file(state.workspace.path));
    if(!folder)return;
    const cmake=vscode.workspace.getConfiguration("cmake",folder.uri);
    const configuredTools={...cmake.get("environment",{}),...cmake.get("configureEnvironment",{})};
    const tools={...state.environment.values};
    tools.CMAKE ||= configuredTools.CMAKE || cmake.get("cmakePath") || "cmake";
    const compiler=state.selection?.toolchain || tools.GNURISCV_TOOLCHAIN_PATH;
    if(!compiler || typeof tools.CMAKE!=="string")return;
    // A new VS Code profile can see multiple packages even after the workspace
    // has saved absolute paths. Reuse only a complete, matching tool selection.
    if(/[\\/]/.test(tools.CMAKE) && !["CMAKE","NINJA","PYTHON3","OPENOCD"].every(key=>
      tools[key] && path.isAbsolute(tools[key]) && tools[key]===configuredTools[key]))return;
    const values=await localTools(tools);
    if(!values)return;
    const current=api.getState();
    if(current.workspace?.path!==state.workspace.path || current.busy ||
        current.environment?.status!=="missing" || current.selection?.toolchain!==state.selection?.toolchain)return;
    values.GNURISCV_TOOLCHAIN_PATH=compiler;
    if(state.toolchainVariant)values.HPM_SDK_TOOLCHAIN_VARIANT=state.toolchainVariant;
    await api.execute("detectEnvironment",{notify:false,values,changedFields:Object.keys(values)});
  }
  const environment=syncEnvironment().catch(e=>console.warn("ProbeX SDK environment:",e.message));
  function ownsLaunch(folder){
    const launch=vscode.workspace.getConfiguration("launch",folder.uri);
    const configs=launch.get("configurations",[]);
    if(launch.get("compounds",[]).length || configs.length>1)return false;
    if(!configs.length)return true;
    const c=configs[0];
    return c.type==="cortex-debug" && c.presentation?.group==="HPM SDK Explorer" &&
      c.name===api.getState().debug?.name && !api.getState().debug?.probeId?.startsWith("custom:");
  }
  return {id:"hpm-sdk",name:"HPM SDK Explorer",getProject,onDidChange,ownsLaunch,
    async build(p,signal){
      await environment;
      const state=snapshot();
      if(!isDeepStrictEqual(selection(state),p))throw text.error("当前工程已切换，请重新启动调试");
      // Explorer does not expose cancellation for its build command. Run
      // only tasks owned by ProbeX, reusing Explorer's tree when configured.
      signal?.throwIfAborted();
      return artifacts(vscode,context,state,p,true,configured,signal);
    },
    getArtifacts:p=>artifacts(vscode,context,snapshot(),p,false)
  };
}
module.exports={connect,selection,configureArgs};
