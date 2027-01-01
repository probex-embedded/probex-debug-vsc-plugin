// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {targetVendors,searchTargets,findTarget,boardMemoryMap,capabilities}=require("../native/catalog.cjs");
const {createBoard}=require("../native/drivers.cjs");
const {resolveDevice}=require("../native/devices.cjs");
const {coverage}=require("../scripts/bundle-catalog.cjs");
const {hardwareImage,buildTarget}=require("../native/targets.cjs");
const {DebugInfo}=require("../native/debug-info.cjs");
const {architecture}=require("../native/architectures.cjs");
const file=id=>require.resolve("../fixtures/"+id+".elf");
function named(name){
  const hit=searchTargets(name).rows[0];
  assert.equal(hit.name,name);
  return findTarget(hit.id);
}

test("厂商选择器将 HPMicro 置顶，其余厂商去重并保持原排序",()=>{
  const [first,...others]=targetVendors();
  assert.equal(first,"HPMicro");
  assert(!others.includes(first));
  assert(others.includes("STMicroelectronics"));
  assert.deepEqual(others,[...new Set(others)].sort((a,b)=>a.localeCompare(b)));
});

test("按芯片、板名、厂商和内核检索，保留同名料号的目录身份",()=>{
  const a=searchTargets("CY8C624ABZI-S2D44").rows.filter(d=>!d.name);
  assert(new Set(a.map(t=>t.vendor)).size>1);
  assert.equal(new Set(a.map(t=>t.id)).size,a.length);
  const b=searchTargets("STMicroelectronics Cortex-M4 NUCLEO-F411RE");
  assert(b.rows.some(d=>d.chip==="STM32F411RE"));
  assert.equal(named("HPM5100EVK").chip,"HPM5151");
  const {total,rows}=searchTargets("Cortex-M",10);
  assert(total>1000);
  assert.equal(rows.length,10);
});

test("同板两个 AP 分别选核、校验 ELF、生成物理装载计划，不靠文件名或默认 Hart",()=>{
  const target=named("CY8CEVAL-062S2");
  assert.deepEqual(target.cores.map(c=>c.ap).sort(),[1,2]);
  for(const [ap,id,expected] of [[1,"cm0plus","Armv6-M"],[2,"cm4","Armv7E-M"]]){
    const selected=target.cores.find(c=>c.ap===ap);
    const image=hardwareImage(file(id),target.board,selected.id);
    const {plan}=image;
    assert.equal(plan.ap,ap);
    assert.equal(plan.hart,undefined);
    assert.equal(plan.isa,expected);
    assert.equal(plan.entry,image.codeEntry);
    assert(plan.ranges.every(r=>r.type==="flash" && r.start>=0x10000000));
    assert.deepEqual(capabilities(selected),{attach:true,launch:ap===1});
    const live=resolveDevice({board:target.board,coreId:selected.id,probe:"PXLITE-TEST",request:"attach"});
    assert.deepEqual(live.connection,{mode:"arm_swd",transport:"swd",ap});
    assert.equal(live.driver,"cortex-swd");
    const view=buildTarget({request:"offline"},null,7,image);
    assert.equal(view.coreId,selected.id);
    assert.equal(view.probe,undefined);
    assert.equal(view.binding.includes(view.coreId),true);
    assert.equal(view.offline,true);
    if(ap!==1)assert.throws(()=>resolveDevice({board:target.board,coreId:selected.id,probe:"PXLITE-TEST",request:"launch"}),/不支持/);
    assert.throws(()=>createBoard({...view,request:"attach",driver:"riscv-jtag"}),/尚未接入/);
  }
  const scripted=named("NUCLEO-F411RE");
  assert.deepEqual(capabilities(scripted.cores[0]),{attach:false,launch:true});
  assert.throws(()=>resolveDevice({board:scripted.board,probe:"PXLITE-TEST",request:"attach"}),/不支持此操作/);
  const low=target.cores.find(c=>c.ap===1);
  assert.throws(()=>hardwareImage(file("cm4"),target.board,low.id),/不支持/);
  assert.throws(()=>boardMemoryMap(target.board,1),/Hart/);
  assert.throws(()=>boardMemoryMap("hpm5100evk",low.id),/目标核/);
  assert.throws(()=>hardwareImage(file("hpm5151"),target.board,low.id),/Cortex-M/);
});

test("同一个 ELF 地址的含义由映射确定，零地址可属于 Flash、SRAM 或空洞",()=>{
  const atZero=name=>boardMemoryMap(named(name).board).memoryMap.find(r=>r.start===0)?.type;
  assert.equal(atZero("HPM5100EVK"),"ram");
  assert.equal(atZero("NUCLEO-F411RE"),undefined);
  const nordic=searchTargets("nRF52840_xxAA").rows.find(r=>!r.name);
  assert(nordic);
  const n=boardMemoryMap(nordic.id);
  assert.equal(n.memoryMap.find(r=>r.start===0)?.type,"flash");
  const other=boardMemoryMap(named("NUCLEO-F411RE").board);
  assert.equal(other.memoryMap.find(r=>r.type==="flash").start,0x08000000);
  assert.equal(other.memoryMap.find(r=>r.type==="flash").end,0x08080000);
});

test("设备目录的窗口去重，保留总线别名，拒绝矛盾的介质类型",()=>{
  const range={start:32,size:32};
  const spec={boards:{test:{banks:[0]}},memory_regions:[{kind:"ram",range}],flash_banks:[
    {name:"code",windows:[{start:0,size:32}]},
    {name:"mirror",windows:[{start:64,size:32}],physical_start:0}
  ]};
  assert.deepEqual(coverage(spec),[["flash",0,32],["ram",32,64],["flash",64,96,0]]);
  assert.deepEqual(coverage(spec,{name:"test"}),[["flash",0,32],["ram",32,64]]);
  spec.memory_regions.push({kind:"flash",range});
  assert.equal(coverage(spec),undefined);
});

test("Insight 读取真实 Thumb ELF 时用 r13 展开栈，表达式按 Cortex-M 寄存器命名",async()=>{
  const d=named("CY8CEVAL-062S2");
  for(const core of d.cores){
    const image=hardwareImage(file(core.ap===1?"cm0plus":"cm4"),d.board,core.id);
    const t=buildTarget({request:"offline"},null,1,image);
    const arch=architecture(t.image.machine);
    const registers=Object.fromEntries(arch.registers.map((key,i)=>[key,i]));
    const pc=t.entry,sp=t.plan.ramRanges[0].start+0x1000;
    Object.assign(registers,{sp,pc,lr:0});
    let reads=0;
    const info=new DebugInfo(t,{async cpuBytes(address,length){
      assert.equal(address,sp);reads++;return Buffer.alloc(length);
    }});
    const scene={pc,registers};
    const warning=await info.capture(scene);
    assert.equal(warning,undefined);
    assert.equal(info.active,true);
    assert.equal(reads,1);
    assert.equal(info.frame().sp,sp);
    const read=async expr=>(await info.evaluate(info.frame(),expr)).result;
    assert.equal(await read("$r13 + $r2"),String(sp+2));
    assert.equal(await read("$sp + $r7"),String(sp+7));
    assert.equal(await read("$pc + $lr"),String(pc));
    assert.equal(await read("$a1 + $a2 + $a3 + $a4"),"6");
    assert.equal(await read("$v1 + $v2 + $v3 + $v4 + $v5 + $v6 + $v7 + $v8"),"60");
    assert.equal(await read("$IP + $fp + $sb + $tr"),"41");
    await assert.rejects(read("$a0"),/AAPCS32.*r0–r3.*a1–a4/);
    await assert.rejects(read("$x2"));
  }
});


test("ELF 中的代码段可混有常量池、短对象与其他节的标记，不把数据解码为指令",()=>{
  const {codeRanges}=require("../scripts/elf-code-ranges.cjs");
  const sec={index:1,addr:0,data:Buffer.alloc(64)};
  const mark=(value,name,sectionIndex=1)=>({sectionIndex,name,value,type:"NOTYPE",bind:"LOCAL"});
  for(const [arch,x] of [["RISCV_RV32","$xrv32i2p1_c2p0"],["ARM_CORTEX_M","$t.0"]]){
    const symbols=[mark(24,x),mark(1,"$d",2),mark(12,"$d.8"),mark(0,x),
      {...mark(40,"count"),type:"OBJECT",size:3},mark(56,"$d")];
    assert.deepEqual(codeRanges(sec,symbols,arch),[[0,12],[24,40],[44,56]]);
    assert.deepEqual(codeRanges(sec,[mark(0,"$d")],arch),[]);
    assert.deepEqual(codeRanges(sec,[],arch),[[0,64]]);
  }
});

test("探针上报的各接口频率独立，扫描链参数来自目标目录",()=>{
  const probe="PXLITE-TEST";
  const probeFirmware={serial:probe,capabilities:{
    available_transports:["jtag4_wire","cjtag2_wire_oscan1"],
    frequencies_hz:[10000000],cjtag_frequencies_hz:[125000],
    arm_swd:{frequencies_hz:[500000]},arm_jtag:{frequencies_hz:[2000000]}
  }};
  const select=(board,debugInterface,clockMHz)=>resolveDevice({board,probe,probeFirmware,debugInterface,clockMHz,request:"attach"});
  const arm="device:stmicroelectronics:stm32f103ze";
  assert.equal(select(arm,"swd").clock,0.5);
  assert.equal(select(arm,"swd",5).clock,0.5);
  assert.equal(select(arm,"jtag").connection.bypass_ir_bits,5);
  assert.throws(()=>select(arm,"jtag",0.5),/时钟/);
  assert.equal(select("hpm5100evk","cjtag").clock,0.125);
  assert.equal(select("hpm5100evk","jtag").clock,10);
  assert.throws(()=>select(arm,"cjtag"),/调试接口/);
});
