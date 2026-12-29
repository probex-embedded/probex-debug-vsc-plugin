// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {parseElfBinary}=require("../prototype/decoder.js");
const Elf=require("../prototype/elf.js");
const {elfRtt}=require("./elf-rtt.cjs");
const {planLoads}=require("./memory-map.cjs");
const {extractElfFlashSegments}=require("./insight-plan.cjs");
const {boards,boardMemoryMap}=require("./catalog.cjs");
const {architecture}=require("./architectures.cjs");

function planImage(bytes,board,selection){
  Elf.validate(bytes);
  return planFirmware(parseElfBinary(bytes,"firmware.elf"),board,selection);
}

function planFirmware(elf,board,selection,image,request){
  const target=boardMemoryMap(board,selection);
  const arch=architecture(target.machine);
  if(elf.header.machine!==arch.machine)throw pxText.error("请选择与 {0} 目标匹配的 ELF 文件",arch.name);
  const checked=Elf.check(image??Elf.describeImage(elf,"firmware.elf",elf.rawBytes.byteLength),target);
  if(!checked.ok)throw pxText.error(checked.diagnostic);
  // An instruction address is normalized by the architecture. File offsets,
  // load addresses and data symbols are always taken verbatim from the ELF.
  const entry=arch.codeAddress(elf.header.entryPoint);
  const symbol=elf.symbols.find(s=>s.name==="main" && s.type==="FUNC" && s.sectionIndex);
  const main=symbol && arch.codeAddress(symbol.value);
  // A debugger can use symbols even when the loader cannot place this ELF.
  // Keep local segment information for browsing, without creating a payload.
  let layout;
  try{layout=planLoads(target.memoryMap,elf.programHeaders,entry)}
  catch(error){
    if(request!=="attach")throw error;
    layout={bytes:0,ranges:[],placements:[],loadIssue:error.message};
  }
  const segments=request==="attach"?[]:extractElfFlashSegments(elf,undefined,arch.machine);
  return {...target,entry,main,...elfRtt(elf,target),...layout,
    segments:segments.map(({address,data})=>({address,data:Buffer.from(data)}))};
}
module.exports={boards,boardMemoryMap,planImage,planFirmware};
