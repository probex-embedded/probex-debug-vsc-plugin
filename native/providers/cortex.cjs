// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const fs=require("node:fs");
const {brotliDecompressSync}=require("node:zlib");
const {armIsa}=require("../architectures.cjs");

// Keep the resolved device/loader data local. Listing a device or browsing
// an ELF never opens a probe. APSEL is supplied by the selected processor.
let cache;
function load(){
  if(cache)return cache;
  const {maps,targets}=JSON.parse(brotliDecompressSync(fs.readFileSync(require.resolve("./cortex-m.json.br"))));
  const byId=new Map(targets.map(t=>[t.id,t]));
  return cache={maps,targets,byId};
}
function describe(id){
  const t=load().byId.get(id);
  if(!t)return;
  const cores=t.cores.map(c=>{
    const detail=t.cores.length>1 && c.processor?c.processor+" · ":"";
    const label=detail+c.name+" · AP"+c.ap;
    const swd=(c.swd || c.dfpLaunch || c.apv2) && Number.isInteger(c.ap) && c.ap>=0 && c.ap<256;
    return {id:c.id,label,access:label,ap:c.ap,name:c.name,isa:armIsa[c.name],processor:c.processor,
      machine:40,jtag:c.jtag,bypass:c.bypass,map:c.map,programCore:c.programCore,banks:c.banks,
      ...(swd && {driver:"cortex-swd",attach:!!(c.swd || c.apv2),launch:!!(c.swd || c.dfpLaunch || c.apv2 && c.banks?.length) && c.programCore!==false,
        connection:{mode:"arm_swd",transport:"swd",ap:c.ap,...(c.dfpLaunch && {dfpLaunch:true}),...(c.apv2 && {apv2:c.apv2})}})};
  });
  return {provider:"cortex",board:t.id,name:t.name,chip:t.chip,part:t.part??t.chip,vendor:t.vendor,
    family:t.family,cores,arch:"ARM_CORTEX_M",isa:cores[0].isa,core:cores[0].name,
    clocks:[5,10,2,1],clockMHz:5};
}
function memory(device,core){
  const names={ram:0,flash:0};
  const memoryMap=load().maps[core.map].map(([type,start,end,bus])=>{
    const matching=type==="flash" && core.banks?.filter(b=>b.start===start && b.end===end);
    const name=matching?.length===1?matching[0].name:(type==="ram"?"SRAM":"Flash")+names[type]++;
    return {name,type,start,end,...(bus==null?{}:{bus})};
  });
  return {ap:core.ap,processor:core.processor,flashBanks:core.banks??[],memoryMap};
}
module.exports={describe,entries:()=>load().targets,memory};

