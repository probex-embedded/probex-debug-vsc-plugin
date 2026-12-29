// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {decodeArmFault,decodeExcReturn,findArmStoreWriter,armExceptionFrameLayout,classifyArmExceptionReturn}=require("./insight-live.cjs");
const {hex}=require("../prototype/session.js");
const exceptions={2:"NMI",3:"HardFault",4:"MemManage",5:"BusFault",6:"UsageFault",
  7:"SecureFault",11:"SVCall",12:"DebugMonitor",14:"PendSV",15:"SysTick"};

// Follow Insight's readArmFaultFrame scan for a handler prologue. Use the
// selected AP's RAM ranges, not the flash programming address space.
async function stackedFrame(t,board,regs,context,cfsr){
  // Do not interpret a banked SP without knowing which security view it belongs to.
  if(cfsr&0x103838 || context.armv8m && !context.trustZone && board.protocol?.apView!=="disabled")return;
  const domain=context.trustZone?(regs.lr&64?"secure":"non-secure"):undefined;
  const sp=domain?await board.faultStack(domain,!!(regs.lr&4)):regs.lr&4?regs.psp:regs.msp??regs.sp;
  if(!sp || sp%4)return;
  const ram=t.plan.ramRanges?.find(r=>sp>=r.start && sp+32<=r.end);
  if(!ram)return;
  const scan=0x100;
  const length=Math.min(ram.end-sp,scan+0x28+0x68+4)&~3;
  const bytes=domain?await board.stackBytes(domain,sp,length):await board.cpuBytes(sp,length);
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  for(let offset=0;offset<=scan && offset+32<=bytes.length;offset+=4){
    if((sp+offset)%8)continue;
    const layout=armExceptionFrameLayout(regs.lr,context,bytes.subarray(offset));
    if(!layout)continue;
    const word=at=>view.getUint32(offset+at,true);
    const xpsr=word(layout.xpsrOffset),pc=word(layout.pcOffset),lr=word(layout.lrOffset);
    if(!(xpsr&0x1000000) || !!(xpsr&511)===!!(regs.lr&8) || pc&1 || lr===0xffffffff)continue;
    const row=t.byAddress.get(pc);
    return {domain,pc:hex(pc),lr:hex(lr),sp:hex(sp+offset),xpsr:hex(xpsr),kind:layout.kind,
      file:row?.file?.split(/[\\/]/).at(-1),line:row?.line,
      instruction:row && [row.mnemonic,row.operands].filter(Boolean).join(" ")};
  }
}

// IPSR describes execution at the stop. It does not establish why the
// debugger halted. Preserve breakpoint attribution independently.
async function exceptionContext(t,board,regs){
  const ipsr=regs.xpsr&511;
  if(!ipsr)return;
  const name=exceptions[ipsr]??(ipsr>=16?"IRQ"+(ipsr-16):"Exception "+ipsr);
  const result={name,ipsr};
  const context={armv8m:t.plan.isa?.startsWith("Armv8"),trustZone:t.trustZone===true || ["secure","non-secure"].includes(board.protocol?.apView)};
  if(["basic","extended-fpu"].includes(classifyArmExceptionReturn(regs.lr,context)))
    result.exc_return=decodeExcReturn(regs.lr);
  if(ipsr<3 || ipsr>7 || !board.exact ||
     !["Armv7-M","Armv7E-M","Armv8-M Mainline","Armv8.1-M Mainline"].includes(t.plan.isa))return result;
  // One MEM-AP batch on a stopped fault handler. Never clear sticky flags.
  try{
    const [cfsr,hfsr,dfsr,mmfar,bfar]=await board.exact([0xe000ed28,0xe000ed2c,0xe000ed30,0xe000ed34,0xe000ed38]);
    let sfsr,sfar;
    if(context.armv8m && board.protocol?.apView==="secure"){
      try{[sfsr,sfar]=await board.exact([0xe000ede4,0xe000ede8])}
      catch(e){result.security_unavailable=e.message}
    }
    const report=decodeArmFault({cfsr,hfsr,dfsr,mmfar,bfar,sfsr,sfar,excReturn:result.exc_return?regs.lr:null});
    result.status={cfsr:hex(cfsr),hfsr:hex(hfsr),dfsr:hex(dfsr)};
    if(Number.isInteger(sfsr))result.status.sfsr=hex(sfsr);
    if(sfsr&64 && Number.isInteger(sfar))result.status.sfar=hex(sfar);
    if(cfsr&128)result.status.mmfar=hex(mmfar);
    if(cfsr&0x8000)result.status.bfar=hex(bfar);
    result.flags=report.flags.filter(f=>f.active).map(f=>f.register+"."+f.name);
    if(result.exc_return && !(sfsr&0xa0))result.stacked=await stackedFrame(t,board,regs,context,cfsr);
  }catch(e){result.unavailable=e.message}
  return result;
}

// DWT reports the PC after the access. Limit Insight's candidate search
// to the two possible Thumb instruction lengths, even for very large ELFs.
function storeWriter(t,scene,point){
  if(point.accessType==="read" || point.evidence?.access?.write===false)return;
  const instructions=[2,4].map(size=>t.byAddress.get(scene.pc-size)).filter(row=>row?.bytesHex)
    .map(row=>({...row,bytesHex:row.bytesHex.replaceAll(" ","")}));
  const writer=findArmStoreWriter({instructions},scene.registers,scene.pc,Number(point.address),point.size);
  if(!writer)return;
  const row=t.byAddress.get(writer.pc);
  return {pc:hex(writer.pc),address:hex(writer.address),width:writer.width,
    instruction:[row.mnemonic,row.operands].join(" "),file:row.file?.split(/[\\/]/).at(-1),line:row.line};
}
module.exports={exceptionContext,storeWriter};
