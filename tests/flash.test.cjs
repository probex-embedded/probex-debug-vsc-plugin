"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { Board, flashRanges } = require("../native/hardware.cjs");
const { buildHardwareTarget, hardwareImage } = require("../native/targets.cjs");
const { planImage } = require("../native/plan.cjs");
const { targetProfile,bankStaticLimit } = require("../native/insight-plan.cjs");
const { hex } = require("../prototype/session.js");

const elfPath = require.resolve("../hpm5151-project/flash_xip.elf");
const imageFingerprint = hardwareImage(elfPath,"hpm5100evk").fingerprint;
const { segments } = planImage(readFileSync(elfPath),"hpm5100evk");
const base = 0x80000000, sector = 4096;
const original = Buffer.alloc(4 * sector, 0xa5);
const expected = Buffer.from(original);
for (const s of segments) s.data.copy(expected, s.address - base);

// A stateful, in-memory MCP endpoint. A failed verify still changes the NOR,
// just like a physical write. Disconnect must not perform another download.
function fixture(request = "launch",file=elfPath) {
  const target = buildHardwareTarget({ profile: "hpm5151", probe: "PXOB-TEST",
    request, elfPath:file, imageFingerprint:file===elfPath?imageFingerprint:hardwareImage(file,"hpm5100evk").fingerprint }, null, 1);
  const client = {
    state: "running", nor: Buffer.from(request === "attach" ? expected : original),
    geometry: { sector_size: sector, total_size: 1024 * 1024 },
    writes: [], resets: [], flashCalls: [], points: new Set(),
    async init() {},
    close() { this.closed = true; },
    async call(method, args) {
      const address = Number(args.address), offset = address - base;
      switch (method) {
        case "session_open":
          return { interface: { idcode: target.plan.idcode }, opened: { default_hart: 0, probe: args.probe } };
        case "session_manage":
          assert.equal(args.action, "close");
          this.released = true;
          return {};
        case "symbols_load":
          return { rtt_control_addr: target.rttAddress };
        case "register_dump":
          return { registers: Object.fromEntries(args.names.map(k => [k, { dec: k === "pc" ? target.stopAddress : 0 }])) };
        case "memory_read": {
          const data = Buffer.alloc(args.length);
          if (offset >= 0 && offset + args.length <= this.nor.length)
            this.nor.copy(data, 0, offset, offset + args.length);
          else assert.ok(target.plan.ramRanges.some(r => address >= r.start && address + args.length <= r.end));
          return { address, data: data.toString("base64") };
        }
        case "flash": {
          this.flashCalls.push(args.action);
          assert.equal(request, "launch");
          assert.equal(args.board, "hpm5100evk");
          assert.equal(this.state, "halted");
          if (args.action === "geometry") {
            assert.equal(address, base);
            return { geometry: this.geometry };
          }
          assert.equal(args.action, "program");
          assert.ok([0, sector, 3 * sector].includes(offset), "write outside occupied sectors");
          assert.equal(args.erase, true);
          assert.equal(args.confirm, true);
          assert.equal(args.verify, true);
          assert.equal(args.reset_and_run, false);
          const data = Buffer.from(args.data_base64, "base64");
          assert.equal(data.length, sector);
          this.writes.push(address);
          data.copy(this.nor, offset);
          const report = { base_addr: args.address, programmed_bytes: data.length, verify: true,
            verify_report: { total_bytes: data.length, mismatches: [] } };
          if (this.writes.length === this.failAt) this.corrupt(report);
          return report;
        }
        case "breakpoints":
          assert.equal(address, target.stopAddress);
          if (args.action === "set_bp") this.points.add(address);
          else if (args.action === "clear_bp") this.points.delete(address);
          else assert.fail(args.action);
          return {};
        case "core_control":
          if (args.action === "reset") {
            assert.equal(args.reset_kind, "ndm");
            this.resets.push(args.halt_on_reset);
            this.state = args.halt_on_reset ? "halted" : "running";
          } else if (args.action === "halt") this.state = "halted";
          else if (args.action === "resume") this.state = "running";
          else if (args.action === "wait_stop") {
            assert.ok(this.points.has(target.stopAddress));
            if (this.timeout) return { result: { stopped: false } };
            this.state = "halted";
            return { result: { stopped: true, observation: { pc: target.stopAddress, stop_id: 4 } } };
          } else assert.equal(args.action, "status");
          return { result: { state: this.state } };
        default: assert.fail(method);
      }
    }
  };
  return { board: new Board(target, client), target, client };
}

test("Flash XIP 仅覆盖 PT_LOAD，跳过扇区空洞，最后更新引导配置", async () => {
  const { board, target, client } = fixture();
  const updates=[];
  target.withFlashProgress=task=>task({report:update=>updates.push(update)});
  assert.deepEqual(flashRanges(target), [
    { start: base, end: base + 2 * sector }, { start: base + 3 * sector, end: base + 4 * sector }
  ]);
  const initial = await board.open();
  assert.equal(updates.reduce((sum,u)=>sum+u.increment,0),100);
  assert.ok(updates.every(u=>u.increment>=0));
  assert.ok(updates.some(u=>u.message.includes("读取并比对")));
  assert.ok(updates.some(u=>u.message.includes("写入并校验")));
  assert.match(updates.at(-1).message,/^100%/);
  assert.equal(initial.pc, target.stopAddress);
  assert.equal(initial.deviceStop, 4);
  assert.equal(client.points.size, 0);
  assert.deepEqual(client.writes, [base + 3 * sector, base + sector, base]);
  assert.deepEqual(target.flash.changed, client.writes.map(hex));
  assert.deepEqual(target.download, segments.map(s => ({ address: hex(s.address), bytes: s.data.length, verified: true })));
  assert.deepEqual(client.nor, expected);
  await board.disconnect();
  assert.deepEqual(client.resets, [true]);
  assert.equal(client.state, "running");
  assert.deepEqual(client.nor, expected);
  assert.equal(client.writes.length, 3);
  assert.ok(client.released && client.closed);
});

test("相同扇区无需擦写，只有变更过的代码扇区才重新编程", async () => {
  for (const dirty of [false, true]) {
    const { board, target, client } = fixture();
    expected.copy(client.nor);
    if (dirty) client.nor[target.entry - base] ^= 1;
    await board.open();
    await board.disconnect();
    assert.deepEqual(client.nor, expected);
    assert.deepEqual(client.writes, dirty ? [base + 3 * sector] : []);
    assert.deepEqual(target.flash.skipped, (dirty ? [1, 0] : [3, 1, 0]).map(n => hex(base + n * sector)));
  }
});

test("校验失败时断开不会再次擦写已下载的扇区", async () => {
  for (const corrupt of [
    r => { r.verify_report.mismatches.push({ offset: 1 }); },
    r => { r.verify = false; },
    r => { r.programmed_bytes--; },
    r => { r.base_addr = hex(base + 2 * sector); },
    r => { delete r.verify_report; },
    r => { r.verify_report.total_bytes--; }
  ]) {
    const { board, target, client } = fixture();
    client.failAt = 2;
    client.corrupt = corrupt;
    await assert.rejects(board.open(), /Flash 写入校验失败/);
    assert.equal(target.download, undefined);
    assert.notDeepEqual(client.nor, original);
    await board.disconnect();
    assert.notDeepEqual(client.nor, original);
    assert.deepEqual(client.writes, [base + 3 * sector, base + sector]);
    assert.deepEqual(client.resets, [false]);
    assert.ok(client.released && client.closed);
  }
});

test("启动未命中目标函数时清除临时断点，保留下载结果及原停机状态", async () => {
  const { board, client } = fixture();
  client.state = "halted";
  client.timeout = true;
  await assert.rejects(board.open(), /未命中/);
  assert.equal(client.points.size, 0);
  await board.disconnect();
  assert.deepEqual(client.nor, expected);
  assert.equal(client.state, "halted");
  assert.deepEqual(client.resets, [true, true]);
});

test("扇区大小或容量与下载范围不符时没有擦写请求", async () => {
  for (const invalid of [{ sector_size: 8192 }, { total_size: 3 * sector }, { total_size: undefined }]) {
    const { board, client } = fixture();
    Object.assign(client.geometry, invalid);
    await assert.rejects(board.open(), /容量或扇区大小/);
    await board.disconnect();
    assert.deepEqual(client.flashCalls, ["geometry"]);
    assert.deepEqual(client.nor, original);
  }
});

test("附加会话没有 Flash 写权限，保留运行状态，不读取或比对镜像", async () => {
  for (const match of [true, false]) {
    const { board, target, client } = fixture("attach");
    assert.deepEqual(flashRanges(target), []);
    if (!match) client.nor[segments.at(-1).address - base] ^= 1;
    await board.open();
    assert.equal(board.protocol.memoryReads,0);
    assert.equal(board.protocol.registerReads,0);
    await board.disconnect();
    assert.equal(target.download, undefined);
    assert.deepEqual(client.flashCalls, []);
    assert.deepEqual(client.resets, []);
    assert.equal(client.state, "running");
  }
  assert.deepEqual(flashRanges({ request: "launch", plan: { ranges: [{type:"ram",start:0,end:8}] } }), []);
});

// Exercise the board/loader contract without assuming that any particular
// optional NOR has been populated. No client process or physical board.
function bankFixture(t,boardName,enabled) {
  const {xpiBanks}=targetProfile(boardName);
  const flashMap=xpiBanks.filter(b=>enabled.includes(b.name)).map(bank=>({
    name:bank.name,type:"flash",sectorSize:sector,loader:"xpi-v1",start:bank.flashBase,end:bank.flashBase+bankStaticLimit(boardName,bank)
  }));
  const loads=flashMap.map(({start},i)=>({address:start+sector+8,data:Buffer.from([0x21+i,0x55])}));
  const ranges=loads.map(({address,data},i)=>({type:"flash",region:flashMap[i].name,start:address,end:address+data.length}));
  const target={request:"launch",board:boardName,plan:{memoryMap:flashMap,
    flashBase:xpiBanks[0].flashBase,xpiBanks,ranges,ramRanges:[]}};
  const capacity=new Map(flashMap.map((bank,i)=>[bank.start,sector*(i+2)]));
  const log=[];
  let selected;
  const client={
    async call(method,args) {
      const addr=Number(args.address);
      if(method==="core_control")return {result:{state:"halted"}};
      if(method==="memory_read"){
        assert.equal(args.path,"sba");
        assert.equal(addr,selected+sector);
        log.push(["read",addr]);
        return {address:addr,data:Buffer.alloc(args.length,0xaa).toString("base64")};
      }
      assert.equal(method,"flash");
      assert.equal(args.board,boardName);
      log.push([args.action,addr]);
      if(args.action==="geometry"){
        selected=addr;
        return {geometry:{sector_size:sector,total_size:capacity.get(addr)}};
      }
      assert.equal(args.action,"program");
      const data=Buffer.from(args.data_base64,"base64");
      const expected=Buffer.alloc(sector,0xaa);
      loads.find(l=>l.address===addr+8).data.copy(expected,8);
      assert.deepEqual(data,expected);
      return {base_addr:args.address,programmed_bytes:sector,verify:true,verify_report:{total_bytes:sector,mismatches:[]}};
    },
    close(){}
  };
  const board=new Board(target,client);
  t.after(()=>board.disconnect());
  return {board,target,loads,log,capacity};
}

test("HPM5E00 XPI0 Hybrid 使用实际加载窗口选择 loader 并检查容量",async t=>{
  const {board,target,loads,log}=bankFixture(t,"hpm5e00evk",["xpi0_hybrid"]);
  await board.loadFlash(loads);
  assert.deepEqual(log,[["geometry",0xb0000000],["read",0xb0001000],["program",0xb0001000]]);
  assert.deepEqual(target.flash.banks,[{name:"xpi0_hybrid",base:hex(0xb0000000),sectorSize:sector,capacity:2*sector}]);
});

test("双 XPI 按板卡及地址选 loader，先查容量再逐扇区比较",async t=>{
  for(const id of ["hpm6300evk","hpm6750evk","hpm6750evk2","hpm6750evkmini"]){
    const {board,target,loads,log}=bankFixture(t,id,["xpi0","xpi1"]);
    await board.loadFlash(loads);
    assert.deepEqual(log,[["geometry",base],["read",base+sector],["geometry",0x90000000],
      ["read",0x90001000],["program",0x90001000],["program",base+sector]]);
    assert.deepEqual(target.flash.banks.map(b=>b.capacity),[2*sector,3*sector]);
  }
});

test("XPI1 未启用或实际容量不足时两个控制器均不执行擦写",async t=>{
  for(const disabled of [true,false]){
    const {board,target,loads,log,capacity}=bankFixture(t,"hpm6750evk",["xpi0","xpi1"]);
    if(disabled)target.plan.memoryMap.pop();
    else capacity.set(0x90000000,sector);
    await assert.rejects(board.loadFlash(loads),disabled?/超出已启用/:/xpi1.*容量/);
    assert.deepEqual(log,disabled?[]:[["geometry",base],["read",base+sector],["geometry",0x90000000]]);
  }
});

for(const fail of [false,true])test("Flash 入口加直接装入的 RAM 段，"+(fail?"RAM 写失败不重写 Flash":"复位后装入 RAM 且不把 BSS 写入目标"),async t=>{
  const fs=require("node:fs"),path=require("node:path");
  const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"probex-mixed-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bytes=readFileSync(elfPath),file=path.join(dir,"renamed.elf");
  const last=segments.at(-1);
  let data;
  for(let i=0;i<bytes.readUInt16LE(44);i++){
    const p=bytes.readUInt32LE(28)+i*bytes.readUInt16LE(42);
    if(bytes.readUInt32LE(p)===1 && bytes.readUInt32LE(p+12)===last.address){
      data=bytes.readUInt32LE(p+8);
      bytes.writeUInt32LE(data,p+12);
    }
  }
  assert(data);
  fs.writeFileSync(file,bytes);
  const {target,client,board}=fixture("launch",file);
  const ram=Buffer.alloc(4096,0x65);
  let programs;
  const ops=[],call=client.call.bind(client);
  client.call=async(method,a)=>{
    const offset=Number(a.address)-data;
    if(method==="memory_read" && offset>=0 && offset+a.length<=ram.length)
      return {address:a.address,data:ram.subarray(offset,offset+a.length).toString("base64")};
    if(method==="memory_write"){
      assert.equal(offset,0);
      assert.deepEqual(client.resets,[true]);
      const buffer=Buffer.from(a.data_base64,"base64");
      assert.equal(buffer.length,last.data.length);
      buffer.copy(ram);
      if(!ops.length)programs=client.flashCalls.filter(a=>a==="program").length;
      ops.push("ram");
      if(fail && ops.length===1)ram[0]^=1;
      return {address:a.address,written_bytes:buffer.length};
    }
    if(method==="core_control" && a.action==="fence_i")return {result:{}};
    return call(method,a);
  };
  try{
    if(fail)await assert.rejects(board.open(),/RAM 回读/);
    else{
      const first=await board.open();
      assert.equal(first.pc,target.stopAddress);
      assert.deepEqual(ram.subarray(0,last.data.length),last.data);
      assert(ram.subarray(last.data.length).every(v=>v===0x65));
      assert.deepEqual(client.nor.subarray(last.address-base),original.subarray(last.address-base));
    }
  }finally{await board.disconnect()}
  assert.ok(programs>0);
  assert.equal(client.flashCalls.filter(a=>a==="program").length,programs);
  assert.deepEqual(ops,fail?["ram","ram"]:["ram"]);
  if(fail)assert.deepEqual(ram,Buffer.alloc(4096,0x65));
  assert(ram.subarray(last.data.length).every(v=>v===0x65));
  assert.notDeepEqual(client.nor,original);
  assert.equal(client.state,"running");
});


test("RAM 入口和独立 Flash 载荷按各自地址写入，再设置 RAM 入口，文件名不参与选择",async t=>{
  const fs=require("node:fs"),path=require("node:path");
  const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"probex-ram-entry-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bytes=readFileSync(require.resolve("../hpm5151-project/ram.elf")),file=path.join(dir,"flash_xip.elf");
  const relocated=base+sector+12;
  for(let i=0;i<bytes.readUInt16LE(44);i++){
    const p=bytes.readUInt32LE(28)+i*bytes.readUInt16LE(42);
    if(bytes.readUInt32LE(p)===1 && !(bytes.readUInt32LE(p+24)&1))bytes.writeUInt32LE(relocated,p+12);
  }
  fs.writeFileSync(file,bytes);
  const {target,client,board}=fixture("launch",file);
  const [code,init]=planImage(bytes,target.board).segments;
  assert.equal(target.plan.entryLoad.type,"ram");
  assert.equal(init.address,relocated);
  const ram=Buffer.alloc(code.data.length,0x54);
  const ops=[],call=client.call.bind(client);
  client.call=async(method,a)=>{
    if(method==="memory_read" && Number(a.address)===0 && a.length===ram.length)
      return {address:a.address,data:ram.toString("base64")};
    if(method==="memory_write"){
      assert.deepEqual(client.writes,[base+sector]);
      assert.equal(Number(a.address),0);
      const data=Buffer.from(a.data_base64,"base64");
      assert.equal(data.length,ram.length);
      data.copy(ram);
      ops.push("ram");
      return {address:a.address,written_bytes:data.length};
    }
    if(method==="core_control" && a.action==="fence_i")return {result:{}};
    if(method==="register_batch"){
      if(a.mode==="riscv_csr")return {items:[{},{value:a.ops[0].value}]};
      assert.deepEqual(a.ops[0],{op:"write",name:"pc",value:0});
      ops.push("entry");
      return {reads:{pc:{value:0}}};
    }
    if(method==="core_control" && a.action==="reset")ops.push("reset");
    return call(method,a);
  };
  try{
    const first=await board.open();
    assert.equal(first.pc,target.stopAddress);
    assert.deepEqual(ops,["reset","ram","entry"]);
    assert.deepEqual(ram,code.data);
    const expected=Buffer.from(original);
    init.data.copy(expected,relocated-base);
    assert.deepEqual(client.nor,expected);
  }finally{await board.disconnect()}
  assert.equal(client.state,"running");
  assert.deepEqual(ram,code.data);
});


test("同一个 PT_LOAD 跨相邻 Flash，扇区按各自芯片的起点和擦除粒度计算",async t=>{
  const {planLoads,splitPayload}=require("../native/memory-map.cjs");
  const bankA={name:"A",start:0x1000,end:0x1800,type:"flash",sectorSize:0x400,loader:"xpi-v1"};
  const bankB={name:"B",start:0x1800,end:0x3800,type:"flash",sectorSize:0x1000,loader:"xpi-v1"};
  const memoryMap=[bankA,bankB],start=bankA.end-2;
  const plan={memoryMap,ramRanges:[],...planLoads(memoryMap,
    [{type:1,paddr:start,vaddr:start,index:0,flags:5,filesz:4,memsz:4}],start)};
  const target={request:"launch",board:"test",plan};
  const {flash}=splitPayload(plan,[{address:start,data:Buffer.from([9,8,7,6])}]);
  assert.deepEqual(flashRanges(target),[{start:0x1400,end:0x1800},{start:0x1800,end:0x2800}]);
  const ops=[];
  const board=new Board(target,{close(){},async call(method,args){
    if(method==="core_control")return {result:{state:"halted"}};
    const addr=Number(args.address);
    const bank=addr>=bankB.start?bankB:bankA;
    const n=bank.sectorSize;
    ops.push([args.action??method,addr,n]);
    if(method==="memory_read"){
      assert.equal(args.length,n);
      return {address:addr,data:Buffer.alloc(n,0xaa).toString("base64")};
    }
    assert.equal(method,"flash");
    if(args.action==="geometry")return {geometry:{sector_size:n,total_size:bank.end-bank.start}};
    assert.equal(args.action,"program");
    const want=Buffer.alloc(n,0xaa);
    if(bank===bankA)want.set([9,8],n-2);
    else want.set([7,6],0);
    assert.deepEqual(Buffer.from(args.data_base64,"base64"),want);
    return {base_addr:addr,programmed_bytes:n,verify:true,verify_report:{total_bytes:n,mismatches:[]}};
  }});
  t.after(()=>board.disconnect());
  await board.loadFlash(flash);
  assert.deepEqual(ops,[
    ["geometry",0x1000,1024],["memory_read",0x1400,1024],["geometry",0x1800,4096],
    ["memory_read",0x1800,4096],["program",0x1800,4096],["program",0x1400,1024]]);
  assert.deepEqual(target.flash.banks.map(b=>b.sectorSize),[1024,4096]);
  assert.equal(target.flash.sectorSize,undefined);
  bankB.loader="other";
  assert.throws(()=>flashRanges(target),/B 缺少对应的 Flash 下载算法/);
  assert.deepEqual(flashRanges({...target,request:"attach"}),[]);
});


test("断点回滚某项失败仍恢复后续资源并保留所有错误",async()=>{
  const board={},steps=[];
  const {rollback}=require("../native/rv-placement.cjs");
  await assert.rejects(rollback(board,Error("set"),[
    async()=>{steps.push("clear");throw Error("clear")},
    async()=>steps.push("restore")
  ]),AggregateError);
  assert.deepEqual(steps,["clear","restore"]);
  assert.deepEqual(board.layoutError.errors.map(e=>e.message),["set","clear"]);
});

test("异常退出后按完整指令恢复跨扇区 EBREAK 和紧邻的 C.EBREAK",async t=>{
  const {recovery}=require("../native/flash-recovery.cjs");
  const data=Buffer.alloc(32,0x21);
  data.writeUInt32LE(0x00150513,14);
  const live=Buffer.from(data);
  live.set([0x73,0,0x10,0,2,0x90],14);
  t.mock.method(require("../native/targets.cjs"),"hardwareImage",()=>({
    fingerprint:"old",loadSegments:[{address:base,data}]
  }));
  const target={request:"launch",image:{fingerprint:"new"},probe:{address:"local"},flash:{},
    plan:{machine:243,ranges:[],memoryMap:[{type:"flash",start:base,end:base+32,loader:"xpi-v1",sectorSize:16}]}};
  let pending=[{image:"old",sites:[base+18,base+14]}];
  const r=recovery(target,{get:()=>pending,update:(_,v)=>{pending=v}});
  assert.equal(r.ranges().find(s=>s.start===base+14).end,base+18);
  assert.equal(r.windowEnd(base,16,base+32),base+32);
  const desired=Buffer.from(live);
  r.merge(base,live,desired,[]);
  assert.deepEqual(desired,data);
  await r.downloaded();
  assert.equal(pending,undefined);
  assert.deepEqual(target.flash.restored,[base+14,base+18]);
});

test("新 ELF 只覆盖半条 EBREAK 和两处 BKPT 之间隔一条指令",async t=>{
  const {recovery}=require("../native/flash-recovery.cjs");
  const data=Buffer.alloc(32,0x21);
  data.writeUInt32LE(0x00150513,14);
  t.mock.method(require("../native/targets.cjs"),"hardwareImage",()=>({
    fingerprint:"old",loadSegments:[{address:base,data}]
  }));
  for(const machine of [40,243]){
    const arm=machine===40;
    const bank={type:"flash",start:base,end:base+32,loader:"xpi-v1",sectorSize:16,sectors:[[0,16]]};
    const target={request:"launch",image:{fingerprint:"new"},probe:{address:"local"},flash:{},
      plan:{machine,ranges:[],memoryMap:[bank],flashBanks:[bank]}};
    let pending=[{image:"old",sites:arm?[base+8,base+12]:[base+14]}];
    const r=recovery(target,{get:()=>pending,update:(_,v)=>{pending=v}});
    r.ranges();
    const live=Buffer.from(data);
    if(arm){live.set([0,190],8);live.set([0,190],12)}
    else live.set([115,0,16,0],14);
    const desired=Buffer.from(live),expected=Buffer.from(data);
    const loads=arm?[]:[{address:base+14,data:Buffer.from([1,0])}];
    if(!arm){desired.set([1,0],14);expected.set([1,0],14)}
    r.merge(base,live,desired,loads);
    assert.deepEqual(desired,expected);
    await r.downloaded();
    assert.equal(pending,undefined);
  }
});

test("同路径重编译后恢复跨扇区断点，只补新 ELF 未覆盖的字节",async t=>{
  const {recovery}=require("../native/flash-recovery.cjs");
  const {overlay}=require("../native/hardware.cjs");
  const pc=base+14,bank={name:"flash",type:"flash",start:base,end:base+32,sectorSize:16,loader:"xpi-v1"};
  const original=Buffer.alloc(32,0x21);
  original.writeUInt32LE(0x00150513,14);
  const target={request:"launch",probe:{address:"local"},elfPath:"build/app.elf",flash:{},
    image:{fingerprint:"old",loadSegments:[{address:base,data:original}]},
    plan:{machine:243,memoryMap:[bank],ranges:[{type:"flash",start:base,end:base+32}]}};
  let record;
  const state={get:(_,fallback)=>record??fallback,update:(_,v)=>{record=v&&JSON.parse(JSON.stringify(v))}};
  await recovery(target,state).arm([pc]);
  const crash=record;
  assert.equal(crash[0].originals[pc],"13051500");
  const live=Buffer.from(original);
  live.set([115,0,16,0],14);
  t.mock.method(require("../native/targets.cjs"),"hardwareImage",()=>target.image);
  for(const offset of [0,2]){
    record=crash;
    const address=pc+offset,loads=[{address,data:Buffer.from([1,0])}];
    target.image={fingerprint:"new",loadSegments:loads};
    target.plan.ranges=[{type:"flash",start:address,end:address+2}];
    const next=recovery(target,state);
    target.flashRecovery=next;
    assert.deepEqual(flashRanges(target),[{start:base,end:base+32}]);
    assert.equal(next.windowEnd(base,16,base+32),base+32);
    const desired=overlay(base,live,loads);
    next.merge(base,live,desired,loads);
    assert.deepEqual(desired,overlay(base,original,loads));
    assert.equal(record,crash);
    await next.downloaded();
    assert.equal(record,undefined);
  }
  record=[{image:"old",file:target.elfPath,sites:[pc]}];
  const legacy=recovery(target,state),loads=target.image.loadSegments;
  assert.equal(legacy.ranges()[0].end,pc+4);
  assert.throws(()=>legacy.merge(base,live,overlay(base,live,loads),loads),/0x8000000e/i);
  assert.equal(record[0].sites[0],pc);
  const full=[{address:pc,data:Buffer.alloc(4,1)}];
  const desired=overlay(base,live,full);
  legacy.merge(base,live,desired,full);
  assert.deepEqual(desired,overlay(base,original,full));
});

test("HPM6E00EVK XIP 启动超时提示 SW2，并移除临时断点", async () => {
  const {board, target, client} = fixture();
  target.board = "hpm6e00evk";
  client.timeout = true;
  await assert.rejects(board.runTo(target.stopAddress), /SW2.*OFF/);
  assert.equal(client.points.size, 0);
  assert.equal(client.state, "halted");
});

test("连续差异扇区按 64 KiB 分批，跳过中间相同扇区，最后单写启动扇区",async()=>{
  const bank={start:base,end:base+22*sector,sectorSize:sector,name:"XPI"};
  const ranges=[{start:base,end:bank.end}];
  const data=Buffer.alloc(22*sector);
  for(let i=0;i<22;i++)if(i!==19)data.fill(i+1,i*sector,(i+1)*sector);
  for(const fail of [false,true]){
    const calls=[],updates=[];
    const target={plan:{},withFlashProgress:task=>task({report:u=>updates.push(u)})};
    const board=new Board(target,{async call(method,args,progress){
      assert.equal(method,"flash");
      if(args.action==="geometry")return {geometry:{sector_size:sector,total_size:data.length}};
      const at=Number(args.address)-base,bytes=Buffer.from(args.data_base64,"base64");
      assert.deepEqual(bytes,data.subarray(at,at+bytes.length));
      assert.ok(args.verify && args.erase && !args.reset_and_run);
      calls.push([at/sector,bytes.length/sector]);
      progress(0.5);
      const mismatches=fail && calls.length===3?[{offset:bytes.length-1}]:[];
      return {base_addr:args.address,programmed_bytes:bytes.length,verify:true,
        verify_report:{total_bytes:bytes.length,mismatches}};
    }});
    board.read=async()=>Buffer.alloc(sector);
    board.resetAndHalt=async()=>assert.ok(!fail);
    const op=require("../native/flash-progress.cjs").withFlashProgress(target,ranges,
      progress=>board.loadFlash([{address:base,data}],new Map([[bank,ranges]]),progress));
    if(fail)await assert.rejects(op,/校验失败/);
    else await op;
    const expected=[[20,2],[17,2],[1,16],[0,1]];
    assert.deepEqual(calls,fail?expected.slice(0,3):expected);
    assert.deepEqual(target.flash.skipped,[hex(base+19*sector)]);
    assert.deepEqual(target.flash.changed,expected.slice(0,fail?2:4).flatMap(([n,count])=>
      Array.from({length:count},(_,i)=>hex(base+(n+count-i-1)*sector))));
    assert.ok(updates.every(u=>u.increment>=0));
    assert.equal(updates.some(u=>u.message.startsWith("100%")),!fail);
  }
});

test("所有 HPM XPI 目标按物理块对齐，只在完全变化的块上合并擦除",async()=>{
  const hpm=require("../native/providers/hpm.cjs");
  const profiles=require("../scripts/hpm-xpi-profiles.cjs")();
  for(const device of hpm.entries()){
    const id=device.backendBoard??device.board;
    assert.ok(Number.isInteger(profiles[id].sba) && profiles[id].ilm>0,id);
    const xpi=hpm.memory(device,{hart:0}).memoryMap.find(r=>r.name==="xpi0");
    assert.equal(xpi.loader,"xpi-v1",id);
    const bank={...xpi,end:base+132*sector};
    const ranges=[{start:base+3*sector,end:bank.end}];
    const target={board:device.board,plan:{backendBoard:device.backendBoard}};
    const data=Buffer.alloc(bank.end-base,0x55);
    data.fill(0,87*sector,88*sector);
    const board=new Board(target,{async call(method,args){
      assert.equal(method,"flash");
      assert.equal(args.board,id);
      if(args.action==="geometry")return {geometry:{sector_size:sector,block_size:16*sector,total_size:data.length}};
      const start=Number(args.address)-base,bytes=Buffer.from(args.data_base64,"base64");
      assert.ok(args.verify && args.erase && !args.reset_and_run);
      assert.deepEqual(bytes,data.subarray(start,start+bytes.length));
      return {base_addr:args.address,programmed_bytes:bytes.length,verify:true,
        verify_report:{total_bytes:bytes.length,mismatches:[]},timings:{acceleration:{sba_refills:bytes.length/sector-1}}};
    }});
    board.read=async()=>Buffer.alloc(sector);
    board.resetAndHalt=async()=>{};
    await board.loadFlash([{address:base,data}],new Map([[bank,ranges]]));
    assert.deepEqual(target.flash.operations.map(op=>[(Number(op.address)-base)/sector,op.length/sector,op.sba_refills]),
      [[128,4,3],[96,32,31],[88,8,7],[80,7,6],[16,64,63],[3,13,12]]);
    assert.deepEqual(target.flash.skipped,[hex(base+87*sector)]);
    assert.equal(target.flash.changed.length,128);
  }
});
