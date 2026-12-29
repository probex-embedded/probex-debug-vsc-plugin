// SPDX-License-Identifier: BSD-3-Clause
// ABI mapping symbols apply only to their own section. Split before decoding
// so the last two bytes of a pool cannot consume the next Thumb or RV32 opcode.
"use strict";
const armMapping=/^\$([tda])(?:\.|$)/;
const rvMapping=/^\$(d|x(?:rv\d+[^.]*)?)(?:\.|$)/;
function mapping(symbol,arch){
  if(symbol.type!=="NOTYPE" || symbol.bind!=="LOCAL")return;
  const match=(arch==="ARM_CORTEX_M"?armMapping:rvMapping).exec(symbol.name);
  if(match)return match[1][0];
}
function codeRanges(section,symbols,arch){
  const base=section.addr,length=section.data.byteLength;
  const changes=new Map(),data=[];
  for(const sym of symbols){
    if(sym.sectionIndex!==section.index)continue;
    const start=sym.value-base;
    if(start<0 || start>=length)continue;
    const kind=mapping(sym,arch);
    if(kind)changes.set(start,kind==="x" || kind==="t");
    if(sym.type==="OBJECT" && sym.size>0 && start+sym.size<=length)
      data.push([start,start+sym.size]);
  }
  let code=true,at=0;
  for(const [offset,next] of [...changes].sort(([a],[b])=>a-b)){
    if(!code && at<offset)data.push([at,offset]);
    at=offset;
    code=next;
  }
  if(!code)data.push([at,length]);
  const spans=[];
  // Both supported instruction sets require at least halfword alignment.
  const align=offset=>offset+(base+offset)%2;
  let cursor=align(0);
  for(const [from,to] of data.sort(([a],[b])=>a-b)){
    if(cursor+2<=from)spans.push([cursor,from]);
    cursor=Math.max(cursor,align(to));
  }
  if(cursor+2<=length)spans.push([cursor,length]);
  return spans;
}
module.exports={mapping,codeRanges};
