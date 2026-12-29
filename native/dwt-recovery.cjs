// SPDX-License-Identifier: BSD-3-Clause
"use strict";

// Same writable fields as ProbeX tunnel_arm_native::dwt_function_mask.
// FUNCTION.MATCHED is read-to-clear, never part of a configuration.
const DEMCR=0xe000edfc,TRACE=1<<24,CTRL=0xe0001000;
const base=i=>CTRL+32+i*16;
const fields=b=>{
  const isa=b.target.plan.isa;
  return isa?.startsWith("Armv8")?0xc3f:isa==="Armv6-M"?15:0xffdaf;
};
async function readSlots(b,slots,mask){
  if(!slots.length)return [];
  const v8=mask===0xc3f;
  const words=await b.exact(slots.flatMap(i=>v8?[base(i),base(i)+8]:[base(i),base(i)+4,base(i)+8]));
  return slots.map((slot,i)=>{
    const j=i*(v8?2:3);
    return {slot,comp:words[j],mask:v8?0:words[j+1]&31,fn:words[j+(v8?1:2)]&mask};
  });
}
async function trace(b,enable){
  const [demcr]=await b.exact([DEMCR]);
  const next=(enable?demcr|TRACE:demcr&~TRACE)>>>0;
  if(next!==demcr)await b.writeWord(DEMCR,next);
}
async function prepare(b,point){
  const [demcr]=await b.exact([DEMCR]);
  const borrowed=!(demcr&TRACE);
  if(borrowed)await trace(b,true);
  try{
    const [ctrl]=await b.exact([CTRL]);
    const mask=fields(b);
    const used=new Set(b.dwt?.groups.flatMap(g=>g.before.map(v=>v.slot)));
    const original=[];
    const v8=mask===0xc3f,linked=v8 && point.size>4;
    // Match tunnel_arm_native's first free slot and limit-comparator rule.
    // Stop at the first usable candidate instead of reading the full DWT.
    let candidate=-1;
    for(let i=0;i<(ctrl>>>28);i++){
      if(used.has(i)){
        if(candidate>=0)break;
        continue;
      }
      const [raw]=await b.exact([base(i)+8]);
      const fn=raw&mask,id=raw>>>27;
      if(candidate>=0){
        if(![3,7,11].includes(fn&15))break;
        candidate=-1;
      }
      if(fn&15)continue;
      const [comp,range]=await b.exact(v8?[base(i)]:[base(i),base(i)+4]);
      original.push({slot:i,comp,mask:v8?0:range&31,fn});
      if(linked)continue;
      if(!v8 || (id>=8 && id<=11) || (id>=24 && !(id&1)))candidate=i;
      if(!v8)break;
    }
    return {original,mask,borrowed,candidate};
  }finally{
    // Let the native allocator own the enable bit during normal detach.
    if(borrowed)await trace(b,false);
  }
}
// Persist the expected change before installation. Replace the intent with
// the actual slot and writable fields as soon as a receipt arrives.
async function arm(b,point,snapshot){
  const {candidate,mask,original,borrowed}=snapshot;
  if(candidate<0)return;
  const before=original.find(v=>v.slot===candidate);
  const v8=mask===0xc3f,width=Math.log2(point.size);
  const match=(v8?{read:6,write:5,readWrite:4}:{read:5,write:6,readWrite:7})[point.accessType];
  const after={slot:candidate,comp:point.address,mask:v8?0:width,fn:v8?(width<<10)|16|match:match};
  const saved=b.dwt??{dpidr:b.target.dpidr,mask,borrowed,groups:[]};
  await b.target.fpbState.update(b.dwtKey,{...saved,groups:[...saved.groups,
    {address:point.address,before:[before],after:[after]}]});
}
async function record(b,point,slot,snapshot){
  const {original,mask,borrowed}=snapshot;
  const count=mask===0xc3f && point.size>4?2:1;
  const before=original.filter(v=>v.slot>=slot && v.slot<slot+count);
  if(before.length!==count || before.some(v=>v.fn&15))return;
  const after=await readSlots(b,before.map(v=>v.slot),mask);
  if(after[0].comp!==point.address || !(after[0].fn&15))return;
  return persist(b,point,mask,borrowed,before,after);
}
// Native INSTALL returns the actual allocation. No speculative FUNCTION
// reads or temporary TRCENA changes on the host, including for range pairs.
async function recordNative(b,point,slot,words){
  const mask=fields(b);
  if(!Array.isArray(words) || words.length!==7 || words[3]!==point.address || !(words[5]&15))
    throw Error("Invalid DWT install receipt");
  const flags=words[6],linked=!!(flags&2);
  const entry=i=>({slot,comp:words[i],mask:mask===0xc3f?0:words[i+1]&31,fn:words[i+2]&mask});
  const before=[entry(0)],after=[entry(3)];
  if(linked){
    before.push({slot:slot+1,comp:words[1],mask:0,fn:(flags>>>16)&mask});
    after.push({slot:slot+1,comp:words[4],mask:0,fn:7});
  }
  return persist(b,point,mask,!!(flags&1),before,after,true);
}
async function persist(b,point,mask,borrowed,before,after,native=false){
  b.dwt??={dpidr:b.target.dpidr,mask,borrowed,groups:[]};
  b.dwt.groups.push({address:point.address,before,after,native});
  await b.target.fpbState.update(b.dwtKey,b.dwt);
}
async function forget(b,address){
  if(!b.dwt)return;
  b.dwt.groups=b.dwt.groups.filter(g=>g.address!==address);
  if(!b.dwt.groups.length)b.dwt=undefined;
  await b.target.fpbState.update(b.dwtKey,b.dwt);
}
async function recover(b){
  const state=b.target.fpbState;
  const saved=state?.get(b.dwtKey);
  if(!saved || saved.dpidr!==b.target.dpidr || fields(b)!==saved.mask)return;
  const [demcr]=await b.exact([DEMCR]);
  const off=!(demcr&TRACE);
  if(off)await trace(b,true);
  try{
    const [ctrl]=await b.exact([CTRL]);
    const restored=new Set();
    for(const group of saved.groups){
      const {before,after}=group;
      if(after.length!==before.length || before.some((v,i)=>v.slot!==after[i].slot || !Number.isInteger(v.slot) || v.slot<0 || v.slot>=(ctrl>>>28) || (v.fn&15)))continue;
      const now=await readSlots(b,after.map(v=>v.slot),saved.mask);
      // An interrupted restore can leave FUNCTION disabled and COMP or MASK
      // already restored. Resume only transitions belonging to this group.
      const same=(a,b)=>a.comp===b.comp && a.mask===b.mask && a.fn===b.fn;
      if(now.some((v,i)=>!same(v,after[i]) && !(group.restoring &&
          (same(v,before[i]) || (v.fn===0 && (v.comp===after[i].comp || v.comp===before[i].comp)
            && (v.mask===after[i].mask || v.mask===before[i].mask))))))continue;
      if(!group.restoring){
        group.restoring=true;
        await state.update(b.dwtKey,saved);
      }
      for(const {slot} of before)await b.writeWord(base(slot)+8,0);
      for(const v of before){
        await b.writeWord(base(v.slot),v.comp);
        if(saved.mask!==0xc3f)await b.writeWord(base(v.slot)+4,v.mask);
        if(v.fn)await b.writeWord(base(v.slot)+8,v.fn);
      }
      const check=await readSlots(b,before.map(v=>v.slot),saved.mask);
      if(check.some((v,i)=>!same(v,before[i])))throw Error("DWT restore failed");
      for(const v of before)restored.add(v.slot);
    }
    // Preserve other trace users and unrelated DEMCR flags.
    if(!off && restored.size && saved.borrowed && !(ctrl&0x007f1001)){
      // Borrowing required an idle DWT. Leave trace enabled if another
      // comparator now has an address. Never poll foreign FUNCTION registers.
      const others=Array.from({length:ctrl>>>28},(_,i)=>i).filter(i=>!restored.has(i));
      if(!others.length || !(await b.exact(others.map(base))).some(Boolean)){
        const [itm]=await b.exact([0xe0000e80]);
        if(!(itm&1))await trace(b,false);
      }
    }
  }finally{if(off)await trace(b,false)}
  await state.update(b.dwtKey,undefined);
}
module.exports={arm,prepare,record,recordNative,forget,recover};
