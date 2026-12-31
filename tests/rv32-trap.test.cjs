"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {decodeTrap}=require("../native/rv32-trap.cjs");
const cpu={rv:true,byAddress:new Map([[0,{file:"sdk/boot.S",line:18,mnemonic:"lw",operands:"a0, 0(a1)"}]]),
  plan:{memoryMap:[{name:"ILM",start:0,end:256},{name:"SRAM",start:256,end:512},{name:"XPI",start:0x80000000,end:0x80100000}]}};
const regs={mepc:0,mtval:0x100,mcause:5,x1:12,x2:100,mstatus:0x7888,mtvec:0x80001001,misa:0x40001104,
  mie:0x80,mip:0x800,dcsr:0x43};
test("CSR 展开只解码已有 RV32 寄存器，保留有效的零地址和目标内存区",()=>{
  const {trap,fields}=decodeTrap(cpu,regs);
  assert.equal(trap.name,"Load Access Fault");
  assert.equal(trap.kind,"exception");
  assert.equal(trap.mtval.region,"SRAM");
  assert.deepEqual(trap.mepc,{address:"0x00000000",region:"ILM",in_elf:true,file:"boot.S",line:18,instruction:"lw a0, 0(a1)"});
  assert.deepEqual(fields.mstatus,{SD:0,MIE:1,MPIE:1,MPP:"M",FS:"Dirty",MPRV:0});
  assert.deepEqual(fields.mtvec,{BASE:"0x80001000",MODE:"VECTORED"});
  assert.deepEqual(fields.dcsr,{cause:1,step:0,prv:"M"});
  assert.equal(fields.misa.Extensions,"CIM");
  assert.equal(fields.misa.I,1);
  assert.equal(fields.misa.F,0);
  assert.equal(decodeTrap(cpu,{...regs,mstatus:0x80000000}).fields.mstatus.SD,1);
  assert.equal(fields.mie.MTIE,1);
  assert.equal(fields.mip.MEIP,1);
  assert.equal(decodeTrap({...cpu,rv:false},regs),undefined);
  assert.equal(decodeTrap(cpu,{mcause:2}),undefined);
});
test("历史原因码 0 不推断已发生异常，非法指令的 mtval 不解释成目标地址",()=>{
  const cleared=decodeTrap(cpu,{...regs,mcause:0,mtval:0});
  assert.equal(cleared.trap.kind,"undetermined");
  const illegal=decodeTrap(cpu,{...regs,mcause:2});
  assert.equal(illegal.trap.name,"Illegal Instruction");
  assert.equal(illegal.trap.mtval.region,undefined);
  assert.match(illegal.trap.mtval.meaning,/指令/);
});
test("数据断点停机时保留历史定时器中断，不推断执行了当前 ELF",()=>{
  // Synthetic snapshots keep the debug stop independent of the last trap.
  const halt={reason:"数据断点",pc:"0x00001000",
    registers:{...regs,mcause:0x80000007,mepc:0x800099dc,mtval:0}};
  const ecall={...regs,mcause:11,mepc:0x2d08,mtval:0};
  const {trap}=decodeTrap(cpu,halt.registers);
  assert.match(halt.reason,/数据断点/);
  assert.equal(trap.code,7);
  assert.equal(trap.kind,"interrupt");
  assert.equal(trap.mepc.address,"0x800099DC");
  assert(!trap.mepc.in_elf);
  assert.equal(trap.mepc.region,"XPI");
  assert.notEqual(trap.mepc.address,halt.pc);
  const second=decodeTrap(cpu,ecall).trap;
  assert.equal(second.code,11);
  assert.equal(second.kind,"exception");
});

test("A language change reuses the original CSR capture, including a locale-specific trap name", t=>{
  const locale=require("../prototype/i18n.js");
  const {annotations}=require("../native/cpu-registers.js");
  t.after(()=>locale.apply("zh-CN","auto"));
  const snapshot=decodeTrap(cpu,{...regs,mcause:0x80000007,mstatus:0x1000});
  const saved=structuredClone(snapshot);
  assert.equal(annotations(snapshot,"mcause")["含义"],"M 模式定时器中断");
  locale.apply("en");
  assert.equal(annotations(snapshot,"mcause").Meaning,"M-mode timer interrupt");
  assert.equal(annotations(snapshot,"mtval").Meaning,"Additional information");
  assert.equal(annotations(snapshot,"mepc").Source,"boot.S:18");
  assert.equal(annotations(snapshot,"mstatus").MPP,"Reserved");
  assert.equal(locale.text.value(snapshot.trap,"name"),"M-mode timer interrupt");
  assert.deepEqual(snapshot,saved);
  const unknown=decodeTrap(cpu,{...regs,mcause:0x80000037,mepc:0x200});
  locale.apply("zh-CN");
  assert.equal(annotations(unknown,"mcause")["含义"],"中断 55");
  assert.equal(annotations(unknown,"mepc")["区域"],"未收录");
});
