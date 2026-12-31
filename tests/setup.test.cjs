const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const vm = require("node:vm");
const { Binding, suggestedProfile, fingerprint } = require("../native/setup.cjs");
const { example, hardwareImage } = require("../native/targets.cjs");
const hardwareElf=require.resolve("../hpm5151-demo/hpm5151.elf");

const image = id => fs.readFileSync(path.join(__dirname, "../fixtures", id + ".elf"));

test("探针切换时保存核、时钟和镜像草稿，OB 只提供 RISC-V", () => {
  const b = new Binding();
  assert.equal(b.id, "cm4");
  b.edit({type:"profile", value:"cm0plus"});
  b.edit({type:"clock", value:25});
  b.edit({type:"probe", value:"ob"});
  assert.equal(b.id, "hpm5151");
  assert.equal(b.imageKey, "demo:hpm5151");
  assert.equal(b.clockMHz, 10);
  b.edit({type:"profile", value:"cm4"});
  b.edit({type:"clock", value:30});
  assert.equal(b.id, "hpm5151");
  assert.equal(b.clockMHz, 10);
  b.edit({type:"probe", value:"lite"});
  assert.equal(b.probe.type, "ob");
  b.edit({type:"probe", value:"plus"});
  assert.equal(b.id, "cm0plus");
  assert.equal(b.clockMHz, 25);
  assert.equal(b.imageKey, "demo:cm0plus");
});

test("同架构错误示例与跨架构冲突可以按目标或镜像一键修复", () => {
  const b = new Binding();
  b.edit({type:"image",value:"demo:cm0plus"});
  assert.throws(()=>b.confirm(example("cm0plus")), /目标核/);
  b.edit({type:"match"});
  assert.equal(b.imageKey,"demo:cm4");
  b.edit({type:"probe",value:"ob"});
  b.edit({type:"image",value:"demo:cm4"});
  const info = b.inspect(example("cm4"));
  assert.match(info.error,/RV32/);
  b.edit({type:"switch",value:info.suggestion});
  assert.equal(b.probe.type,"plus");
  assert.equal(b.id,"cm4");
  assert.equal(b.confirm(example("cm4")).choice.imageFingerprint, fingerprint(image("cm4")));
});

test("按探针地址和核保存已确认绑定，切掉记忆只清除选中核", () => {
  const imageUri = "file:///workspace/build/arm.elf";
  let b = new Binding({}, {imageUri, probe:"eth", profile:"cm4", request:"attach", clockMHz:25});
  const {choice,saved} = b.confirm(example("cm4"));
  assert.equal(choice.imageUri,imageUri);
  b = new Binding(saved);
  assert.equal(b.imageKey,imageUri);
  assert.equal(b.request,"attach");
  assert.equal(b.probe.type,"eth");
  assert.equal(b.clockMHz,25);
  assert.equal(b.inspect({...example("cm4"),fingerprint:"different"}).changed,true);
  b.edit({type:"profile",value:"cm0plus"});
  const withSecond = b.confirm(example("cm0plus")).saved;
  assert.equal(Object.keys(withSecond.bindings).length,2);
  b = new Binding(withSecond);
  b.edit({type:"remember",value:false});
  const reverted = b.confirm(example("cm0plus")).saved;
  assert.equal(Object.keys(reverted.bindings).length,1);
  assert.equal(reverted.bindings[b.key],undefined);
  assert.equal(new Binding(reverted,{probe:"eth",profile:"cm4"}).imageKey,imageUri);
});

test("自动匹配使用真实 ELF 架构、入口指令与指纹，忽略文件名", () => {
  for(const id of ["cm4","cm0plus","hpm5151"]){
    const elf = {...example(id),name:"unrelated.axf"};
    assert.equal(suggestedProfile(elf),id);
    const b = new Binding({}, {profile:id,imageUri:"file:///temp/unrelated.axf"});
    const info = b.inspect(elf);
    assert(!info.error);
    assert.equal(info.image.fingerprint, fingerprint(image(id)));
    assert.equal(parseInt(info.image.rows[0].address,16),elf.codeEntry);
    assert.equal(info.image.rows[0].mnemonic, id==="hpm5151"?"c.addi":"push");
  }
});

function setupHarness(discover, files = [], browse, firmwareInfo=async serial=>({serial,profileId:0,capabilities:{frequencies_hz:[2000000,5000000,10000000]}})) {
  const filename = require.resolve("../native/setup.cjs");
  const localRequire = createRequire(filename);
  const messages = [];
  let callback, dispose, release, saved, pick;
  const uri = value => {
    const path = value.replace(/^file:\/\//, "");
    return {path, fsPath:path, scheme:"file", toString:()=>"file://"+path};
  };
  const panel = {
    onDidDispose:fn=>{dispose=fn;}, dispose:()=>dispose(), reveal(){},
    webview:{
      asWebviewUri: p=>p, postMessage:msg=>messages.push(msg),
      onDidReceiveMessage(fn) { callback=fn; return {dispose(){}}; }
    }
  };
  const vscode = {
    ExtensionMode:{Development:2},
    Uri:{joinPath:(r,...parts)=>({fsPath:path.join(__dirname,"..",...parts)}),parse:uri,file:uri}, ViewColumn:{One:1},
    window:{ showQuickPick:async items=>items.find(i=>i.id===pick),createWebviewPanel:()=>panel,showOpenDialog:async()=>browse?[uri(browse)]:[] },
    workspace:{
      name:"motor-control",asRelativePath:u=>u.path,
      findFiles:async()=>files.map(uri),
      fs:{
        stat:async()=>({size:5100}),
        readFile:async u=>u.path.endsWith("/old.elf") ? new Promise(resolve=>{release=resolve;}) : image("hpm5151")
      }
    }
  };
  const mod = {};
  vm.runInNewContext(fs.readFileSync(filename,"utf8"), {
    AbortController,require:name=>name==="vscode"?vscode:name==="./hardware.cjs"?{discover,firmwareInfo}:localRequire(name),module:mod
  });
  const setup = mod.exports.createSetup({extensionMode:vscode.ExtensionMode.Development,workspaceState:{get:()=>saved,update:async(_,data)=>{saved=data;}}});
  return {setup,messages,callback:async msg=>{
    if(msg.type!=="board")return callback(msg);
    pick="HPMicro";
    await callback({type:"vendor"});
    await callback({type:"targetKind",value:"board"});
    pick=msg.value;
    return callback({type:"model"});
  },release:data=>release(data),saved:()=>saved,
    last:()=>messages.findLast(m=>m.type==="preview")};
}

test("工作区选择器处理重入、用户取消、异步回执乱序与镜像启动", async () => {
  const {setup,messages,callback,release,saved} = setupHarness(undefined,["/old.elf","/new.elf"]);
  const cancelled = setup.open();
  assert.equal(await setup.open(),undefined);
  await callback({type:"cancel"});
  assert.equal(await cancelled,undefined);
  assert.equal(saved(),undefined);
  const answer = setup.open({imageUri:"file:///new.elf",hardware:false});
  await callback({type:"ready"});
  assert.equal(messages.at(-1).state.profile,"hpm5151");
  const pending = callback({type:"image",value:"file:///old.elf"});
  await callback({type:"image",value:"file:///new.elf"});
  release(image("cm4"));
  await pending;
  assert.equal(messages.at(-1).image.name,"new.elf");
  await callback({type:"start",profile:"hpm5151",key:"file:///new.elf"});
  const choice = await answer;
  assert.equal(choice.imageUri,"file:///new.elf");
  assert.equal(choice.imageFingerprint,fingerprint(image("hpm5151")));
  assert.equal(Object.keys(saved().bindings).length,1);
});

const device = serial => ({serial,type:serial,address:serial,name:"ProbeX",handle:"001:101"});
function startMessage({state}) {
  return {type:"start",key:state.imageKey,profile:state.profile,probe:state.probe,
    request:state.request,version:state.version};
}

function assertPendingBoard(preview, chip) {
  assert.equal(preview.state.board,undefined);
  assert.equal(preview.state.chip,chip);
  assert.equal(preview.state.profile,undefined);
  assert.equal(preview.image,undefined);
  assert.equal(preview.plan,undefined);
  assert.equal(preview.error,undefined);
}

test("空工作区不绑定示例程序，手动选择 ELF 后刷新仍拒绝旧探针和旧请求", async () => {
  let list = ["PX-1", "PXOB-A", "PXOB-B"];
  const {setup,callback,last,saved} = setupHarness(async()=>list.map(device),[],hardwareElf);
  const pending = setup.open();
  await callback({type:"ready"});
  assertPendingBoard(last());
  assert.equal(last().state.probe,undefined);
  assert.equal(last().state.imageKey,undefined);
  assert.equal(last().files.length,0);
  await callback({type:"start"});
  assert.equal(saved(),undefined);
  await callback({type:"browse"});
  assert.equal(last().state.imageKey,"file://"+hardwareElf);
  assertPendingBoard(last());
  await callback({type:"probe",value:"PXOB-A"});
  assertPendingBoard(last());
  await callback({type:"board",value:"hpm5100evk"});
  const initial = last();
  assert.equal(initial.state.chip,"HPM5151");
  assert.equal(initial.state.profile,"hpm5151");
  assert.equal(initial.state.probe,"PXOB-A");
  assert.equal(initial.devices[0].supported,false);
  assert.equal(initial.state.request,"attach");
  assert.equal(initial.image.entry,"0x00030000");
  assert.equal(initial.imagePath,hardwareElf);
  assert.equal(initial.image.fingerprint,fingerprint(fs.readFileSync(hardwareElf)));
  assert.notEqual(initial.image.fingerprint,fingerprint(image("hpm5151")));
  await callback({type:"probe",value:"PXOB-B"});
  assert.equal(last().state.probe,"PXOB-B");
  assertPendingBoard(last());
  assert.equal(last().state.imageKey,undefined);
  await callback({type:"probe",value:"PX-1"});
  assert.equal(last().state.probe,"PXOB-B");
  await callback({type:"board",value:"hpm5100evk"});
  await callback({type:"browse"});
  await callback({type:"request",value:"attach"});
  await callback({...startMessage(last()),request:"launch"});
  assert.equal(saved(),undefined);
  list = ["PXOB-B"];
  await callback({type:"refresh"});
  await callback({...startMessage(last()),probe:initial.state.probe});
  assert.equal(saved(),undefined);
  await callback(startMessage(last()));
  const choice = await pending;
  assert.equal(choice.probeFirmware.serial,"PXOB-B");
  assert.deepEqual({...choice},{debugInterface:"jtag",probeFirmware:choice.probeFirmware,profile:"hpm5151",probe:"PXOB-B",clockMHz:10,
    board:"hpm5100evk",elfPath:hardwareElf,stopAt:initial.state.stopAt,
    hardware:true,request:"attach",imageFingerprint:initial.image.fingerprint});
  assert.equal(saved().hardware.probe,"PXOB-B");
  const override = setup.open({board:"hpm5300evk"});
  await callback({type:"ready"});
  assert.equal(last().state.board,"hpm5300evk");
  assert.equal(last().state.chip,"HPM5361");
  assert.equal(last().state.imageKey,undefined);
  assert.equal(last().image,undefined);
  await callback({type:"cancel"});
  await override;
  const reopened = setup.open({request:"launch"});
  list = ["PXOB-A","PXOB-B"];
  await callback({type:"ready"});
  assert.equal(last().state.probe,"PXOB-B");
  assert.equal(last().state.board,"hpm5100evk");
  assert.equal(last().state.chip,"HPM5151");
  assert.equal(last().state.profile,"hpm5151");
  assert.equal(last().state.saved,true);
  await callback({type:"remember",value:false});
  await callback(startMessage(last()));
  const transient = await reopened;
  assert.equal(transient.request,"launch");
  assert.equal(transient.remember,false);
  assert.equal(saved().hardware.probe,undefined);
  const forgotten = setup.open();
  await callback({type:"ready"});
  assertPendingBoard(last());
  assert.equal(last().state.probe,undefined);
  await callback({type:"cancel"});
  await forgotten;
});

const ram = path.join(__dirname,"../hpm5151-project/ram.elf");
const flash = path.join(__dirname,"../hpm5151-project/flash_xip.elf");
const discoverOB = async()=>[device("PXOB-A")];

test("多支不同型号探针不偏好 OB，只有一支时也不会从探针或 ELF 推测板型",async()=>{
  let list=["PXLITE-A","PXOB-B"];
  const {setup,callback,last}=setupHarness(async()=>list.map(device),[ram]);
  const pending=setup.open();
  await callback({type:"ready"});
  assert.equal(last().state.probe,undefined);
  assertPendingBoard(last());
  list=["PXLITE-A"];
  await callback({type:"refresh"});
  assert.equal(last().state.probe,"PXLITE-A");
  assertPendingBoard(last());
  await callback({type:"cancel"});
  await pending;
});

test("工作区有多个 ELF 时等待明确选择，之后记住选定的镜像",async()=>{
  const {setup,callback,last,saved}=setupHarness(discoverOB,[ram,flash]);
  const pending=setup.open({board:"hpm5100evk"});
  await callback({type:"ready"});
  assert.equal(last().files.length,2);
  assert.equal(last().image,undefined);
  assert.equal(last().state.imageKey,undefined);
  await callback({type:"start"});
  assert.equal(saved(),undefined);
  await callback({type:"image",value:"file://"+flash});
  await callback(startMessage(last()));
  assert.equal((await pending).elfPath,flash);
  const reopened=setup.open();
  await callback({type:"ready"});
  assert.equal(last().imagePath,flash);
  await callback({type:"cancel"});
  await reopened;
});

test("配置页仅绑定镜像和停点，不传递 RTT 控制块或采样候选变量", async () => {
  const {setup,callback,last,saved} = setupHarness(discoverOB,[ram],flash);
  const pending = setup.open({board:"hpm5100evk",request:"launch"});
  await callback({type:"ready"});
  const initial = last();
  assert.deepEqual([...new Set(initial.plan.ranges.map(r=>r.type))],["ram"]);
  assert.equal(initial.imagePath,ram);
  assert.equal(initial.state.board,"hpm5100evk");
  assert.equal(initial.state.stopAt,"main");
  assert.ok(initial.stops.includes("main"));
  await callback({type:"browse"});
  const xip = last();
  assert.deepEqual([...new Set(xip.plan.ranges.map(r=>r.type))],["flash"]);
  assert.equal(xip.imagePath,flash);
  assert.ok(xip.plan.ranges.every(r=>r.start >= 0x80000000 && r.end > r.start));
  assert.equal(xip.plan.segments,undefined);
  assert.ok(xip.stops.includes("sample_tick"));
  for(const preview of [initial,xip]){
    assert.equal(preview.signals,undefined);
    assert.equal(preview.state.samples,undefined);
    assert.doesNotMatch(JSON.stringify(preview),/rttAddress|sampleCandidates|_SEGGER_RTT|ram_count|xip_count/);
  }
  await callback(startMessage(initial));
  assert.equal(saved(),undefined);
  // Delayed messages from the old setup UI cannot set channels on the target.
  await callback({type:"sample0",value:"xip_gate"});
  await callback({type:"sample1",value:"xip_count"});
  assert.equal(last().state.samples,undefined);
  await callback({type:"stopAt",value:"sample_tick"});
  await callback({type:"stopAt",value:"absent_symbol"});
  await callback({type:"clock",value:"5"});
  await callback(startMessage(xip));
  assert.equal(saved(),undefined);
  await callback(startMessage(last()));
  const choice = await pending;
  assert.equal(choice.elfPath,flash);
  assert.equal(choice.stopAt,"sample_tick");
  assert.equal(choice.clockMHz,5);
  assert.equal(choice.samples,undefined);
  assert.equal(saved().hardware.samples,undefined);
  // Simulate an existing workspace upgraded from a version with preselection.
  saved().hardware.samples=["xip_gate","xip_count"];
  const reopened = setup.open();
  await callback({type:"ready"});
  assert.equal(last().imagePath,flash);
  assert.equal(last().state.stopAt,"sample_tick");
  assert.equal(last().state.samples,undefined);
  await callback({type:"image",value:"file://"+ram});
  assert.deepEqual([...new Set(last().plan.ranges.map(r=>r.type))],["ram"]);
  assert.equal(last().state.samples,undefined);
  await callback({type:"stopAt",value:""});
  await callback(startMessage(last()));
  const next = await reopened;
  assert.equal(next.stopAt,"");
  assert.equal(next.samples,undefined);
});

test("右键选择本地 ELF 优先，错误架构阻止下载，改选兼容镜像可恢复", async () => {
  const bad = path.join(__dirname,"../fixtures/cm4.elf");
  const {setup,callback,last,saved} = setupHarness(discoverOB,[flash]);
  const pending = setup.open({imageUri:"file://"+bad,board:"hpm5100evk"});
  await callback({type:"ready"});
  assert.ok(last().error);
  assert.equal(last().image,undefined);
  assert.equal(last().state.imageKey,"file://"+bad);
  await callback({type:"start"});
  assert.equal(saved(),undefined);
  await callback({type:"image",value:"file://"+flash});
  assert.deepEqual([...new Set(last().plan.ranges.map(r=>r.type))],["flash"]);
  await callback({type:"request",value:"attach"});
  await callback(startMessage(last()));
  assert.equal((await pending).request,"attach");
});

test("同一路径重新链接为 Flash 后一次启动自动加载新布局", async t => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(),"probex-bind-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const elf = path.join(root,"board build.axf");
  fs.copyFileSync(ram,elf);
  const {setup,callback,last,saved} = setupHarness(discoverOB,[elf]);
  const pending = setup.open({board:"hpm5100evk",request:"launch"});
  await callback({type:"ready"});
  const initial = last();
  assert.deepEqual([...new Set(initial.plan.ranges.map(r=>r.type))],["ram"]);
  const ramRtt=hardwareImage(elf,"hpm5100evk").bindingInfo.rttAddress;
  fs.copyFileSync(flash,elf);
  await callback(startMessage(initial));
  assert.equal(saved().hardware.elfPath,elf);
  assert.deepEqual([...new Set(hardwareImage(elf,"hpm5100evk").plan.ranges.map(r=>r.type))],["flash"]);
  assert.notEqual(hardwareImage(elf,"hpm5100evk").bindingInfo.rttAddress,ramRtt);
  assert.equal((await pending).imageFingerprint,fingerprint(fs.readFileSync(flash)));
});

test("缺少内置运行时保留真机绑定和诊断，旧扫描不得覆盖演示", async () => {
  let scan = async()=>{throw Error("此安装包缺少当前平台的内置 ProbeX 运行时")};
  const {setup,callback,last,saved} = setupHarness(()=>scan(),[ram]);
  const pending = setup.open({board:"hpm5100evk"});
  await callback({type:"ready"});
  assert.match(last().scanError,/内置 ProbeX 运行时/);
  assert.equal(last().state.hardware,true);
  assert.equal(last().state.probe,undefined);
  scan = async()=>[];
  await callback({type:"mode",value:"hardware"});
  assert.equal(last().state.hardware,true);
  assert.equal(last().state.probe,undefined);
  await callback(startMessage(last()));
  assert.equal(saved(),undefined);
  let resolve;
  scan = ()=>new Promise(done=>{resolve=done});
  const old = callback({type:"refresh"});
  assert.equal(last().scanning,true);
  await callback({type:"mode",value:"demo"});
  resolve([device("PXOB-LATE")]);
  await old;
  assert.equal(last().state.probe,"plus");
  await callback(startMessage(last()));
  assert.equal((await pending).hardware,undefined);
});

test("切换芯片和开发板按 Insight 板级内存图重新规划，并区分分析和真机能力",async()=>{
  const {setup,callback,last,messages,saved}=setupHarness(discoverOB,[ram]);
  const pending=setup.open();
  await callback({type:"ready"});
  assert.equal(messages.find(m=>m.type==="init").boards,undefined);
  assert.equal(last().state.probe,"PXOB-A");
  assert.equal(last().state.imageKey,"file://"+ram);
  assertPendingBoard(last());
  await callback({type:"board",value:"hpm5300evk"});
  assert.equal(last().state.board,"hpm5300evk");
  assert.equal(last().analysisOnly,false);
  const catalog=require("../native/plan.cjs").boards.filter(b=>b.provider==="hpm");
  assert(catalog.length>1);
  for(const board of catalog){
    assert.ok(board.part && board.isa && board.cores.length);
    assert(!Object.hasOwn(board,"verified"));
  }
  assert.equal(last().error,undefined);
  assert.match(last().warning,/仅加载符号/);
  await callback({type:"request",value:"launch"});
  assert.match(last().error,/运行地址/);
  await callback({type:"targetKind",value:"board"});
  assertPendingBoard(last());
  await callback({type:"start"});
  assert.equal(saved(),undefined);
  await callback({type:"board",value:"hpm6750evkmini"});
  assert.equal(last().state.board,"hpm6750evkmini");
  assert.equal(last().plan,undefined);
  assert.equal(last().memoryMap.find(r=>r.external).end,0x41000000);
  await callback({type:"board",value:"hpm5100evk"});
  assert.equal(last().state.board,"hpm5100evk");
  assert.equal(last().analysisOnly,false);
  assert.deepEqual([...new Set(last().plan.ranges.map(r=>r.type))],["ram"]);
  assert.equal(last().memoryMap,undefined);
  assert(!last().plan.memoryMap.some(r=>r.external));
  await callback({type:"cancel"});
  await pending;
});

test("同一 ELF 的时钟选项按探针独立保存，附加配置不传递停机函数列表",async()=>{
  const {setup,callback,last}=setupHarness(async()=>[device("PXLITE-012"),device("PXPRO-123")],[ram]);
  const first=setup.open({probe:"PXLITE-012",board:"hpm5100evk",request:"attach"});
  await callback({type:"ready"});
  assert.equal(last().stops,undefined);
  await callback({type:"clock",value:"2"});
  await callback(startMessage(last()));
  const original=await first;
  assert.equal(original.clockMHz,2);
  const second=setup.open({probe:"PXPRO-123",board:"hpm5100evk",request:"attach"});
  await callback({type:"ready"});
  assert.equal(last().state.probe,"PXPRO-123");
  assert.equal(last().state.clockMHz,10);
  assert.equal(last().stops,undefined);
  await callback({type:"clock",value:"5"});
  await callback(startMessage(last()));
  assert.equal((await second).clockMHz,5);
  const third=setup.open();
  await callback({type:"ready"});
  assert.equal(last().state.probe,"PXPRO-123");
  await callback({type:"probe",value:"PXLITE-012"});
  assert.equal(last().state.clockMHz,original.clockMHz);
  assert.equal(last().state.samples,undefined);
  await callback({type:"cancel"});
  await third;
});

test("双核目标可选择附加核，切换下载只使用启动核，旧确认无效",async()=>{
  const {setup,callback,last}=setupHarness(discoverOB,[ram]);
  const session=setup.open({request:"attach",board:"HPM6750EVK2",hart:1});
  await callback({type:"ready"});
  assert.equal(last().state.hart,1);
  assert.equal(last().state.board,"hpm6750evk2");
  assert.equal(last().state.chip,"HPM6750");
  assert.equal(last().state.profile,"hpm6750");
  await callback({type:"request",value:"launch"});
  assert.equal(last().state.hart,0);
  await callback({type:"core",value:"hart1"});
  assert.equal(last().state.hart,0);
  await callback({type:"request",value:"attach"});
  await callback({type:"core",value:"hart1"});
  assert.equal(last().state.hart,1);
  await callback({type:"board",value:"hpm5300evk"});
  assert.equal(last().state.hart,0);
  await callback({type:"cancel"});
  await session;
  assert.throws(()=>setup.open({board:"invalid"}),/开发板/);
  assert.throws(()=>setup.open({board:"hpm5300evk",hart:1,request:"attach"}),/Hart/);
});

test("拔出或重名的 USB 设备不会改绑另一支探针",async()=>{
  let list=["PXOB-A","PXOB-B","PXOB-B"];
  const {setup,callback,last}=setupHarness(async()=>list.map(device),[ram]);
  const pending=setup.open({probe:"PXOB-A"});
  await callback({type:"ready"});
  assert.equal(last().state.probe,"PXOB-A");
  assert.equal(last().devices.filter(p=>p.supported).length,1);
  list=["PXOB-B"];
  await callback({type:"refresh"});
  assert.equal(last().state.probe,undefined);
  await callback({type:"probe",value:"PXOB-B"});
  assert.equal(last().state.probe,"PXOB-B");
  await callback({type:"cancel"});
  await pending;
});

test("配置入口使用齿轮，选择连接、下载或离线时按钮图标跟随实际动作",async t=>{
  const commands=require("../package.json").contributes.commands;
  assert.equal(commands.find(c=>c.command==="probex.preview").icon,"$(settings-gear)");
  const title=commands.find(c=>c.command==="probex.bindElf").title;
  assert.equal(require("../package.nls.zh.json")[title.slice(1,-1)],"使用此 ELF 文件配置调试");
  const {setup,messages,callback}=setupHarness(async()=>[device("PXOB-TEST")],[ram]);
  const pending=setup.open();
  t.after(async()=>{await callback({type:"cancel"});await pending});
  await callback({type:"ready"});
  let receive;
  const root={addEventListener(){},querySelector(){return {}}};
  vm.runInNewContext(fs.readFileSync(require.resolve("../native/setup.js"),"utf8"),{
    probeXLocale:require("../prototype/i18n.js"),pxText:require("../prototype/i18n.js").text,
    SegmentView:require("../native/segment-view.js"),document:{body:{dataset:{}},getElementById:()=>root,addEventListener(){}},
    window:{addEventListener:(_,cb)=>{receive=cb}},
    icon:name=>"[icon="+name+"]",acquireVsCodeApi:()=>({postMessage(){}})
  });
  const display=()=>{
    for(const data of messages.splice(0))receive({data});
    assert.doesNotMatch(root.innerHTML,/id="sample[01]"|SEGGER RTT|采样与 RTT|选择采样变量|内置示例/);
    return root.innerHTML.match(/<button id="start"[^>]*>([^<]*)<\/button>/)[1];
  };
  display();
  assert.match(root.innerHTML,/<button id="start"[^>]*disabled/);
  assert.match(root.innerHTML,/id="vendor".*选择厂商/);
  assert.match(root.innerHTML,/id="model"/);
  assert.match(root.innerHTML,/<h2>ELF 文件<\/h2>/);
  assert.match(root.innerHTML,/aria-label="选择 ELF 文件"/);
  assert.doesNotMatch(root.innerHTML,/id="stopAt"|下载到 RAM|烧录 Flash|绑定|无法使用/);
  await callback({type:"targetKind",value:"board"});
  display();
  assert.match(root.innerHTML,/<button id="start"[^>]*disabled/);
  assert.match(root.innerHTML,/id="model"/);
  assert.doesNotMatch(root.innerHTML,/<option value="hpm5100evk"/);
  await callback({type:"board",value:"hpm5100evk"});
  assert.equal(display(),"[icon=Cable]仅附加");
  assert.doesNotMatch(root.innerHTML,/id="stopAt"|下载到 RAM/);
  await callback({type:"request",value:"launch"});
  assert.equal(display(),"[icon=Download]下载并调试");
  assert.match(root.innerHTML,/id="stopAt"/);
  await callback({type:"request",value:"attach"});
  assert.equal(display(),"[icon=Cable]仅附加");
  assert.match(root.innerHTML,/仅解析本地 ELF，不下载程序/);
  assert.doesNotMatch(root.innerHTML,/id="stopAt"/);
  await callback({type:"mode",value:"demo"});
  await callback({type:"request",value:"offline"});
  assert.equal(display(),"[icon=FileCode]打开反汇编");
  await callback({type:"request",value:"launch"});
  assert.equal(display(),"[icon=Play]启动模拟调试");
});

test("新连接默认仅附加，切换探针分别恢复连接方式，更换 ELF 或刷新不替用户切换方式",async()=>{
  const {setup,callback,last}=setupHarness(async()=>[device("PXOB-A"),device("PXOB-B")],[ram,flash]);
  const edit=(type,value)=>callback({type,value});
  for(const [probe,request] of [["PXOB-A","attach"],["PXOB-B","launch"]]){
    const done=setup.open({probe,board:"hpm5100evk"});
    await edit("ready");
    assert.equal(last().state.request,"attach");
    if(request==="launch")await edit("request","launch");
    for(const image of [flash,ram]){
      await edit("image","file://"+image);
      assert.equal(last().state.request,request);
      assert(last().plan.ranges.every(r=>r.type===(image===flash?"flash":"ram")));
    }
    await callback(startMessage(last()));
    assert.equal((await done).request,request);
  }
  const done=setup.open();
  await edit("ready");
  assert.equal(last().state.request,"launch");
  await edit("probe","PXOB-A");
  assert.equal(last().state.request,"attach");
  assert.equal(last().stops,undefined);
  await edit("probe","PXOB-B");
  assert.equal(last().state.request,"launch");
  await edit("request","attach");
  await edit("refresh");
  await edit("probe","PXOB-A");
  await edit("probe","PXOB-B");
  assert.equal(last().state.request,"attach");
  await edit("cancel"); await done;
  const forced=setup.open({request:"launch"});
  await edit("ready");
  await edit("probe","PXOB-A");
  assert.equal(last().state.request,"launch");
  await edit("cancel"); await forced;
});


test("配置页打开后切换到仅附加，旧的下载按钮和启动消息均失效",async()=>{
  const {setup,callback,last,saved}=setupHarness(discoverOB,[ram,flash]);
  const pending=setup.open({board:"hpm5100evk",request:"launch"});
  await callback({type:"ready"});
  await callback({type:"image",value:"file://"+ram});
  const launch=last();
  assert.equal(launch.state.request,"launch");
  assert.ok(launch.stops?.length);
  assert.equal(await setup.open({request:"attach"}),undefined);
  assert.equal(last().state.request,"attach");
  assert.equal(last().imagePath,ram);
  assert.equal(last().stops,undefined);
  await callback(startMessage(launch));
  assert.equal(saved(),undefined);
  await callback({type:"image",value:"file://"+flash});
  assert.deepEqual([...new Set(last().plan.ranges.map(r=>r.type))],["flash"]);
  assert.equal(last().state.request,"attach");
  await callback(startMessage(last()));
  assert.equal((await pending).request,"attach");
  const next=setup.open();
  await callback({type:"ready"});
  assert.equal(last().state.request,"attach");
  assert.equal(last().imagePath,flash);
  await callback({type:"cancel"});
  await next;
});

test("扫描探针期间再次从命令面板选择仅附加，以最后一次命令为准",async()=>{
  let finish;
  const {setup,callback,last}=setupHarness(()=>new Promise(resolve=>{finish=resolve}),[flash]);
  const pending=setup.open({board:"hpm5100evk",request:"launch"});
  const scanning=callback({type:"ready"});
  await setup.reselect("attach");
  assert.equal(last().state.request,"attach");
  finish([device("PXOB-A")]);
  await scanning;
  assert.equal(last().state.request,"attach");
  assert.deepEqual([...new Set(last().plan.ranges.map(r=>r.type))],["flash"]);
  await callback(startMessage(last()));
  assert.equal((await pending).request,"attach");
});


test("相同 USB 产品按所选探针的固件档案识别，配置中不保存上次型号",async()=>{
  const first="PXLITE-A",second="PXLITE-B",asked=[];
  const {setup,callback,last,saved}=setupHarness(async()=>[device(first),device(second)],[ram],undefined,async serial=>{
    asked.push(serial);
    return {serial,profileId:serial===first?3:6,version:"1.2.3",capabilities:{frequencies_hz:[10000000]}};
  });
  const pending=setup.open({request:"attach",board:"hpm5100evk"});
  await callback({type:"ready"});
  assert.deepEqual(asked,[]);
  await callback({type:"probe",value:first});
  assert.equal(last().devices[0].name,require("../native/insight-live.cjs").probeProfiles[3]);
  assert.equal(last().devices[1].firmware,undefined);
  await callback({type:"probe",value:second});
  assert.equal(last().devices[1].name,require("../native/insight-live.cjs").probeProfiles[6]);
  assert.deepEqual(asked,[first,second]);
  await callback(startMessage(last()));
  const choice=await pending;
  assert.equal(choice.probeFirmware.serial,second);
  assert.equal(choice.probeFirmware.profileId,6);
  assert(!JSON.stringify(saved()).includes("probeFirmware"));
});

test("探针能力不可用时保留 USB 名称，拒绝无时钟依据的连接",async()=>{
  const serial="PXLITE-OLDER";
  const {setup,callback,last}=setupHarness(async()=>[device(serial)],[ram],undefined,async()=>{throw Error("unsupported")});
  const pending=setup.open({request:"attach",board:"hpm5100evk"});
  await callback({type:"ready"});
  assert.equal(last().devices[0].name,"ProbeX Lite");
  assert.equal(last().state.probe,serial);
  await callback(startMessage(last()));
  await callback({type:"cancel"});
  assert.equal(await pending,undefined);
});
