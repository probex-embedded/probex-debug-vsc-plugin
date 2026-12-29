// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
// Same name order and definition kinds as probex-symbols::find_rtt_control_block.
// Only use the selected ELF. Never scan all RAM or use a previous session's block.
const rttSymbols=["_SEGGER_RTT","SEGGER_RTT"];
function elfRtt(elf,plan){
  for(const name of rttSymbols){
    const defs=elf.symbols.filter(s=>s.name===name && s.sectionIndex && ["OBJECT","NOTYPE"].includes(s.type));
    if(!defs.length)continue;
    const address=defs[0].value;
    if(defs.some(s=>s.value!==address))
      return pxText.field("rttError",pxText.message("ELF 中 {0} 对应多个地址，无法确定 RTT 控制块",name));
    const size=Math.max(...defs.map(s=>s.size??0));
    const length=Math.max(48,size);
    for(const s of defs){
      const section=elf.sections.find(sec=>sec.index===s.sectionIndex);
      if(address%4 || !(section?.flags&2) || address<section.addr || address+length>section.addr+section.size ||
         size && size<48 || !plan.ramRanges.some(r=>r.start<=address && address+length<=r.end))
        return pxText.field("rttError",pxText.message("{0} 没有指向完整的 RAM RTT 控制块",name));
    }
    return {rtt:address,rttSize:size,rttSymbol:name};
  }
  return {};
}
module.exports={elfRtt,isRttSymbol:name=>rttSymbols.includes(name)};
