// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const CpuRegisters=require("./cpu-registers.js");

// An ELF machine describes instruction and register semantics, not the probe,
// board, memory layout or transport. Core selection is independent of ELF names.
const armIsa={
  "Cortex-M0":"Armv6-M","Cortex-M0+":"Armv6-M","Cortex-M1":"Armv6-M",
  "Cortex-M3":"Armv7-M","Cortex-M4":"Armv7E-M","Cortex-M7":"Armv7E-M",
  "Cortex-M23":"Armv8-M Baseline","Cortex-M33":"Armv8-M Mainline",
  "Cortex-M35P":"Armv8-M Mainline","Cortex-M52":"Armv8.1-M Mainline",
  "Cortex-M55":"Armv8.1-M Mainline","Cortex-M85":"Armv8.1-M Mainline"
};

const riscv={
  registers:CpuRegisters.forMachine(243).names,
  decodeTrap:require("./rv32-trap.cjs").decodeTrap,
  machine:243, name:"RV32 · RISC-V", stackPointer:"x2",
  codeAddress:value=>value,
  register:CpuRegisters.forMachine(243).normalize,
  decoder:isa=>isa.includes("C")?"RV32 + C":"RV32"
};
const cortex={
  registers:CpuRegisters.forMachine(40).names,
  contextRegisters:regs=>Object.fromEntries(Object.entries(regs).map(([name,value])=>{
    const key=cortex.register(name);
    return [key==="xpsr"?"xPSR":key.toUpperCase(),value];
  })),
  context:target=>({arm:{armv8m:target.isa?.startsWith("Armv8")===true,trustZone:target.trustZone===true}}),
  isSingle:CpuRegisters.forMachine(40).isSingle,
  machine:40, name:"Cortex-M", stackPointer:"sp",
  // Thumb bit belongs to entry/function pointers. Never clear it on data.
  codeAddress:value=>(value & ~1)>>>0,
  register:CpuRegisters.forMachine(40).normalize,
  decoder:isa=>["Armv6-M","Armv8-M Baseline"].includes(isa)?"Thumb":"Thumb-2"
};
const machines=new Map([riscv,cortex].map(a=>[a.machine,a]));
function architecture(machine){
  const result=machines.get(machine);
  if(!result)throw pxText.error("尚不支持 ELF 机器类型 {0}",machine);
  return result;
}

module.exports={architecture,armIsa};

