// SPDX-License-Identifier: BSD-3-Clause
"use strict";

const {text:pxText}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");

// Persist only the ELF bytes a trap replaces. No target reads or sector copies.
// A passive attach never opens this ledger.
function recovery(t,state){
  if(!state || t.request!=="launch" || !t.image?.fingerprint)return;
  const route=[t.probe.address,t.board,t.coreId,t.plan.hart,t.plan.ap];
  if(t.connection?.apv2)route.push(t.connection.ap,t.connection.apv2.base);
  const key="flashPoints."+JSON.stringify(route);
  const thumb=t.plan.machine===40;
  const trapFor=first=>thumb?[0,0xbe]:(first&3)===3?[0x73,0,0x10,0]:[2,0x90];
  const crossings=new Set();
  const image=t.image.fingerprint;
  const prior=state.get(key)??[];
  const pending=new Set();
  const resolved=new Map();
  const previous=new Map();
  function instruction(loads,pc){
    const part=loads?.find(p=>p.address<=pc && pc+2<=p.address+p.data.length);
    if(!part)return;
    const pos=pc-part.address,width=trapFor(part.data[pos]).length;
    if(pos+width<=part.data.length)return part.data.subarray(pos,pos+width);
  }
  function saved(entry,pc){
    const value=entry.originals?.[pc];
    if(!value)return;
    const bytes=Buffer.from(value,"hex");
    if(bytes.length===trapFor(bytes[0]).length)return bytes;
  }
  function oldLoads(entry){
    if(!previous.has(entry)){
      let loads=[];
      try{
        const old=require("./targets.cjs").hardwareImage(entry.file,t.board,t.coreId,"launch");
        if(old.fingerprint===entry.image)loads=old.loadSegments;
      }catch{} // Legacy record with no matching file.
      previous.set(entry,loads);
    }
    return previous.get(entry);
  }
  // Recover only an explicit launch's own orphan sites. The extra sector
  // contributes no ELF payload: merge() changes only confirmed trap bytes.
  function ranges(){
    const result=[];
    for(const entry of prior)for(const pc of entry.sites){
      if(t.plan.ranges.some(r=>r.type==="flash" && r.start<=pc && pc+(thumb?2:4)<=r.end))continue;
      // Only use the saved instruction for overlapping downloads. A gap
      // outside the new image still requires the old ELF and adjacent code.
      const original=saved(entry,pc);
      const limit=pc+(original?.length??(thumb?2:4));
      const overlaps=t.plan.ranges.some(r=>r.type==="flash" && r.start<limit && r.end>pc);
      const code=(overlaps && original)||instruction(oldLoads(entry),pc);
      if(!code && !overlaps)continue;
      const end=pc+(code?.length??(thumb?2:4));
      const bank=t.plan.memoryMap.find(b=>b.type==="flash" && b.start<=pc && end<=b.end);
      if(!bank)continue;
      if(thumb){
        if(t.plan.flashBanks?.filter(b=>b.start<=pc && end<=b.end && b.loader && b.sectors?.length).length!==1)continue;
      }else{
        if(bank.loader!=="xpi-v1" || !bank.sectorSize)continue;
        const boundary=pc-(pc-bank.start)%bank.sectorSize+bank.sectorSize;
        if(end>boundary)crossings.add(boundary);
      }
      result.push({type:"flash",start:pc,end,region:bank.name});
    }
    return result;
  }
  const restored=new Set();
  let entries=prior;
  async function save(next){
    next=next.map(entry=>entry.originals?{...entry,originals:Object.fromEntries(
      entry.sites.filter(pc=>entry.originals[pc]).map(pc=>[pc,entry.originals[pc]]))}:entry);
    await state.update(key,next.length?next:undefined);
    entries=next;
  }
  return {
    ranges,
    windowEnd(start,size,end){
      let limit=start+size;
      while(limit<end && crossings.has(limit))limit+=size;
      return limit;
    },
    // Record before the first mutation. A hardware point can be demoted to
    // software by the scheduler without another setBreakpoints request.
    async arm(addresses){
      if(addresses.every(pc=>pending.has(pc)))return;
      const next=new Set([...pending,...addresses]);
      const sites=new Set(next);
      for(const e of entries)if(e.image===image)for(const pc of e.sites)sites.add(pc);
      const originals={};
      for(const pc of sites){
        const code=instruction(t.image.loadSegments,pc);
        if(code)originals[pc]=code.toString("hex");
      }
      await save([...entries.filter(e=>e.image!==image),{image,file:t.elfPath,sites:[...sites],originals}]);
      for(const pc of next)pending.add(pc);
    },
    merge(base,current,desired,loads){
      const partial=new Set(),repaired=new Set();
      for(const entry of [...prior].reverse()){
        if(!resolved.has(entry))resolved.set(entry,new Set());
        const done=resolved.get(entry),owned=new Set(),candidates=[];
        for(const pc of entry.sites){
          const offset=pc-base;
          if(offset<0 || offset+2>current.length)continue;
          // Decode the installed trap before considering the replacement ELF.
          // A shorter new instruction can own just one half of an EBREAK.
          const trap=trapFor(current[offset]),end=offset+trap.length;
          if(end>current.length)continue;
          if(!trap.every((b,i)=>current[offset+i]===b)){done.add(pc);continue;}
          const missing=[];
          for(let i=0;i<trap.length;i++){
            if(!loads.some(p=>p.address<=pc+i && pc+i<p.address+p.data.length))missing.push(i);
          }
          if(!missing.length){
            if(entry.image===image && trap.some((b,i)=>desired[offset+i]!==b))restored.add(pc);
            done.add(pc);
          }
          if(missing.length && missing.length<trap.length)partial.add(pc);
          const original=missing.length<trap.length && saved(entry,pc);
          if(original){
            if(original.length!==trap.length)continue;
            if(!trap.every((b,i)=>original[i]===b) && missing.length && !repaired.has(pc)){
              for(const i of missing)desired[offset+i]=original[i];
              restored.add(pc);
            }
            for(let at=offset;at<end;at++)owned.add(at);
            repaired.add(pc);
            done.add(pc);
            continue;
          }
          const segment=(entry.image===image?loads:oldLoads(entry)).find(p=>
            p.address<=pc && pc+trap.length<=p.address+p.data.length);
          if(!segment)continue;
          const pos=pc-segment.address,code=segment.data;
          if(trapFor(code[pos]).length!==trap.length)continue;
          if(trap.every((b,i)=>code[pos+i]===b)){done.add(pc);repaired.add(pc);continue;}
          for(let at=offset;at<end;at++)owned.add(at);
          if(missing.length)candidates.push({pc,offset,end,code,pos,missing});
        }
        // Validate against the unchanged live image, skipping other confirmed
        // traps from this ELF even when ordinary instructions separate them.
        for(const {pc,offset,end,code,pos,missing} of candidates){
          const delta=pos-offset;
          const matches=(at,step)=>{
            let checked=0;
            for(;checked<8 && at>=0 && at<current.length && at+delta>=0 && at+delta<code.length;at+=step){
              if(owned.has(at))continue;
              if(current[at]!==code[at+delta])return false;
              checked++;
            }
            return checked>=2?true:undefined;
          };
          if(!(matches(end,1)??matches(offset-1,-1)))continue;
          if(repaired.has(pc))continue;
          for(const i of missing)desired[offset+i]=code[pos+i];
          repaired.add(pc);
          restored.add(pc);
          done.add(pc);
        }
      }
      for(const pc of partial)if(!repaired.has(pc))
        throw pxText.error("无法恢复 {0} 的完整 Flash 指令，请使用原 ELF 或覆盖整条指令的新 ELF",hex(pc));
    },
    async downloaded(){
      if(!prior.length)return;
      const remaining=prior.map(e=>({...e,sites:e.sites.filter(pc=>!resolved.get(e)?.has(pc))}))
        .filter(e=>e.sites.length);
      await save(remaining);
      if(restored.size)t.flash.restored=[...restored].sort((a,b)=>a-b);
    },
    async released(){
      if(pending.size)await save(entries.map(e=>e.image===image?
        {...e,sites:e.sites.filter(pc=>!pending.has(pc))}:e).filter(e=>e.sites.length));
    }
  };
}
module.exports={recovery};
