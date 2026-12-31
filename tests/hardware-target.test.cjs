const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { buildHardwareTarget, hardwareImage, example, bindWorkspace } = require("../native/targets.cjs");
const hardwareElf=require.resolve("../hpm5151-demo/hpm5151.elf");

const source = path.join(path.dirname(hardwareElf),"main.c");
const bytes = fs.readFileSync(hardwareElf);
const imageFingerprint = createHash("sha256").update(bytes).digest("hex").slice(0,12);
const config = {profile:"hpm5151", probe:"PXOB-TEST", request:"launch", elfPath:hardwareElf, imageFingerprint};

test("HPM5151 ELF 的两个 RAM 段包含四个采样变量和双向 RTT 通道", () => {
  const loads = [];
  const start = bytes.readUInt32LE(28), stride = bytes.readUInt16LE(42), count = bytes.readUInt16LE(44);
  for (let i=0; i<count; i++) {
    const header = start+i*stride;
    const field = offset => bytes.readUInt32LE(header+offset);
    if (field(0) !== 1) continue; // ELF32 PT_LOAD
    const [offset,vaddr,paddr,filesz,memsz,flags] = [4,8,12,16,20,24].map(field);
    assert.equal(vaddr,paddr);
    assert.equal(filesz,memsz);
    loads.push([paddr,memsz,flags]);
    if (paddr === 0x210000) {
      const ram = bytes.subarray(offset,offset+memsz);
      const words = (from,count)=>Array.from({length:count},(_,i)=>ram.readUInt32LE(from+4*i));
      assert.deepEqual(words(0,4),[41,0,0,0]);
      assert.equal(ram.toString("ascii",0x20,0x2a),"SEGGER RTT");
      assert.deepEqual(words(0x30,2),[1,1]);
      for(const [descriptor,address,size] of [[0x38,0x210080,512],[0x50,0x210280,128]]) {
        const [name,...ring] = words(descriptor,6);
        assert.equal(ram.toString("ascii",name-paddr,name-paddr+9),"Terminal\0");
        assert.deepEqual(ring,[address,size,0,0,0]);
        assert.ok(address+size<=paddr+memsz);
      }
    }
  }
  assert.deepEqual(loads,[[0x30000,360,5],[0x210000,832,6]]);
});

test("HPM5151 真机使用 RAM ELF 和 DWARF 行号，绑定与同名电机示例分离", () => {
  const image = hardwareImage(hardwareElf,"hpm5100evk");
  assert.equal(image.fingerprint,imageFingerprint);
  assert.notEqual(image.fingerprint,example("hpm5151").fingerprint);
  const t = buildHardwareTarget(config,null,9);
  assert.equal(t.generation,9);
  assert.equal(t.elfPath,hardwareElf);
  assert.equal(t.entry,0x30000);
  assert.equal(t.image.isa,"RV32IMAC");
  assert.equal(t.clock,10);
  assert.equal(t.link,"JTAG");
  assert.equal(t.lines.get("main.c").get(15),0x30004);
  assert.equal(t.byAddress.get(0x30020).line,14);
  assert.equal(t.byAddress.get(0x30012).line,16);
  assert.deepEqual(t.lineAddresses.get("main.c").get(16),[0x30012,0x30014,0x30018,0x3001c]);
  assert.equal(t.files.get("main.c"),source);
  assert.equal(t.paths["main.c"],source);
  assert.match(t.sources.get("main.c").split("\n")[15],/checksum = counter/);
  assert.equal(t.summary.image.fingerprint,imageFingerprint);
  const symbols = new Map(t.image.symbols.map(s=>[s.name,s.address]));
  assert.deepEqual(["counter","checksum","triangle","square","_SEGGER_RTT"].map(name=>symbols.get(name)),
    [0x210000,0x210004,0x210008,0x21000c,0x210020]);
  for (const view of [t,t.summary]) {
    assert.equal(view.hardware,true);
    assert.equal(view.offline,false);
    assert.equal(view.local,false);
    assert.equal(view.probe.address,config.probe);
    assert.equal(view.probe.voltage,undefined);
    assert.equal(view.binding,t.binding);
  }
  const again = buildHardwareTarget({...config,request:"attach"},null,10);
  assert.equal(again.request,"attach");
  assert.equal(again.binding,t.binding);
  assert.notEqual(buildHardwareTarget({...config,probe:"PXOB-B"},null,10).binding,t.binding);
});

test("ELF 的 RTT 和采样候选项随镜像变化，启动和附加都不推测通道",()=>{
  const addresses=[];
  for(const [kind,prefix] of [["ram","ram"],["flash_xip","xip"]]){
    const elfPath=path.join(__dirname,"../hpm5151-project",kind+".elf");
    const image=hardwareImage(elfPath,"hpm5100evk");
    const info=image.bindingInfo;
    assert.ok(info.rttAddress);
    addresses.push(info.rttAddress);
    assert.equal(Object.hasOwn(info,"samples"),false);
    assert.ok(info.sampleCandidates.some(v=>v.name===prefix+"_count"));
    assert(!info.sampleCandidates.some(v=>v.name==="_SEGGER_RTT"));
    const chosen=[prefix+"_gate",prefix+"_count"];
    const settings={...config,elfPath,imageFingerprint:image.fingerprint};
    for(const request of ["launch","attach"]){
      const t=buildHardwareTarget({...settings,request},null,1);
      assert.equal(t.rttAddress,info.rttAddress);
      assert.equal(t.summary.sampleCandidateCount,info.sampleCandidates.length);
      assert.deepEqual(t.sampleVariables,[]);
      assert.deepEqual(t.summary.sampleVariables,[]);
      const selected=buildHardwareTarget({...settings,request,samples:chosen},null,2);
      assert.deepEqual(selected.sampleVariables,chosen.map(name=>info.sampleCandidates.find(v=>v.name===name)));
    }
    const other=prefix==="ram"?"xip_gate":"ram_gate";
    assert(!info.sampleCandidates.some(v=>v.name===other));
    assert.throws(()=>buildHardwareTarget({...settings,samples:[other]},null,3),/当前 ELF/);
    assert.throws(()=>buildHardwareTarget({...settings,samples:[chosen[0],chosen[0]]},null,4),/不同/);
  }
  assert.notEqual(addresses[0],addresses[1]);
});

test("只有工作区源码与 ELF 均相同时才在工作区定位真机断点", async context => {
  const fsPath = fs.mkdtempSync(path.join(os.tmpdir(),"probex-sources-"));
  context.after(()=>fs.rmSync(fsPath,{recursive:true,force:true}));
  const build = () => buildHardwareTarget(config,{uri:{fsPath}},1);
  const copy = path.join(fsPath,"main.c");
  const binary = path.join(fsPath,"hpm5151.elf");
  fs.copyFileSync(source,copy);
  assert.equal(build().files.get("main.c"),source);
  fs.copyFileSync(hardwareElf,binary);
  const target = build();
  assert.equal(target.files.get("main.c"),copy);
  assert.equal(target.paths["main.c"],copy);
  assert.equal(target.elfPath,hardwareElf);
  await bindWorkspace(target,{workspaceFolders:[{}],findFiles:()=>assert.fail("真机不应再按文件名查找源码")});
  fs.writeFileSync(copy,fs.readFileSync(source,"utf8").replace("41u","40u"));
  assert.equal(build().files.get("main.c"),source);
  fs.copyFileSync(source,copy);
  const changed = fs.readFileSync(hardwareElf);
  changed[0] ^= 1;
  fs.writeFileSync(binary,changed);
  assert.equal(build().files.get("main.c"),source);
});

test("真机缺少 ELF 路径不能回退到内置工程，即便指纹相符",()=>{
  const bare={...config,elfPath:undefined};
  assert.throws(()=>buildHardwareTarget({...bare,request:"launch"},null,1),/ELF/);
  const attached=buildHardwareTarget({...bare,request:"attach",imageFingerprint:undefined},null,1);
  assert.equal(attached.image.empty,true);
  assert.equal(attached.elfPath,undefined);
});

test("直接启动时从当前 ELF 计算指纹，无需在配置中手填",()=>{
  const {imageFingerprint:expected,...launch}=config;
  assert.equal(buildHardwareTarget(launch,null,1).image.fingerprint,expected);
});

test("真机绑定拒绝错误系列、模拟地址和离线请求", () => {
  for (const invalid of [{profile:"cm4"},{probe:"ob"},{probe:"PXOB-"},{probe:["PXOB-1"]},
    {request:"offline"}]) {
    assert.throws(()=>buildHardwareTarget({...config,...invalid},null,1));
  }
});

test("样例 F5 进入选择页，运行时与加载器使用扩展内文件", () => {
  const pkg=require("../package.json");
  const presets=pkg.contributes.debuggers.find(d=>d.type==="probex").initialConfigurations;
  for(const configurations of [presets,require("../hpm5151-demo/.vscode/launch.json").configurations,
     require("../hpm5151-project/.vscode/launch.json").configurations]) {
    assert.deepEqual(configurations.map(c=>c.request),["attach","launch"]);
    for(const c of configurations){
      assert.equal(c.type,"probex");
      assert.equal(c.profile,undefined);
      assert.equal(c.elf,undefined);
    }
  }
  assert.equal(pkg.contributes.configuration?.properties?.["probex.mcpPath"],undefined);
  assert.equal(require("../hpm5151-project/.vscode/launch.json").configurations[0].type,"probex");
  const platform=`${process.platform}-${process.arch}`;
  const expectedExe=path.resolve(__dirname,"../native/runtime",platform,process.platform==="win32"?"probex-mcp.exe":"probex-mcp");
  if((process.platform==="linux" && process.arch==="x64") || fs.existsSync(expectedExe)) {
    const exe=require("../native/hardware.cjs").binary();
    assert.equal(exe,expectedExe);
    fs.accessSync(exe,fs.constants.X_OK);
  }
});

test("相对 DWARF 路径按照实际镜像位置解析，不依赖示例文件名",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"probex-moved-source-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const elfPath=path.join(root,"自定义 firmware.axf");
  fs.copyFileSync(hardwareElf,elfPath);
  fs.copyFileSync(source,path.join(root,"main.c"));
  assert.throws(()=>hardwareImage(elfPath),/请选择芯片或开发板/);
  const target=buildHardwareTarget({...config,elfPath},null,1);
  assert.equal(target.files.get("main.c"),path.join(root,"main.c"));
  assert.equal(target.byAddress.get(0x30020).line,14);
});


test("从资源管理器离线查看 ELF 只使用文件的架构和调试信息，无需探针和模拟板型",()=>{
  const {buildTarget}=require("../native/targets.cjs");
  for(const id of ["cm0plus","cm4","hpm5151"]){
    const image=example(id);
    const t=buildTarget({request:"offline"},null,1,image);
    assert.equal(t.isa,image.isa);
    assert.equal(t.offline,true);
    assert.equal(t.local,true);
    assert.equal(t.probe,undefined);
    assert.equal(t.clock,undefined);
    assert.equal(t.board,undefined);
    assert(t.byAddress.has(t.entry));
    assert.equal(t.binding,"elf/"+image.fingerprint);
  }
});

test("同一个程序换用 SEGGER_RTT 后仍能找到控制块和同一组采样变量",t=>{
  const original=hardwareImage(hardwareElf,"hpm5100evk");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"probex-rtt-name-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const copy=Buffer.from(bytes),file=path.join(dir,"renamed.elf");
  let match=copy.indexOf("_SEGGER_RTT\0");
  assert(match>=0);
  while(match>=0) {
    copy.write("SEGGER_RTT\0\0",match,"latin1");
    match=copy.indexOf("_SEGGER_RTT\0",match+12);
  }
  fs.writeFileSync(file,copy);
  const elf=hardwareImage(file,"hpm5100evk");
  assert.equal(elf.plan.rttSymbol,"SEGGER_RTT");
  assert.equal(elf.plan.rtt,original.plan.rtt);
  assert.equal(elf.bindingInfo.rttAddress,elf.plan.rtt);
  assert.equal(elf.bindingInfo.rttSize,original.bindingInfo.rttSize);
  assert.deepEqual(elf.bindingInfo.sampleCandidates,original.bindingInfo.sampleCandidates);
  assert.equal(elf.addressSymbols.get("SEGGER_RTT"),elf.plan.rtt);
  assert(!elf.addressSymbols.has("_SEGGER_RTT"));
});

test("RTT 优先使用唯一的 _SEGGER_RTT，可解析地址零和未指定大小的符号，不以残余 RAM 代替歧义符号",()=>{
  const {elfRtt}=require("../native/elf-rtt.cjs");
  const {controlBlock}=require("../native/rtt.cjs");
  const plan={ramRanges:[{start:0,end:0x1000}]};
  const section={index:7,flags:3,addr:0,size:0x1000};
  const sym={name:"_SEGGER_RTT",type:"NOTYPE",value:0,size:0,sectionIndex:7};
  const fallback={...sym,name:"SEGGER_RTT",type:"OBJECT",value:512,size:72};
  const lookup=(...symbols)=>elfRtt({sections:[section],symbols},plan);
  assert.equal(lookup(fallback,sym,sym).rtt,0);
  assert.doesNotThrow(()=>controlBlock(plan,0,0));
  assert.equal(lookup(fallback,{...sym,sectionIndex:0}).rtt,512);
  assert.equal(lookup(fallback,{...sym,type:"FUNC"}).rtt,512);
  assert.match(lookup(sym,fallback,{...sym,value:256}).rttError,/多个/);
  assert.equal(lookup(sym,fallback,{...sym,value:256}).rtt,undefined);
  for(const bad of [{value:5},{value:0xff0},{size:4},{sectionIndex:4}])
    assert.match(lookup({...sym,...bad}).rttError,/完整/);
  assert.deepEqual(lookup({...sym,name:"segger_rtt"}),{});
});
