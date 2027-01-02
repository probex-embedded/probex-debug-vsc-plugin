"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const { randomBytes } = require("node:crypto");
const language=require("./language.cjs");
const {demangleCppSymbol}=require("./insight-live.cjs");
const { profiles, probes } = require("../prototype/targets.js");
const Elf = require("../prototype/elf.js");
const { fingerprint, clocks, example, profile, basename, hardwareBoards } = require("./targets.cjs");

const {probeInfo,debugLinks,preferredClock}=require("./devices.cjs");
const {targetVendors,vendorTargets,boardMemoryMap,findTarget,chooseCore,targetModes}=require("./catalog.cjs");
const {pickTarget}=require("./pick-target.cjs");
const {resetStage,supportsResetConnect}=require("./drivers.cjs");
const preference = "probex.debug.bindings";
async function workspaceImages(workspace) {
  const files=await workspace.findFiles("**/*.{elf,ELF,axf,AXF,out,OUT}", "**/{.git,node_modules}/**");
  return files.sort((a,b)=>a.path.localeCompare(b.path));
}

async function loadImage(uriString) {
  const { Uri, workspace } = require("vscode");
  const uri = Uri.parse(uriString, true);
  const bytes = await workspace.fs.readFile(uri);
  return (await require("./elf-worker.cjs").load({mode:"offline",file:uri.path,bytes})).image;
}

const eligible = (probe, id) => Object.hasOwn(profiles, id) && (probe.type !== "ob" || profiles[id].rv);
const supportedProbe = type => probes.find(p => p.type === type && !p.busy);
function describe(image) {
  const entry = Math.max(0, image.instructions.findIndex(row => row.address === image.codeEntry));
  return {
    rows: image.instructions.slice(entry, entry + 3).map(({address, bytesHex, mnemonic, operands}) =>
      ({ address:address.toString(16).padStart(8,"0"), bytesHex, mnemonic, operands })),
    name: image.name, isa: image.isa, size: image.size, fingerprint: image.fingerprint,
    entry: "0x" + image.codeEntry.toString(16).toUpperCase().padStart(8, "0"),
    instructions: image.instructions.length, symbols: image.symbols.length,
    mapped: image.mapped, files: image.files.length
  };
}

function suggestedProfile(image, preferred) {
  const choices = Object.keys(profiles).filter(id => Elf.check(image, profile(id)).ok);
  if (choices.includes("cm0plus") && [11,12].includes(image.attributes.cpu)) return "cm0plus";
  return choices.includes(preferred) ? preferred : choices[0];
}

// Persist only confirmed bindings. A temporary selection stays local to the open editor.
class Binding {
  constructor(saved = {}, options = {}) {
    this.saved = saved;
    this.draft = new Map();
    this.cores = { ...saved.cores };
    this.probe = supportedProbe(options.probe) ??
      probes.find(p => !p.busy && p.address === saved.last && (!options.profile || eligible(p, options.profile))) ?? probes[0];
    this.request = options.request ?? saved.request ?? "launch";
    this.remember = saved.remember !== false;
    this.selectProfile(options.profile);
    if (clocks(this.id).includes(options.clockMHz)) this.clockMHz = options.clockMHz;
    if (options.imageUri) this.imageKey = options.imageUri;
  }

  get key() { return this.probe.address + "/" + this.id; }
  get custom() { return !this.imageKey.startsWith("demo:"); }

  selectProfile(id) {
    const remembered = this.cores[this.probe.address];
    this.id = [id, remembered, ...Object.keys(profiles)].find(k => eligible(this.probe, k));
    this.cores[this.probe.address] = this.id;
    const last = this.draft.get(this.key) ?? this.saved.bindings?.[this.key];
    this.clockMHz = clocks(this.id).includes(last?.clockMHz) ? last.clockMHz : clocks(this.id)[0];
    this.imageKey = last?.imageKey ?? last?.imageUri ?? "demo:" + this.id;
  }

  selectProbe(type, id) {
    const probe = supportedProbe(type);
    if (!probe) return;
    this.probe = probe;
    this.selectProfile(id ?? this.cores[probe.address] ?? this.id);
  }

  edit(message) {
    if (message.type !== "switch") {
      this.draft.set(this.key, { clockMHz:this.clockMHz, imageKey:this.imageKey });
    }
    switch (message.type) {
      case "probe": this.selectProbe(message.value); break;
      case "profile":
        if (eligible(this.probe, message.value)) this.selectProfile(message.value);
        break;
      case "clock":
        if (clocks(this.id).includes(+message.value)) this.clockMHz = +message.value;
        break;
      case "request":
        if (["launch", "attach", "offline"].includes(message.value)) this.request = message.value;
        break;
      case "remember": this.remember = !!message.value; break;
      case "image": this.imageKey = message.value; break;
      case "match": this.imageKey = "demo:" + this.id; break;
      case "switch": this.useWithCore(message.value); break;
    }
  }

  useWithCore(id) {
    if (!Object.hasOwn(profiles, id)) return;
    const selected = this.imageKey;
    if (eligible(this.probe, id)) this.selectProfile(id);
    else this.selectProbe("plus", id);
    this.imageKey = selected;
  }

  inspect(image) {
    const demo = this.custom ? null : this.imageKey.slice(5);
    const {diagnostic:issue,warning,warnings} = Elf.check(image, profile(this.id, this.probe.type, this.clockMHz),{includeDisclaimer:false});
    const diagnostic=issue || (demo && demo!==this.id ? pxText.message("示例镜像的目标核与当前选择不同") : undefined);
    const error=pxText.render(diagnostic)??"";
    const previous = this.saved.bindings?.[this.key];
    const changed = !!(this.custom && previous?.imageUri === this.imageKey &&
      previous.imageFingerprint && previous.imageFingerprint !== image.fingerprint);
    return { image:describe(image), error, diagnostic, warning, warnings, changed,
      suggestion: error ? demo || suggestedProfile(image) : undefined };
  }

  state() {
    const saved = this.saved.bindings?.[this.key];
    const same = saved && this.clockMHz === saved.clockMHz && this.imageKey === (saved.imageUri || "demo:" + this.id);
    return { probe:this.probe.type, profile:this.id, clockMHz:this.clockMHz, request:this.request,
      imageKey:this.imageKey, remember:this.remember, saved:same ? saved.imageFingerprint : undefined };
  }

  confirm(image) {
    const {error} = this.inspect(image);
    if (error) throw Error(error);
    const choice = { profile:this.id, probe:this.probe.type, clockMHz:this.clockMHz,
      request:this.request, imageFingerprint:image.fingerprint };
    if (this.custom) choice.imageUri = this.imageKey;
    const bindings = { ...this.saved.bindings };
    const cores = { ...this.saved.cores };
    if (this.remember) {
      bindings[this.key] = choice;
      cores[this.probe.address] = this.id;
    } else {
      delete bindings[this.key];
      if (cores[this.probe.address] === this.id) delete cores[this.probe.address];
    }
    return { choice, saved:{ ...this.saved, bindings, cores, remember:this.remember,
      last:this.remember ? this.probe.address : undefined, request:this.remember ? this.request : undefined } };
  }
}

function createSetup(context) {
  const { window, workspace, ViewColumn, Uri, ExtensionMode } = require("vscode");
  let active;

  function open(options = {}) {
    if (active) {
      active.panel.reveal();
      return active.request(options.request);
    }
    const saved = {...context.workspaceState.get(preference)};
    const restore=c=>{
      if(!c?.relativeElf)return c;
      const folder=workspace.workspaceFolders?.find(f=>f.name===c.folder) ??
        (workspace.workspaceFolders?.length===1?workspace.workspaceFolders[0]:undefined);
      const {relativeElf,folder:oldFolder,...choice}=c;
      if(folder)choice.elfPath=Uri.joinPath(folder.uri,relativeElf).fsPath;
      return choice;
    };
    const persist=c=>{
      const folder=c?.elfPath && workspace.getWorkspaceFolder?.(Uri.file(c.elfPath));
      if(!folder)return c;
      return {...c,relativeElf:require("./workflow.cjs").portable(c.elfPath,folder),folder:folder.name};
    };
    saved.hardware=restore(saved.hardware);
    const state = new Binding(saved, options);
    const allowHardware = options.request !== "offline";
    const allowDemo=context.extensionMode===ExtensionMode.Development;
    let live = allowHardware && (!allowDemo || options.hardware !== false);
    const boards = allowHardware ? hardwareBoards() : [];
    const keyFor=c=>JSON.stringify([c.probe,c.board,c.hart??c.coreId??0,c.elfPath]);
    const savedTargets=Object.fromEntries(Object.values(saved.hardwareBindings??{}).map(restore).map(c=>[keyFor(c),c]));
    const previous=Object.values(savedTargets).reverse().find(c=>options.probe && c.probe===options.probe &&
      (!options.coreId || c.coreId===options.coreId && c.board===options.board))
      ?? (options.probe && options.probe!==saved.hardware?.probe?{}:saved.hardware??{});
    const target=allowHardware?findTarget(options.board??previous.board):undefined;
    if(options.board && options.board.toLowerCase()!==target?.board)throw pxText.error("未配置的芯片或开发板 {0}",options.board);
    const elfPath = options.elfPath ?? (target?.board===previous.board &&
      (!options.coreId || options.coreId===previous.coreId)?previous.elfPath:undefined);
    // A command or an explicit choice takes precedence over probe history.
    // The ELF determines the loading strategy, never the connection mode.
    let chosenRequest=options.request;
    const requestFor=last=>chosenRequest??(last?.request==="launch"?"launch":"attach");
    const rig = {
      hardware:true, imageKey:options.imageUri ?? (elfPath && Uri.file(elfPath).toString()),
      request:requestFor(previous),debugInterface:options.debugInterface??previous.debugInterface,
      remember:previous.remember !== false
    };
    const explicitCore=options.coreId??options.hart;
    if(target && explicitCore!=null){
      const core=chooseCore(target,explicitCore);
      if(options.hart!=null && core.hart!==options.hart)throw pxText.error("目标核与 Hart 选择不一致");
      if(core.driver && rig.request!=="offline" && !boardMemoryMap(target.board,core.id).capabilities[rig.request])throw Error(target.launchHint??pxText("目标核不支持该启动方式"));
    }
    let selected,processor;
    const lifetime=new AbortController();
    const root = context.extensionUri;
    const resource = path => Uri.joinPath(root, ...path.split("/"));
    const panel = window.createWebviewPanel("probex.setup", pxText("ProbeX · 调试配置"), ViewColumn.One, {
      enableScripts:true, retainContextWhenHidden:true, localResourceRoots:[resource("native"), resource("prototype")]
    });
    panel.iconPath = resource("native/probex-icon.png");
    language.bind(panel,()=>pxText("ProbeX · 调试配置"));
    const themeAttribute=require("./theme.cjs").bind(panel);
    const web = panel.webview;
    const src = path => web.asWebviewUri(resource(path));
    const nonce = randomBytes(16).toString("base64");
    let revision = 0, picked, submitting = false, settled, done;
    const promise = new Promise(resolve => { done = resolve; });
    active = {panel,async request(value){
      if(!allowHardware || submitting || !["attach","launch"].includes(value))return;
      // A native command can arrive while the setup editor is still visible.
      // Update that editor without submitting the previous connection mode.
      chosenRequest=rig.request=value;
      if(selected)selectBoard(selected,rig.clockMHz,rig.coreId);
      if(!live){live=true;return discover()}
      if(scanning)return showHardware();
      return inspectHardware();
    }};
    const send = msg => active?.panel === panel ? web.postMessage(msg) : undefined;
    const files = new Map();
    const directory = () => [...files].map(([uri,label]) => ({uri,label}));
    const addFile = uri => files.set(uri.toString(), workspace.asRelativePath(uri,true));
    const fixtures = new Map();
    const metadata = Object.fromEntries(Object.entries(profiles).map(([id,p]) => [id,{...p, clocks:clocks(id)}]));
    let devices = [], scanning = false, scanError = "", bound, version = 0;
    let workspaceImage;
    const liveFiles = () => directory().filter(f => Uri.parse(f.uri).scheme === "file");

    let vendor,kind,models;
    function browseVendor(value,type){
      if(vendor!==value)models=value?vendorTargets(value):undefined;
      vendor=value;
      kind=type;
    }
    function clearBoard() {
      selected=processor=undefined;
      for(const key of ["profile","board","coreId","hart","clockMHz","stopAt","chip","connectUnderReset"])delete rig[key];
      browseVendor();
    }
    const connected=options.connected;
    const sharing=board=>!!connected && rig.request==="attach" && board?.board===connected.board &&
      board.cores.length>1 && (rig.probe??options.probe)===connected.probe.address;
    const inUse=(board,core)=>sharing(board) && connected.coreIds.includes(core.id);
    const available=(board,core)=>boardMemoryMap(board.board,core.id).capabilities;
    function linkChoices(){
      if(!selected)return [];
      const caps=devices.find(p=>p.serial===rig.probe)?.firmware?.capabilities;
      if(sharing(selected)){
        const id=connected.debugInterface??"swd";
        return [{id,label:id.toUpperCase(),clocks:[connected.clockMHz]}];
      }
      return caps?debugLinks(selected,processor,caps,rig.request):[];
    }
    function syncLink(preferred=rig.clockMHz){
      if(!selected)return;
      const links=linkChoices();
      if(!links.length)return;
      const link=links.find(l=>l.id===rig.debugInterface)??links[0];
      rig.debugInterface=link.id;
      rig.clockMHz=preferredClock(link,preferred??selected.clockMHz);
    }
    function selectBoard(board,preferred,selection) {
      const core=board.cores.find(c=>c.id===selection || c.hart!=null && c.hart===selection);
      const choices=board.cores.filter(c=>available(board,c)[rig.request] && !inUse(board,c));
      processor=choices.includes(core)?core:choices[0]??core??board.cores[0];
      if(board.board!==selected?.board)browseVendor(board.vendor,board.name?"board":"chip");
      selected=board;
      rig.chip=board.chip;
      rig.board=board.board;
      rig.profile=board.chip.toLowerCase();
      rig.coreId=processor.id;
      if(processor.hart!=null)rig.hart=processor.hart;
      else delete rig.hart;
      rig.clockMHz=preferred??board.clockMHz;
      syncLink();
    }
    if(target)selectBoard(target,options.clockMHz??previous.clockMHz,
      explicitCore??(target.board===previous.board?previous.coreId??previous.hart:undefined));
    function remembered(image){
      const key=keyFor({...rig,elfPath:image.elfPath});
      return savedTargets[key]??(key===keyFor(previous)?previous:undefined);
    }

    function showHardware(error) {
      const modes=selected && targetModes(selected);
      const support=processor && available(selected,processor);
      const analysisOnly=rig.request==="offline" || !!processor && !(modes.launch || modes.attach);
      const links=linkChoices();
      const active=links.find(l=>l.id===rig.debugInterface);
      if(!error && selected && rig.probe && !scanning && !analysisOnly && !active && !scanError)
        error=pxText.error("探针与目标没有匹配的调试接口");
      const msg = {type:"preview",vendor,kind,hasChips:!!models?.chip.length,hasBoards:!!models?.board.length, devices, scanning, scanError, files:liveFiles(), loading:scanning,
        state:{...rig,version:++version}, error:error?.message,diagnostic:error?.diagnostic,analysisOnly,modes,
        selected:selected && {board:selected.board,name:selected.name,vendor:selected.vendor,chip:selected.chip,
          support,part:selected.part,isa:processor.name??processor.isa,shared:sharing(selected),
          links,clocks:active?.clocks??[],
          cores:selected.cores.map(c=>({id:c.id,label:c.label,attached:inUse(selected,c),
            enabled:analysisOnly || available(selected,c)[rig.request] && !inUse(selected,c)})),
          launchHint:selected.launchHint}};
      if (bound) {
        msg.image = bound.preview;
        msg.imagePath = bound.elfPath;
        const {ranges, placements, memoryMap, bytes} = bound.plan;
        if(bound.plan.loadIssue){
          msg.memoryMap=memoryMap;
          msg.warning=pxText("仅加载符号，ELF 的装载范围与目标内存映射不匹配。");
        }
        else msg.plan = {ranges, placements, memoryMap, bytes};
        if(rig.request==="launch" && !analysisOnly){
          msg.plan.resetStage=resetStage(processor,bound.plan);
          msg.plan.canConnectUnderReset=supportsResetConnect(processor);
          msg.stops=bound.bindingInfo.stops;
          msg.stopLabels=Object.fromEntries(msg.stops.filter(name=>name.startsWith("_Z") || name.startsWith("__Z"))
            .map(name=>[name,demangleCppSymbol(name)]));
        }
        const prior=remembered(bound);
        if(prior)msg.state.saved=true;
      }else if(rig.board){
        // Keep the currently selected board visible before choosing a file
        // and when a file cannot fit. Never recycle the last ELF's ranges.
        msg.memoryMap=boardMemoryMap(rig.board,rig.coreId).memoryMap;
      }
      send(msg);
    }

    // Resolve controls against this build only. Addresses never come from the webview.
    let loading,watcher;
    async function inspectHardware(expected, confirming = false) {
      watcher?.dispose();
      loading?.abort();
      const token=loading=new AbortController();
      const rev=revision;
      const stale=()=>token.signal.aborted || lifetime.signal.aborted || rev!==revision;
      const previous=bound;
      if(!expected || confirming)bound=null;
      try {
        if(processor && inUse(selected,processor))throw pxText.error("此核已在调试，请在调用堆栈中选择对应会话");
        if(!rig.imageKey || !rig.board)return showHardware();
        const uri = Uri.parse(rig.imageKey, true);
        if (uri.scheme !== "file") throw pxText.error("真机调试需要本地 ELF 文件");
        if(!confirming)watcher=require("./elf-watch.cjs").watchElf(uri.fsPath,async()=>{
          if(!stale() && live && !submitting && !scanning && rig.imageKey===uri.toString())
            await inspectHardware(bound?.fingerprint);
        },err=>showHardware(err));
        // Reuse the preview when the underlying file has not changed.
        if(confirming && previous && expected===previous.fingerprint){
          const bytes=await require("node:fs/promises").readFile(uri.fsPath,{signal:token.signal});
          if(stale())return;
          if(fingerprint(bytes)===expected){bound=previous;return true}
        }
        const {image}=await require("./elf-worker.cjs").load({mode:"preview",file:uri.fsPath,
          board:rig.board,core:rig.coreId,request:rig.request},token.signal);
        if(stale())return;
        const {stopAt, stops} = image.bindingInfo;
        const prior=remembered(image);
        const savedStop=(confirming || expected?rig:prior)?.stopAt;
        rig.stopAt = savedStop === "" || stops.includes(savedStop) ? savedStop : stopAt;
        if(rig.request==="launch" && supportsResetConnect(processor)){
          if(!confirming && !expected)rig.connectUnderReset=options.connectUnderReset ??
            (prior?.connectUnderReset===true);
        }else delete rig.connectUnderReset;
        bound = image;
        if (confirming) return true;
        showHardware();
      } catch (err) {
        if(!stale()){bound=null;showHardware(err)}
      }
    }

    async function identifySelection(){
      if(!rig.probe || rig.request==="offline")return;
      const device=devices.find(p=>p.supported && p.serial===rig.probe);
      if(!device || device.firmware)return;
      const serial=device.serial;
      const firmware=serial===connected?.probe.address?connected.probe.firmware:
        await require("./hardware.cjs").firmwareInfo(serial).catch(error=>{
          if(rig.probe===serial && devices.includes(device))scanError=error.message;
        });
      // The user can select another probe or refresh while USB is enumerating.
      if(firmware && devices.includes(device) && !lifetime.signal.aborted)
        Object.assign(device,probeInfo(serial,device.product,firmware));
    }

    async function discover() {
      const token = ++revision;
      const preferred = rig.probe ?? options.probe ?? previous.probe;
      const expected = bound?.fingerprint;
      picked = bound = null;
      devices = [];
      rig.probe = undefined;
      scanning = true;
      scanError = "";
      showHardware();
      const [found, workspaceFiles] = await Promise.allSettled([require("./hardware.cjs").discover(context), findFiles()]);
      if (token !== revision) return;
      files.clear();
      if (workspaceFiles.status === "fulfilled") workspaceFiles.value.forEach(addFile);
      else scanError = workspaceFiles.reason.message;
      const local=liveFiles();
      workspaceImage=local.length===1?local[0].uri:undefined;
      if(rig.request!=="attach" || previous.elfPath || !previous.board)rig.imageKey ??= workspaceImage;
      if(rig.imageKey)addFile(Uri.parse(rig.imageKey));
      if (found.status === "fulfilled") {
        devices = found.value.map(p => {
          const info=probeInfo(p.serial,p.product);
          const duplicate=found.value.some(other=>other!==p && other.serial===p.serial);
          const busy=p.busy && p.serial!==connected?.probe.address;
          return {...p,...info,busy,ob:info?.type==="ob",duplicate,supported:!!info && !busy && !duplicate};
        });
        const available = devices.filter(p=>p.supported);
        const selected=available.find(p=>p.serial===preferred);
        rig.probe=selected?.serial ?? (!preferred && available.length===1?available[0].serial:undefined);
        if(preferred && !selected)scanError=pxText.message("未找到之前选择的 {0}，请重新选择探针",preferred);
      } else {
        scanError = found.reason.message;
      }
      await identifySelection();
      if(token!==revision)return;
      scanning = false;
      syncLink();
      if(sharing(selected))selectBoard(selected,connected.clockMHz,rig.coreId);
      return inspectHardware(expected);
    }

    async function editHardware(msg) {
      if (msg.type === "refresh") return discover();
      if (scanning) return;
      if (msg.type === "image" && (files.has(msg.value) || msg.value==="" && rig.request==="attach")) {
        rig.imageKey = msg.value;
        return inspectHardware();
      }
      if(msg.type==="vendor" || msg.type==="model"){
        const token=version;
        const vendors=msg.type==="vendor";
        const items=vendors?targetVendors().map(label=>({label,id:label})):models?.[kind];
        if(!items?.length)return;
        const choice=await window.showQuickPick(items,{matchOnDescription:true,
          placeHolder:vendors?pxText("选择厂商"):kind==="chip"?pxText("选择芯片"):pxText("选择开发板")});
        if(!choice || !live || token!==version)return;
        msg={type:msg.type,value:choice.id};
      }
      if(msg.type==="vendor" || msg.type==="targetKind"){
        const value=msg.type==="vendor"?msg.value:vendor;
        const type=msg.type==="targetKind"?msg.value:undefined;
        clearBoard();
        browseVendor(value,type);
        return inspectHardware();
      }
      if(msg.type==="model"){
        const choice=findTarget(msg.value);
        if(!choice || !models?.[kind]?.some(row=>row.id===choice.board))return;
        const type=kind;
        selectBoard(choice,rig.clockMHz);
        kind=type;
        return inspectHardware();
      }
      if(msg.type==="catalog"){
        const token=version;
        const recent=[...new Set(Object.values(savedTargets).reverse().map(c=>c.board))].map(id=>findTarget(id)).filter(Boolean);
        const choice=await pickTarget(window,recent.length?recent:boards,lifetime.signal);
        if(!choice || !live || version!==token)return;
        selectBoard(choice,rig.clockMHz,choice.board===rig.board?rig.coreId:undefined);
        return inspectHardware();
      }
      if(msg.type==="probe" && devices.some(p=>p.supported && p.serial===msg.value)){
        if(rig.probe!==msg.value){
          const switching=!!rig.probe || !!scanError;
          rig.probe=msg.value;
          scanError="";
          const last=Object.values(savedTargets).reverse().find(c=>c.probe===rig.probe);
          rig.request=requestFor(last);
          rig.debugInterface=options.debugInterface??last?.debugInterface;
          const device=last && findTarget(last.board);
          if(device || switching){
            clearBoard();
            const previousBoard=options.board?target:device;
            if(previousBoard)selectBoard(previousBoard,options.clockMHz??last?.clockMHz,explicitCore??last?.coreId??last?.hart);
            const file=options.elfPath??(previousBoard===device?last?.elfPath:undefined);
            rig.imageKey=options.imageUri??(file?Uri.file(file).toString():workspaceImage);
            if(rig.imageKey)addFile(Uri.parse(rig.imageKey));
          }
          await identifySelection();
          if(rig.probe!==msg.value || scanning || lifetime.signal.aborted)return;
          syncLink();
          return inspectHardware();
        }
      }
      if(msg.type==="core" && selected){
        if(!selected.cores.some(c=>c.id===msg.value))return;
        selectBoard(selected,rig.clockMHz,msg.value);
        return inspectHardware();
      }
      if(msg.type==="request" && ["launch","attach","offline"].includes(msg.value)){
        rig.request=chosenRequest=msg.value;
        if(selected)selectBoard(selected,rig.clockMHz,rig.coreId);
        return inspectHardware();
      }
      if (msg.type === "remember") rig.remember = !!msg.value;
      if(selected && !sharing(selected) && (msg.type==="debugInterface" || msg.type==="clock")){
        const links=linkChoices();
        if(msg.type==="debugInterface" && links.some(l=>l.id===msg.value)){
          rig.debugInterface=msg.value;
          syncLink();
        }
        if(msg.type==="clock" && links.find(l=>l.id===rig.debugInterface)?.clocks.includes(+msg.value))
          rig.clockMHz=+msg.value;
        return showHardware();
      }
      const bare=rig.request==="attach" && !rig.imageKey && processor && !inUse(selected,processor);
      if (!bound && !bare) return inspectHardware();
      const stops=bound?.bindingInfo.stops??[];
      if(msg.type==="connectUnderReset" && rig.request==="launch" && supportsResetConnect(processor))
        rig.connectUnderReset=msg.value===true;
      if (msg.type === "stopAt" && (msg.value === "" || stops.includes(msg.value))) rig.stopAt = msg.value;
      if (msg.type === "start" && selected && msg.version === version && msg.key === rig.imageKey &&
          msg.profile === rig.profile && msg.probe === rig.probe && msg.request === rig.request) {
        const supported=available(selected,processor);
        const offline=rig.request==="offline" || !supported.launch && !supported.attach;
        if(!offline && (!rig.probe || !supported[rig.request] || !linkChoices().some(l=>l.id===rig.debugInterface && l.clocks.includes(rig.clockMHz))))return;
        if(!bound && offline)return;
        if(bound && !await inspectHardware(bound.fingerprint,true))return;
        if(msg.version!==version || msg.probe!==rig.probe || lifetime.signal.aborted)return;
        submitting=true;
        if(offline){
          settled={request:"offline",imageUri:rig.imageKey,board:rig.board,coreId:rig.coreId,
            imageFingerprint:bound.fingerprint};
          return panel.dispose();
        }
        const {imageKey,remember,chip,...choice}=rig;
        // Preserve the existing launch.json shape for configurations with a Hart.
        if(processor.hart!=null)delete choice.coreId;
        if(bound){
          choice.elfPath=bound.elfPath;
          choice.imageFingerprint=bound.fingerprint;
        }else delete choice.stopAt;
        if(!choice.hart)delete choice.hart;
        const key=keyFor(choice);
        delete savedTargets[key];
        if(remember)savedTargets[key]=choice;
        else for(const id in savedTargets)if(savedTargets[id].probe===choice.probe)delete savedTargets[id];
        const hardwareBindings=Object.fromEntries(Object.entries(savedTargets).map(([id,c])=>[id,persist(c)]));
        await context.workspaceState.update(preference,{...saved,hardware:remember?persist(choice):{remember:false},hardwareBindings});
        // A firmware update can change the model. Do not persist this reading.
        const firmware=devices.find(p=>p.serial===rig.probe)?.firmware;
        settled = {...choice,...(!remember && {remember:false}),...(firmware && {probeFirmware:firmware})};
        return panel.dispose();
      }
      showHardware();
    }

    const findFiles=()=>workspaceImages(workspace);
    async function scan() {
      const found = await findFiles();
      if (live) return;
      files.clear();
      if (state.custom) addFile(Uri.parse(state.imageKey));
      found.forEach(addFile);
      send({type:"files", files:directory()});
    }

    async function preview(automatic = false) {
      const token = ++revision;
      const key = state.imageKey;
      picked = null;
      try {
        let image;
        if (state.custom) {
          addFile(Uri.parse(key));
          send({type:"preview", state:state.state(), files:directory(), loading:true});
          image = await loadImage(key);
        } else {
          const id = key.slice(5);
          if (!fixtures.has(id)) fixtures.set(id,example(id));
          image = fixtures.get(id);
        }
        if (token !== revision) return;
        if (automatic) state.useWithCore(suggestedProfile(image, state.id));
        const checked = state.inspect(image);
        if (!checked.error) picked = image;
        send({type:"preview", state:state.state(), files:directory(), scanError, ...checked});
      } catch (err) {
        if (token === revision) send({type:"preview", state:state.state(), files:directory(), error:err.message,diagnostic:err.diagnostic});
      }
    }

    async function receive(msg) {
      if(msg.type==="theme")return require("vscode").commands.executeCommand("probex.theme");
      if(msg.type==="language")return require("vscode").commands.executeCommand("probex.language",msg.value);
      if (submitting) return;
      if (msg.type === "cancel") return panel.dispose();
      if (msg.type === "ready") {
        send({type:"init",probes,profiles:metadata,workspace:workspace.name,allowHardware,allowDemo});
        if (live) return discover();
        scan().catch(()=>{});
        return preview(options.imageUri && !options.profile);
      }
      if (msg.type === "mode" && allowHardware && allowDemo) {
        live = msg.value === "hardware";
        if (live) return discover();
        scanError = "";
        scan().catch(()=>{});
        return preview(state.custom && !options.profile);
      }
      if (msg.type === "browse") {
        const token = revision;
        const [uri] = await window.showOpenDialog({title:pxText("选择 ELF 文件"),canSelectMany:false,
          filters:{[pxText("ELF 可执行文件")]:["elf","axf","out"],[pxText("所有文件")]:["*"]}});
        if (!uri || token !== revision) return;
        addFile(uri);
        msg = {type:"image",value:uri.toString()};
      }
      if (live) return editHardware(msg);
      if (msg.type === "refresh") {
        await scan();
        if (live) return;
        send({type:"scanned"});
        return preview();
      }
      if (msg.type === "start") {
        if (!picked || msg.key !== state.imageKey || msg.profile !== state.id) return preview();
        submitting = true;
        const result = state.confirm(picked);
        await context.workspaceState.update(preference, result.saved);
        settled = result.choice;
        return panel.dispose();
      }
      if (msg.type === "image" && !files.has(msg.value) && !Object.keys(profiles).some(k=>msg.value === "demo:"+k)) return;
      state.edit(msg);
      if (["request","remember","clock"].includes(msg.type)) return send({ type:"update",state:state.state() });
      return preview();
    }

    const sub = web.onDidReceiveMessage(msg => receive(msg).catch(err => {
      submitting = false;
      send({type:"failure", error:err.message,diagnostic:err.diagnostic});
    }));
    panel.onDidDispose(() => {
      lifetime.abort();
      sub.dispose();
      watcher?.dispose();
      loading?.abort();
      revision++;
      if (active?.panel === panel) active = null;
      done(settled);
    });
    web.html = `<!doctype html><html ${language.attributes()}><head>
      <meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${web.cspSource}; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="${src("native/setup.css")}">
      <link rel="stylesheet" href="${src("native/theme.css")}">
      <script defer nonce="${nonce}" src="${src("native/theme.js")}"></script>
      <script defer nonce="${nonce}" src="${src("prototype/messages.en.js")}"></script>
      <script defer nonce="${nonce}" src="${src("prototype/i18n.js")}"></script>
      <script defer nonce="${nonce}" src="${src("prototype/icons.js")}"></script>
      <script defer nonce="${nonce}" src="${src("native/segment-view.js")}"></script>
      <script defer nonce="${nonce}" src="${src("native/setup.js")}"></script>
    </head><body ${themeAttribute} data-logo="${src("native/probex-icon.png")}"><main id="setup" aria-label="${pxText("ProbeX 调试配置")}"></main></body></html>`;
    return promise;
  }
  return {open,reselect:request=>active?.request(request),dispose:()=>active?.panel.dispose()};
}

module.exports = {describe,createSetup, workspaceImages, loadImage, fingerprint, Binding, suggestedProfile};
