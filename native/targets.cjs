"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const path = require("node:path");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { profiles, probes, matchSources } = require("../prototype/targets.js");
const Elf = require("../prototype/elf.js");
const { trace, hex } = require("../prototype/session.js");

const bundledProject = path.join(__dirname, "../motor-control");
const {demangleCppSymbol}=require("./insight-live.cjs");
const {isRttSymbol}=require("./elf-rtt.cjs");
const {mappedSymbols,initialRamWindow}=require("./memory-map.cjs");
const {planFirmware,boards} = require("./plan.cjs");
const {hardwareBoards,clockOptions,resolveDevice}=require("./devices.cjs");
const {parseElfBinary} = require("../prototype/decoder.js");
const {typedCatalog,selectSignals,addressSignal}=require("./signals.cjs");
const clocks=id=>{
  const board=boards.find(b=>b.chip.toLowerCase()===id);
  return board?clockOptions(board):profiles[id]?.rv?[10,5,2]:[30,25,10,5];
};
const fingerprint=bytes=>createHash("sha256").update(bytes).digest("hex").slice(0,12);
function readImage(file,bytes = fs.readFileSync(file),original=bytes) {
  return { ...Elf.parse(bytes, path.basename(file)),size:original.length, fingerprint:fingerprint(original) };
}
function example(id) {
  if (!Object.hasOwn(profiles, id)) throw pxText.error("未知的示例目标");
  return readImage(path.join(__dirname, "../fixtures", id + ".elf"));
}
function bindings(image,plan) {
  const symbols=new Map();
  for(const s of image.symbols) {
    if(s.type!=="OBJECT" || !plan.ramRanges.some(r=>s.address>=r.start && s.address+s.size<=r.end)) continue;
    const prev=symbols.get(s.name);
    symbols.set(s.name,prev===null || prev && prev.address!==s.address ? null : s);
  }
  const variables=[...symbols.values()].filter(s=>s && [1,2,4].includes(s.size) && !isRttSymbol(s.name))
    .map(({name,address,size})=>({name,address,size}));
  const words=variables.filter(s=>s.address%4+s.size<=4 && plan.ramRanges.some(
    r=>s.address-s.address%4>=r.start && s.address-s.address%4+4<=r.end));
  const addresses=new Set(image.instructions.map(i=>i.address)), funcs=new Map();
  for(const s of image.symbols) if(s.type==="FUNC" && addresses.has(s.address))
    funcs.set(s.name,(funcs.get(s.name)??0)+1);
  const stops=[...funcs].filter(([,count])=>count===1).map(([name])=>name);
  const stopAt=stops.includes("main")?"main":"";
  return {variables,stops,sampleCandidates:words,stopAt,rttAddress:plan.rtt,rttSize:plan.rttSize};
}
function hardwareImage(file,board,selection,request,input) {
  const elfPath=path.resolve(file);
  const bytes=input?.expanded??fs.readFileSync(elfPath);
  const original=input?.original??bytes;
  if(!input)Elf.validate(bytes);
  const name=path.basename(elfPath), decoded=parseElfBinary(bytes,name);
  const image={...Elf.describeImage(decoded,name,original.length),fingerprint:fingerprint(original)};
  const {segments,...plan}=planFirmware(decoded,board,selection,image,request);
  if(request==="launch")require("./drivers.cjs").checkLaunchLayout(plan,segments,decoded.sections);
  // Keep the exact indexed file for DWARF, outside serializable UI data.
  const {header,symbols,sections,noncacheable,programHeaders}=decoded;
  return Object.defineProperties({...image,elfPath,plan,bindingInfo:bindings(image,plan)},{
    addressSymbols:{value:mappedSymbols(plan.memoryMap,image.symbols)},
    loadSegments:{value:segments},debugBytes:{value:bytes},monitor:{value:{header,symbols,sections,noncacheable,programHeaders}}
  });
}
const basename = p => p.split(/[\\/]/).at(-1);

function profile(id, type, clockMHz) {
  if (!Object.hasOwn(profiles, id)) throw pxText.error("请选择有效的目标核");
  const p = profiles[id], rv = !!p.rv;
  const probe = probes.find(q => q.type === (type ?? (rv ? "ob" : "plus")));
  if (!probe || probe.busy || (probe.type === "ob" && !rv)) throw pxText.error("所选探针无法连接此目标");
  const clock = clockMHz ?? clocks(id)[0];
  if (!clocks(id).includes(clock)) throw pxText.error("当前接口不支持该时钟");
  return { ...p, id, rv, clock, probe, link: rv ? "JTAG" : "SWD",
    transport: probe.tcp ? "TCP" : "USB V2.0", coreId: rv ? "hart0" : p.access.toLowerCase() };
}

// Index instructions by their original DWARF identifiers. Resolve local files in bindWorkspace.
function buildTarget(config, project, generation, localImage, device) {
  // Browsing a local ELF requires no fictitious board or USB interface.
  const fileOnly=localImage && config.request==="offline" && !device && !config.profile;
  const plan=fileOnly && localImage.plan;
  const target=plan?{id:plan.board,rv:plan.rv,chip:plan.chip,core:plan.core,coreId:plan.coreId,access:plan.access,
    board:plan.board,isa:plan.isa,decoder:plan.decoder,plan}:fileOnly?
    {id:"elf",rv:localImage.machine===243,core:localImage.machine===243?"RISC-V":"Cortex-M",
      decoder:localImage.isa,isa:localImage.isa}:device??profile(config.profile,config.probe,config.clockMHz);
  const image = localImage ?? example(target.id);
  const checked = image.empty?{ok:true}:Elf.check(image, target);
  if (!checked.ok) throw pxText.error(checked.diagnostic);
  const local = !!localImage;
  const offline = config.request === "offline" || (local && !config.request);
  const request = offline ? "offline" : config.request ?? "launch";
  // Retain the ELF linkage name for exact address resolution and tool output.
  for(const s of image.symbols)if(s.type==="FUNC"){
    const name=demangleCppSymbol(s.name);
    if(name!==s.name)s.displayName=name;
  }
  const byAddress = new Map(), lines = new Map(), lineAddresses = new Map();
  const paths = Object.create(null), files = new Map(), sources = new Map();
  for (const row of image.instructions) {
    byAddress.set(row.address, row);
    if (!row.file || !row.line) continue;
    if (!lines.has(row.file)) {
      lines.set(row.file, new Map());
      lineAddresses.set(row.file,new Map());
    }
    const addresses = lineAddresses.get(row.file);
    if (!addresses.has(row.line)) addresses.set(row.line,[]);
    addresses.get(row.line).push(row.address);
    const index = lines.get(row.file);
    if (!index.has(row.line)) index.set(row.line, row.address);
  }
  if (!localImage) {
    for (const key of lines.keys()) {
      const file = path.join(project, key);
      paths[basename(key)] = file;
      files.set(key, file);
      sources.set(key, fs.readFileSync(file, "utf8"));
    }
  }
  const addresses = localImage ? [] : trace.map(([file,line]) => {
    const key = [...files.keys()].find(k => basename(k) === file);
    const address = lines.get(key)?.get(line);
    if (address == null) throw pxText.error("缺少演示路径 {0}:{1}",file,line);
    return address;
  });
  const entry = byAddress.has(image.codeEntry) ? image.codeEntry : image.instructions[0]?.address;
  const binding = fileOnly?["elf",plan?.board,plan?.coreId,image.fingerprint].filter(Boolean).join("/"):[target.probe.address,target.id,target.coreId,local?"local":"demo",image.fingerprint].join("/");
  const summary = { ...target, local, request, binding,
    image: { name:image.name, machine:image.machine, isa:image.isa, fingerprint:image.fingerprint, entry, mapped:image.mapped } };
  return { ...target, image, generation, entry, offline, local, request, binding, paths, addresses, byAddress,
    lines, lineAddresses, files, sources, summary };
}

// A build can use relative DWARF names with sources next to the ELF.
// Prefer an identical workspace copy only if both the source and this ELF
// match. No fixture name, file basename or board is privileged.
const sourcePattern=/\.(?:c|h|cc|cpp|cxx|hpp|hxx|hh|inc|inl|s|asm|rs)$/i;
function adjacentSources(t,folder) {
  const {elfPath}=t.image;
  const base=path.dirname(elfPath),root=folder?.uri?.fsPath;
  let sameBuild;
  function equalCopy(file,bytes){
    try {
      const stat=fs.statSync(file);
      return stat.isFile() && stat.size===bytes.length && bytes.equals(fs.readFileSync(file));
    }catch{return false}
  }
  for(const key of t.lines.keys()){
    if(!sourcePattern.test(key) || path.isAbsolute(key) || /^(?:[\\/]|.:)/.test(key))continue;
    const parts=key.split(/[\\/]/);
    if(parts.includes(".."))continue;
    const source=path.join(base,...parts);
    try{
      const stat=fs.statSync(source);
      if(!stat.isFile())continue;
      const bytes=fs.readFileSync(source);
      let file=source;
      if(root && root!==base){
        if(sameBuild===undefined){
          const candidate=path.join(root,path.basename(elfPath));
          sameBuild=false;
          try{
            const stat=fs.statSync(candidate);
            sameBuild=stat.isFile() && stat.size===t.image.size && fingerprint(fs.readFileSync(candidate))===t.image.fingerprint;
          }catch{} // Keep the adjacent source when there is no workspace copy.
        }
        const copy=path.join(root,...parts);
        if(sameBuild && equalCopy(copy,bytes))file=copy;
      }
      t.paths[key]=file;
      t.files.set(key,file);
      t.sources.set(key,bytes.toString("utf8"));
    }catch{} // Workspace and manual mapping are still available.
  }
}

// Only index debug information for the chosen session. Probe selection and
// directory listing never compile WebAssembly or open a debug connection.
async function prepareHardwareTarget(config,folder,generation) {
  if(!config.elfPath)return buildHardwareTarget(config,folder,generation);
  const device=resolveDevice(config);
  const loaded=await require("./elf-worker.cjs").load({mode:"debug",file:config.elfPath,
    board:device.board,core:device.coreId,request:config.request});
  try{
    return finishTarget(config,folder,generation,loaded);
  }catch(e){loaded.engine?.dispose();throw e}
}
function finishTarget(config,folder,generation,loaded){
  const t=buildHardwareTarget({...config,samples:[]},folder,generation,loaded.image);
  const {image}=t;
  if(image.empty)return t;
  try {
    if(loaded.warning)throw Error(loaded.warning);
    const {engine,meta}=loaded;
    const info=typedCatalog(image,meta);
    Object.assign(image.monitor,meta);
    t.statements=new Set(meta.statements);
    Object.defineProperty(t,"debugIndex",{value:engine,configurable:true});
    t.variables=info.variables;
    t.summary.sampleCandidateCount=info.sampleCandidates.length;
  }catch(error){
    // A stripped ELF still supports addresses and explicitly sized symbols.
    loaded.engine?.dispose();
    t.indexWarning=error.message;
    const info=typedCatalog(image,{noncacheable:image.monitor.noncacheable??[]});
    t.variables=info.variables;
    t.summary.sampleCandidateCount=info.sampleCandidates.length;
  }
  t.summary.sampleVariables=t.sampleVariables=selectSignals(image.bindingInfo,config.samples??[]);
  return t;
}

// A connection has an architecture and a memory map even before symbols
// are available. Never fabricate a PC, entry point, ELF path or line table.
function addressSpace(device){
  const plan={...require("./catalog.cjs").boardMemoryMap(device.board,device.coreId),ranges:[],placements:[],bytes:0};
  const image={empty:true,machine:plan.machine,isa:plan.isa,plan,symbols:[],instructions:[],mapped:0,
    addressSymbols:new Map(),monitor:{programHeaders:[]}};
  image.bindingInfo=bindings(image,plan);
  return image;
}

function buildHardwareTarget(config, folder, generation, prepared) {
  if (!["launch","attach"].includes(config.request)) throw pxText.error("真机调试仅支持 launch 或 attach");
  const device=resolveDevice(config);
  if(!config.elfPath && config.request==="launch")throw pxText.error("请选择与开发板对应的 ELF 文件");
  const image=prepared??(config.elfPath?hardwareImage(config.elfPath,device.board,device.coreId,config.request):addressSpace(device));
  const {plan,elfPath,bindingInfo:info}=image;
  if(!info.resolve)Object.defineProperty(info,"resolve",{configurable:true,
    value:name=>info.sampleCandidates?.find(v=>v.name===name)??addressSignal(image,name)});
  if(plan.isa?.startsWith("Armv8") &&
      ["secure","non-secure","disabled"].includes(config.debugDomain))plan.debugDomain=config.debugDomain;
  const t=buildTarget(config,null,generation,image,device);
  const {probe}=device;
  const binding = [probe.address,t.id,plan.board,t.coreId,"hardware",image.fingerprint].join("/");
  const sampleVariables=selectSignals(info,config.samples??[]);
  const relinked=config.imageFingerprint && config.imageFingerprint!==image.fingerprint;
  const stopAt=config.request!=="launch"?"":relinked && config.stopAt && !info.stops.includes(config.stopAt)
    ?info.stopAt:config.stopAt??info.stopAt;
  const stop=image.symbols.find(s=>s.type==="FUNC" && s.name===stopAt && t.byAddress.has(s.address));
  if(typeof stopAt!=="string" || stopAt && !info.stops.includes(stopAt)) throw pxText.error("当前 ELF 没有唯一停机函数 {0}",stopAt);
  if(config.request==="launch" && !t.byAddress.has(plan.entry)) throw pxText.error("无法定位 ELF 入口 {0}",hex(plan.entry));
  const window=initialRamWindow(plan,info.variables,image.monitor.programHeaders);
  const live = {hardware:true, generation, local:false, offline:false, probe, binding, board:plan.board,part:plan.part,
    // The automatic breakpoint backend currently resolves only catalog FLMs.
    ...(config.request==="launch" && !plan.dfp && plan.provider!=="gd32" && config.flashBreakpoints!==false && {flashBreakpoints:true}),
    ...(config.request==="launch" && config.connectUnderReset===true && require("./drivers.cjs").supportsResetConnect(device) &&
      {connectUnderReset:true}),
    ram:window?.address??plan.entry,ramSize:image.empty?0:window?.length??0,
    entry:plan.entry,elfPath,plan,stopAt,stopAddress:stopAt?stop.address:plan.entry,
    rttAddress:info.rttAddress,rttSize:info.rttSize,sampleVariables};
  if(!image.empty)adjacentSources(t,folder);
  return {...t,...live,variables:info.variables,summary:{...t.summary,...live,sampleCandidateCount:info.sampleCandidates.length}};
}

// Replay only the local choice of symbols and transport. Never carry over
// tasks, launch settings, breakpoints, a capture timer or a cached reading.
function attachChoice(target,session,remember) {
  const lost=session.connectionError && session.phase==="detached";
  if(!target.hardware || remember===false || !lost && (target.request!=="attach" ||
      session.phase!=="attached" || session.controlRequested || session.stop))return;
  return {hardware:true,request:"attach",profile:target.id,board:target.board,
    ...(target.connection.hart!=null?{hart:target.connection.hart}:{coreId:target.coreId}),
    probe:target.probe.address,clockMHz:target.clock,...(target.connection.transport && {debugInterface:target.connection.transport}),...(target.plan.debugDomain && {debugDomain:target.plan.debugDomain}),elfPath:target.elfPath,imageFingerprint:target.image.fingerprint,
    ...(target.plan?.dfp && {cmsisPack:target.plan.dfp,device:target.plan.chip}),
    ...(target.svdFile && {svdFile:target.svdFile}),
    ...(target.sourceFileMap && {sourceFileMap:target.sourceFileMap})};
}

function projectFor(folder) {
  const root = folder?.uri.fsPath;
  if (root && fs.existsSync(path.join(root, ".probex-demo")) &&
      ["src/app/main.c", "src/control/motor_control.c", "src/drivers/pwm.c"].every(f => fs.existsSync(path.join(root,f)))) return root;
  return bundledProject;
}

// Build machines and the current extension host can have different OSes.
// Match directory boundaries, preferring an explicit, more specific prefix.
function sourceMapper(mapping,root){
  const clean=s=>path.posix.normalize(s.replaceAll("\\","/")).replace(/\/$/,"");
  const rules=Object.entries(mapping).map(([from,to])=>{
    if(!from || typeof to!=="string" || !to)throw pxText.error("请在 sourceFileMap 中填写编译目录和本地目录");
    const prefix=clean(from),win=/^[a-z]:/i.test(prefix);
    let dest=to;
    if(root)dest=dest.replaceAll("${workspaceFolder}",()=>root);
    if(!path.isAbsolute(dest)){
      if(!root)throw pxText.error("相对源码路径需要打开工作区 · {0}",to);
      dest=path.resolve(root,dest);
    }
    return {prefix:win?prefix.toLowerCase():prefix,win,dest};
  }).sort((a,b)=>b.prefix.length-a.prefix.length);
  return source=>{
    const key=clean(source);
    for(const {prefix,win,dest} of rules){
      const value=win?key.toLowerCase():key;
      if(prefix==="." && !/^(?:\/|[a-z]:|\.\.(?:\/|$))/i.test(value))return path.join(dest,key);
      if(value===prefix || value.startsWith(prefix+"/"))return path.join(dest,key.slice(prefix.length));
    }
  };
}

// Keep DWARF keys intact for the DAP, the editor and the mixed listing.
// A build can refer to an SDK or RTOS outside the opened application folder.
async function bindWorkspace(target,workspace,config={},folder=workspace.workspaceFolders?.[0],state){
  const key=require("./workflow.cjs").sourceKey(target,folder);
  target.sourceFolder=folder;
  target.sourceKey=config.remember===false?undefined:key;
  if(config.remember===false && state?.get(key))await state.update(key,undefined);
  const learned=target.sourceKey && state?.get(key);
  const localSources=workspace.isTrusted ?? !!target.hardware;
  const mapping=localSources && {...workspace.getConfiguration?.("probex",folder?.uri).get("sourceFileMap"),
    ...config.sourceFileMap};
  if(localSources && config.sourceFileMap)target.sourceFileMap=config.sourceFileMap;
  const map=localSources && Object.keys(mapping).length && sourceMapper(mapping,folder?.uri?.fsPath);
  target.explicitSource=map || undefined;
  const fallback=localSources && learned && sourceMapper(learned,folder?.uri?.fsPath);
  const keys=[],resolved=new Map();
  for(const source of target.lines.keys()){
    let file=map && sourcePattern.test(source) && map(source);
    if(!file && fallback && !target.files.has(source) && sourcePattern.test(source)){
      const candidate=fallback(source);
      if(candidate && await fs.promises.stat(candidate).then(s=>s.isFile(),()=>false))file=candidate;
    }
    if(file){
      // A broken explicit path must not fall back to a same-named fixture.
      target.files.delete(source);
      delete target.paths[source];
      target.sources.delete(source);
      resolved.set(source,file);
    }else if(!target.files.has(source))keys.push({path:source,name:basename(source)});
  }
  if(!keys.length && !resolved.size)return;
  const uris = keys.length && workspace.workspaceFolders?.length ? await workspace.findFiles(
    "**/*.{c,C,h,H,cc,cpp,cxx,hpp,hxx,hh,inc,inl,s,S,asm,rs}", "**/{.git,node_modules}/**") : [];
  const files = uris.filter(u=>u.scheme==="file").map(u=>({
    name:basename(u.fsPath),relativePath:workspace.asRelativePath(u,false),file:u.fsPath
  }));
  const matches=new Map(matchSources(keys,files));
  for(const key of keys)resolved.set(key.path,matches.get(key)?.file);
  for(let [source,file] of resolved) {
    if(!file) {
      if(!localSources || !path.isAbsolute(source) || /^[\\/]{2}/.test(source) ||
          !/\.(?:c|h|cc|cpp|cxx|hpp|hxx|hh|inc|inl|s|asm|rs)$/i.test(source)) continue;
      file=path.normalize(source);
    }
    if(localSources) {
      try {
        const stat=await fs.promises.stat(file);
        if(!stat.isFile()) continue;
        target.sources.set(source,await fs.promises.readFile(file,"utf8"));
      } catch {continue}
    }
    target.files.set(source,file);
    target.paths[source]=file;
  }
}

function selection(vscode) {
  const win = vscode.window;
  const pick = (items,title,placeHolder) => win.showQuickPick(items,
    { title, placeHolder, matchOnDescription:true, matchOnDetail:true });
  async function chooseProbe() {
    return (await pick(probes.filter(p=>!p.busy).map(p=>({
      label: "$(plug) " + p.name, description: [p.tcp?"TCP":"USB", p.address].join("   ·   "),
      detail: [p.type==="ob"?"JTAG":"SWD / JTAG", "VTref " + p.voltage].join("    ·    "), probe:p
    })), pxText("ProbeX   ·   1 / 3   选择探针"), pxText("模拟设备    ·    {0} 个可用",probes.filter(p=>!p.busy).length)))?.probe;
  }
  async function chooseCore(probe) {
    return (await pick(Object.entries(profiles).filter(([,p])=>probe?.type!=="ob"||p.rv)
      .map(([id,p])=>({ label:"$(circuit-board) " + p.board + "   ·   " + p.core,
        description:p.access+"   ·   "+p.isa, detail:p.part+"    ·    "+(p.rv?"Andes D25    ·    JTAG":"SWD"),id })),
      probe?probe.name+pxText("   ·   2 / 3   选择目标核"):pxText("ProbeX   ·   选择 ELF 的目标核"), pxText("按芯片、开发板或指令集搜索")))?.id;
  }
  async function openElf(id) {
    const [uri] = await win.showOpenDialog({title:pxText("离线反汇编 · 选择本地 ELF"), canSelectMany:false,
      filters:{[pxText("ELF 可执行文件")]:["elf","axf","out"],[pxText("所有文件")]:["*"]}});
    if (!uri) return;
    const {image}=await require("./elf-worker.cjs").load({mode:"offline",file:uri.fsPath,bytes:await vscode.workspace.fs.readFile(uri)});
    id ??= await chooseCore();
    if (!id) return;
    const checked = Elf.check(image, profile(id));
    if (!checked.ok) throw pxText.error(checked.diagnostic);
    const confirm = await pick([{
      label:"$(file-binary) " + image.name, description:image.isa + "   ·   " + hex(image.codeEntry),
      detail:image.instructions.length+pxText(" 条指令   ·   ")+image.mapped+pxText(" 条 DWARF 映射   ·   ")+checked.warning
    }],pxText("ProbeX   ·   离线反汇编   ·   {0}",profiles[id].core),pxText("回车打开，仅在本地读取"));
    if (confirm) return {profile:id, image};
  }
  async function configure() {
    const probe = await chooseProbe();
    if (!probe) return;
    const id = await chooseCore(probe);
    if (!id) return;
    const image = example(id);
    let clockMHz = clocks(id)[0];
    for (;;) {
      const link = (profiles[id].rv?"JTAG ":"SWD ") + clockMHz + " MHz";
      const result = await pick([
        {label:pxText("$(debug-start) 启动模拟调试   ·   {0}",image.name), description:image.isa,
          detail:link+"    ·    "+image.mapped+pxText(" 条 DWARF 映射    ·    入口 ")+hex(image.codeEntry), action:"launch"},
        {label:pxText("$(settings-gear) 调整调试时钟"),description:link,action:"clock"},
        {label:pxText("$(folder-opened) 打开本地 ELF"),description:pxText("仅离线查看"),action:"offline"}
      ],"ProbeX   ·   3 / 3   "+probe.name+"   ·   "+profiles[id].core, pxText("架构匹配    ·    仅模拟，未连接板卡"));
      if (!result) return;
      if (result.action === "launch") return {profile:id, probe:probe.type, clockMHz};
      if (result.action === "offline") return openElf(id);
      const clock = await pick(clocks(id).map(value=>({label:value+" MHz",value})), pxText("调试时钟"),link);
      if (clock) clockMHz = clock.value;
    }
  }
  return {configure, openElf};
}

module.exports = {readImage,attachChoice,fingerprint,selectSignals,prepareHardwareTarget,buildTarget, buildHardwareTarget, hardwareImage, hardwareBoards, projectFor, selection, bundledProject, basename, bindWorkspace, profile, clocks, example};
