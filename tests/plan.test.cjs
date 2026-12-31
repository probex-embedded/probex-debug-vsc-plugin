"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { boards, planImage } = require("../native/plan.cjs");

const read = name => fs.readFileSync(path.join(__dirname, "..", name));
const ram = read("hpm5151-project/ram.elf");
const xip = read("hpm5151-project/flash_xip.elf");

// Independent ELF32 oracle to verify exact bytes, excluding zero-fill and gaps.
function loads(file) {
  const result = [];
  let at = file.readUInt32LE(28);
  for (let i = 0; i < file.readUInt16LE(44); i++, at += 32) {
    if (file.readUInt32LE(at) !== 1) continue;
    const [offset, vaddr, address, size, memsz] = [4, 8, 12, 16, 20].map(n => file.readUInt32LE(at + n));
    if (size) result.push({ at, address, vaddr, size, memsz, data: file.subarray(offset, offset + size) });
  }
  return result;
}

test("Insight 板级数据库提供芯片、封装、IDCODE 和实际 Flash 容量", () => {
  assert.equal(new Set(boards.map(d => d.board)).size, boards.length);
  const plan = planImage(ram, "HPM5100EVK");
  assert.equal(plan.chip, "HPM5151");
  assert.equal(plan.part, "HPM5151xPEx");
  assert.equal(plan.idcode, 0x1000563d);
  assert.deepEqual(plan.memoryMap.filter(r=>r.type==="flash"),[
    { name:"xpi0", type:"flash", loader:"xpi-v1", sectorSize:4096, start:0x80000000, end:0x80100000 }
  ]);
  assert.deepEqual(plan.ramRanges,plan.memoryMap.filter(r=>r.type==="ram"));
  assert.deepEqual(plan.ramRanges.map(r => [r.name, r.start, r.end]), [
    ["ILM", 0, 0x40000], ["DLM", 0x200000, 0x220000], ["AHB", 0xf0200000, 0xf0208000]
  ]);
  assert.throws(() => planImage(ram, "unknown"), /开发板/);
  assert.throws(() => planImage(ram, "hpm5300evk"), /运行地址/);
  assert.throws(() => planImage(xip, "hpm5300evk"), /运行地址/);
});

test("SDK 链接脚本输出按物理地址分类，保留零地址、空洞和运行时 RTT 符号", () => {
  for (const [kind, file, entry] of [["ram", ram, 0], ["flash_xip", xip, 0x80003000]]) {
    const p = planImage(file,"hpm5100evk");
    const expected = loads(file);
    assert.deepEqual([...new Set(p.ranges.map(r=>r.type))],[kind==="ram"?"ram":"flash"]);
    assert.equal(p.entry, entry);
    assert.ok(p.main >= entry && p.rtt >= 0x200000 && p.rtt < 0x220000);
    assert.ok(expected.some(s => s.vaddr !== s.address && s.memsz > s.data.length));
    assert.deepEqual(p.segments, expected.map(({ address, data }) => ({ address, data })));
    assert.equal(p.bytes, expected.reduce((sum, s) => sum + s.data.length, 0));
    assert.equal(p.bytes, p.ranges.reduce((sum, r) => sum + r.end - r.start, 0));
    assert.equal(p.ranges.length, kind === "ram" ? 1 : 3);
  }
  assert.notEqual(planImage(ram,"hpm5100evk").rtt, planImage(xip,"hpm5100evk").rtt);
  assert.equal(planImage(read("fixtures/hpm5151.elf"),"hpm5100evk").rtt, undefined);
});

test("板载 1 MiB 上限按实际数据长度校验，不使用芯片的 32 MiB 映射窗", () => {
  const file = Buffer.from(xip);
  const last = loads(file).at(-1);
  const boundary = 0x80100000 - last.data.length;
  file.writeUInt32LE(boundary, last.at + 12);
  assert.equal(planImage(file,"hpm5100evk").ranges.at(-1).end, 0x80100000);
  file.writeUInt32LE(boundary + 1, last.at + 12);
  assert.throws(() => planImage(file,"hpm5100evk"), /超出目标内存映射/);
  assert(planImage(file, "hpm6e00evk").ranges.every(r=>r.type==="flash"));
});

test("拒绝物理段重叠、截断、入口越界与架构不符的 ELF", () => {
  const last = loads(xip).at(-1);
  for (const [offset, value, message] of [
    [last.at + 12, loads(xip)[0].address, /重叠/],
    [last.at + 20, 1, /PT_LOAD.*范围/],
    [last.at + 4, xip.length, /范围/],
    [24, 0x80100000, /入口/]
  ]) {
    const file = Buffer.from(xip);
    file.writeUInt32LE(value, offset);
    assert.throws(() => planImage(file,"hpm5100evk"), message);
  }
  assert.throws(() => planImage(read("fixtures/cm4.elf"),"hpm5100evk"), /RV32/);
});

test("Flash 里的可执行段和 RAM 初始化数据各自走所选目标的映射，BSS 只计入运行范围",()=>{
  const file=Buffer.from(xip),data=loads(file).at(-1);
  const flash=planImage(file,"hpm5100evk");
  assert.equal(flash.placements.find(p=>p.load===data.address).run,data.vaddr);
  assert.deepEqual(flash.placements.filter(p=>p.load==null).map(p=>p.bytes),[data.memsz-data.size]);
  file.writeUInt32LE(data.vaddr,data.at+12);
  const mixed=planImage(file,"hpm5100evk");
  assert.equal(mixed.entryLoad.type,"flash");
  assert.equal(mixed.bytes,flash.bytes);
  assert.equal(mixed.ranges.filter(r=>r.type==="ram").length,1);
  assert.deepEqual(mixed.ranges[0],{region:"DLM",type:"ram",start:data.vaddr,end:data.vaddr+data.size});
  assert.equal(mixed.ranges.filter(r=>r.type==="flash").reduce((n,r)=>n+r.end-r.start,0),flash.bytes-data.size);
});
test("地址零可以是 Flash，高地址可以是 RAM，执行位置不决定装载介质",()=>{
  const {planLoads}=require("../native/memory-map.cjs");
  const headers=[{type:1,index:0,paddr:0,vaddr:0x80000000,filesz:4,memsz:12,flags:5},
    {type:1,index:1,paddr:0x80000020,vaddr:0x80000020,filesz:8,memsz:8,flags:6}];
  const map=[{start:0,end:0x4000,type:"flash",name:"internal"},
    {start:0x80000000,end:0x80000100,type:"ram",name:"scratch"}];
  const p=planLoads(map,headers,0x80000000);
  assert.deepEqual(p.ranges.map(r=>r.type),["flash","ram"]);
  assert.equal(p.entryLoad.address,0);
  assert.equal(p.bytes,12);
  const changed=map.map(r=>({...r,type:"ram"}));
  assert.deepEqual(planLoads(changed,headers,0x80000000).ranges.map(r=>r.type),["ram","ram"]);
  assert.throws(()=>planLoads([{...map[0],type:"rom"},map[1]],headers,0x80000000),/装载/);
  assert.throws(()=>planLoads([map[0],{...map[1],bus:0}],headers.map(p=>p.index?{...p,paddr:0x80000000}:p),0x80000000),/重叠/);
});
test("连续的两个物理区间分开计划，地址空洞和 32 位越界有确切的报错",()=>{
  const {planLoads}=require("../native/memory-map.cjs");
  const loads=[{type:1,index:0,paddr:0x108,vaddr:0x108,filesz:16,memsz:16,flags:5}];
  const a={name:"A",type:"ram",start:0x100,end:0x110},b={name:"B",type:"ram",start:0x110,end:0x200};
  assert.deepEqual(planLoads([b,a],loads,0x108).ranges.map(r=>[r.region,r.end-r.start]),[["A",8],["B",8]]);
  assert.throws(()=>planLoads([a,{...b,start:0x111}],loads,0x108),/0x00000110/);
  assert.throws(()=>planLoads([a,b],[{...loads[0],paddr:0xfffffffc}],0x108),/超出范围/);
});


test("同一段跨越两种介质时两个写入器只收到自己区域内的字节",()=>{
  const {planLoads,splitPayload}=require("../native/memory-map.cjs");
  const regions=[{start:0,end:0x100,type:"flash",name:"boot"},{start:0x100,end:0x200,type:"ram",name:"work"}];
  const plan=planLoads(regions,[{type:1,index:0,paddr:0xfc,vaddr:0xfc,filesz:10,memsz:16,flags:5}],0x100);
  const payload=splitPayload(plan,[{address:0xfc,data:Buffer.from("0123456789")}]);
  assert.deepEqual(payload.flash,[{address:0xfc,data:Buffer.from("0123")}]);
  assert.deepEqual(payload.ram,[{address:0x100,data:Buffer.from("456789")}]);
  assert.equal(plan.entryLoad.type,"ram");
  assert.equal(plan.placements.at(-1).load,undefined);
  assert.throws(()=>splitPayload(plan,[{address:0xfc,data:Buffer.alloc(11)}]),/载荷/);
  assert.throws(()=>splitPayload(plan,[{address:0xfc,data:Buffer.alloc(9)}]),/载荷/);
});


test("未提供变量时优先从可写 PT_LOAD 的运行位置打开内存，支持不同命名和零地址",()=>{
  const {initialRamWindow}=require("../native/memory-map.cjs");
  const plan={ramRanges:[{name:"A",start:0,end:512},{name:"B",start:1024,end:2048}],
    placements:[{runType:"ram",run:0},{runType:"ram",run:1234}]};
  const headers=[{type:1,flags:5,vaddr:0,memsz:128},{type:1,flags:6,vaddr:1234,paddr:8192,memsz:512}];
  assert.equal(initialRamWindow(plan,[],headers).address,1232);
  assert.equal(initialRamWindow(plan,[{address:0}],headers).address,0);
  assert.equal(initialRamWindow(plan,[{address:2030}],headers).address,1920);
  assert.equal(initialRamWindow(plan,[],[]).address,0);
  assert.deepEqual(initialRamWindow({...plan,ramRanges:[{start:0,end:64}]},[],[]),{address:0,length:64});
  assert.equal(initialRamWindow({...plan,ramRanges:[]},[],[]),undefined);
});


test("按字节核对跨区 PT_LOAD、不同 VMA 边界、零地址与 32 位顶界",()=>{
  const {planLoads,splitPayload}=require("../native/memory-map.cjs");
  const width=16;
  let cases=0;
  // Move both boundaries independently. A single entry or a single flash
  // bank must never determine the writer for the whole image.
  for(const base of [0,2**32-width]){
    const vma=0x4000;
    for(const first of ["ram","flash"]){
      const second=first==="ram"?"flash":"ram";
      for(let l=1;l<width;l++)for(let v=1;v<width;v++)for(let n=1;n<=width;n++){
        const map=[
          {name:"dst1",type:"ram",start:vma+v,end:vma+width+2},
          {name:"lo",type:first,start:base,end:base+l},
          {name:"dst0",type:"ram",start:vma,end:vma+v},
          {name:"hi",type:second,start:base+l,end:base+width}
        ];
        const ph={type:1,index:3,flags:5,paddr:base,vaddr:vma,filesz:n,memsz:width+2};
        const plan=planLoads(map,[ph],vma+n-1);
        const data=Buffer.from(Array.from({length:n},(_,i)=>i+1));
        const payload=splitPayload(plan,[{address:base,data}]);
        assert.equal(plan.bytes,n);
        assert.equal(plan.entryLoad.address,base+n-1);
        assert.equal(plan.entryLoad.type,n<=l?first:second);
        const written=new Map();
        for(const [type,writes] of Object.entries(payload)){
          for(const w of writes){
            assert(w.address>=base && w.address+w.data.length<=base+n);
            for(const [i,byte] of w.data.entries()){
              const off=w.address+i-base;
              assert(!written.has(off));
              assert.equal(type,off<l?first:second);
              written.set(off,byte);
            }
          }
        }
        assert.equal(written.size,n);
        for(let off=0;off<ph.memsz;off++){
          const at=vma+off;
          const rows=plan.placements.filter(p=>p.run<=at && at<p.run+p.bytes);
          assert.equal(rows.length,1);
          const [p]=rows;
          assert.equal(p.runRegion,off<v?"dst0":"dst1");
          if(off<n){
            assert.equal(p.load+(at-p.run),base+off);
            assert.equal(p.type,off<l?first:second);
            assert.equal(written.get(off),off+1);
          }else{
            assert.equal(p.load,undefined);
            assert.equal(written.has(off),false);
          }
        }
        cases++;
      }
    }
  }
  assert.equal(cases,14400);
});

test("同芯片的不同开发板按板载容量映射外部 RAM，核选择只改变本地总线别名",()=>{
  const {boardMemoryMap}=require("../native/plan.cjs");
  const {planLoads,initialRamWindow}=require("../native/memory-map.cjs");
  const large=boardMemoryMap("hpm6750evk2",0),small=boardMemoryMap("hpm6750evkmini",0);
  const second=boardMemoryMap("hpm6750evk2",1);
  const extra=p=>p.ramRanges.find(r=>r.external);
  assert.equal(large.chip,small.chip);
  assert.equal(extra(large).end,0x42000000);
  assert.equal(extra(small).end,0x41000000);
  assert.deepEqual(extra(large),extra(second));
  assert.notEqual(large.ramRanges.find(r=>r.name==="ILM").bus,second.ramRanges.find(r=>r.name==="ILM").bus);
  assert.equal(extra(boardMemoryMap("hpm5100evk")),undefined);
  const code={index:0,type:1,paddr:0x80003000,vaddr:0x80003000,filesz:64,memsz:64,flags:5};
  const data={index:1,type:1,paddr:0x80003040,vaddr:0x40000000,filesz:12,memsz:512,flags:6};
  const noFile={index:2,type:1,paddr:0x41c00000,vaddr:0x41c00000,filesz:0,memsz:48,flags:6};
  const headers=[code,data,noFile];
  const plan=planLoads(large.memoryMap,headers,code.vaddr);
  assert.equal(plan.bytes,76);
  assert.deepEqual(plan.ranges,[{type:"flash",region:"xpi0",start:code.paddr,end:data.paddr+12}]);
  assert.equal(plan.placements.at(-1).runRegion,"SDRAM");
  assert.equal(plan.placements.at(-1).load,undefined);
  assert.throws(()=>planLoads(small.memoryMap,headers,code.vaddr),/运行地址 0x41c00000/);
  const initial=initialRamWindow({...large,...plan},[{address:data.vaddr}],headers);
  assert(initial && initial.address<extra(large).start);
});


test("启动页与驱动按实际装载区决定复位时机，外部 RAM 直接装载须保留控制器",()=>{
  const {resetStage}=require("../native/drivers.cjs");
  const core={driver:"riscv-jtag"};
  const ramRanges=[{start:0,end:0x1000},{start:0x2000,end:0x4000,external:true}];
  const local={type:"ram",start:0,end:32},external={type:"ram",start:0x2000,end:0x3000};
  const check=(...ranges)=>resetStage(core,{ranges,ramRanges});
  assert.equal(check(local),"ram");
  assert.equal(check(external),undefined);
  assert.equal(check(local,external),undefined);
  assert.equal(check({type:"flash",start:0x1000,end:0x1800},local),"flash");
  assert.equal(resetStage({}, {ranges:[local],ramRanges}),undefined);
});
