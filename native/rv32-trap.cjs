// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const rv=require("./cpu-registers.js").forMachine(243);
const {decodeRiscvFault}=require("./insight-live.cjs");
const {hex}=require("../prototype/session.js");
const {regionAt}=require("./memory-map.cjs");
const interrupts={1:"S 模式软件中断",3:"M 模式软件中断",5:"S 模式定时器中断",
  7:"M 模式定时器中断",9:"S 模式外部中断",11:"M 模式外部中断"};
const privilege=["U","S","保留","M"];
const bit=(value,index)=>(value>>>index)&1;

// mcause/mepc are historical CSR contents. An independent debug trigger can
// stop a completely different instruction, including after an mret or reset.
function decodeTrap(target,regs){
  if(!target.rv || !["mcause","mepc","mtval","mstatus","mtvec","x1","x2"].every(k=>Number.isInteger(regs[k])))return;
  const {mcause,mepc,mtval,mstatus,mtvec}=regs;
  const irq=!!bit(mcause,31),code=mcause&0x7fffffff;
  const report=decodeRiscvFault({mcause,mepc,mtval,mstatus,mtvec,savedContext:{ra:regs.x1,sp:regs.x2}});
  const flag=id=>report.flags.find(f=>f.id===id);
  const cause=irq?pxText.message(interrupts[code]??"中断 {0}",code):
    !code?pxText.message("原因码 0，可能为初始值"):report.exceptionName;
  const name=pxText.render(cause);
  const hint=!irq && code?flag("rv-code-"+code)?.summary:undefined;
  const address=mepc>>>0,value=mtval>>>0;
  const row=target.byAddress.get(address);
  const memoryMap=target.plan?.memoryMap??[];
  const location={address:hex(address),region:regionAt(memoryMap,address)?.name,in_elf:!!row};
  if(row)Object.assign(location,{file:row.file?.split(/[\\/]/).at(-1),line:row.line,
    instruction:[row.mnemonic,row.operands].filter(Boolean).join(" ")});
  const isAddress=!irq && [1,4,5,6,7,12,13,15].includes(code);
  const meaning=pxText.message(irq || !code || !value?"附加信息":code===2?"可能的指令编码":isAddress?"相关地址":"附加信息");
  const detail=pxText.render(meaning);
  const bank=value && isAddress?regionAt(memoryMap,value)?.name:undefined;
  const trap={kind:irq?"interrupt":code?"exception":"undetermined",code,...pxText.field("name",cause),hint,mcause:hex(mcause>>>0),
    mepc:location,mtval:{value:hex(value),...pxText.field("meaning",meaning),region:bank},source:"saved_csrs"};
  const mode=mtvec&3;
  const values=name=>Object.fromEntries(rv.bitFields(name,regs[name]).map(f=>[f.name,f.value]));
  const status=values("mstatus");
  const fields={
    mcause:{Interrupt:irq?1:0,Code:code,"含义":name},
    mepc:{"区域":location.region??pxText("未收录"),"当前 ELF":location.in_elf?location.instruction:pxText("没有对应指令"),
      ...(location.file && {"源码":location.file+":"+location.line})},
    mtval:{"含义":detail,...(bank && {"区域":bank})},
    mstatus:{...status,MPP:pxText(privilege[status.MPP]),
      FS:flag("rv-mstatus-fs").name.slice(3)},
    mtvec:{BASE:hex((mtvec&~3)>>>0),MODE:mode<2?flag("rv-mtvec-mode").name:mode}
  };
  if(Number.isInteger(regs.dcsr))fields.dcsr={...values("dcsr"),prv:pxText(privilege[regs.dcsr&3])};
  if(Number.isInteger(regs.misa))fields.misa={...values("misa"),Extensions:
    [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].filter((_,i)=>bit(regs.misa,i)).join("")||pxText("未声明")};
  for(const name of ["mie","mip"])if(Number.isInteger(regs[name]))fields[name]=values(name);
  // Keep the source arguments of generated labels, separate from symbols,
  // file names, instruction text and raw values in the immutable stop.
  const annotations={mcause:{"含义":cause},mtval:{"含义":meaning},mepc:{},
    mstatus:{MPP:pxText.message(privilege[status.MPP])}};
  if(!location.region)annotations.mepc["区域"]=pxText.message("未收录");
  if(!location.in_elf)annotations.mepc["当前 ELF"]=pxText.message("没有对应指令");
  if(fields.dcsr)annotations.dcsr={prv:pxText.message(privilege[regs.dcsr&3])};
  if(fields.misa && !(regs.misa&0x3ffffff))annotations.misa={Extensions:pxText.message("未声明")};
  return {trap,fields,annotations};
}
module.exports={decodeTrap};
