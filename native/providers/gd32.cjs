// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Match probex-targets/gd32vw553.rs. The shared TAP ID cannot identify density.
const targets=new Map();
function add(chip,name){
  const backendBoard=name??chip,board=backendBoard.toLowerCase(),isa="RV32IMAC";
  const core={id:"hart0",label:"Hart 0",hart:0,machine:243,isa,driver:"riscv-jtag",
    connection:{mode:"riscv",transport:"jtag",hart:0},attach:true,launch:true};
  targets.set(board,{board,backendBoard,provider:"gd32",vendor:"GigaDevice",family:"GD32VW553",
    chip,part:chip,name,isa,arch:"RISCV_RV32",core:isa,cores:[core],extensions:[],harts:[0],
    idcode:0x10307a6d,transport:"RiscvJtag",cjtag:true,clockMHz:5,clocks:[5,2],
    flashBase:0x08000000,flashSizeKB:chip.endsWith("IQ6")||chip.endsWith("IQ7")?2048:4096});
}
for(const pkg of ["H","K"])for(const density of ["I","M"])for(const grade of [6,7])
  add("GD32VW553"+pkg+density+"Q"+grade);
add("GD32VW553HMQ7","GD32VW553H-EVAL");
add("GD32VW553KMQ7","GD32VW553K-START");
function memory({flashBase,flashSizeKB},{hart}){
  return {hart,memoryMap:[
    {name:"Main Flash",type:"flash",start:flashBase,end:flashBase+flashSizeKB*1024,loader:"gd32vw553",sectorSize:4096},
    {name:"SRAM",type:"ram",start:0x20000000,end:0x20048000,bus:0x20000000},
    {name:"SRAM (shared)",type:"ram",start:0x20048000,end:0x20050000,bus:0x20048000}
  ]};
}
const entries=()=>[...targets.values()];
module.exports={boards:entries().filter(t=>t.name),entries,describe:id=>targets.get(id),memory};
