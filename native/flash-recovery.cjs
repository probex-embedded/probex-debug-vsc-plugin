// SPDX-License-Identifier: BSD-3-Clause
"use strict";

// Session-local ownership dies with the debug process. Keep only the sites and
// image identity. A passive attach never opens the ledger or reads the target.
function recovery(t,state){
  if(!state || t.request!=="launch" || !t.image?.fingerprint)return;
  const key="flashPoints."+JSON.stringify([t.probe.address,t.board,t.coreId,t.plan.hart,t.plan.ap]);
  const image=t.image.fingerprint;
  const prior=state.get(key,[]);
  const pending=new Set();
  const resolved=new Set();
  const previous=new Map();
  function oldLoads(entry){
    if(!previous.has(entry)){
      let loads=[];
      try{
        const old=require("./targets.cjs").hardwareImage(entry.file,t.board,t.coreId,"launch");
        if(old.fingerprint===entry.image)loads=old.loadSegments;
      }catch{} // Missing or replaced ELF: leave uncovered bytes untouched.
      previous.set(entry,loads);
    }
    return previous.get(entry);
  }
  const restored=new Set();
  let entries=prior;
  async function save(next){
    await state.update(key,next.length?next:undefined);
    entries=next;
  }
  return {
    // Record before the first mutation. A hardware point can be demoted to
    // software by the scheduler without another setBreakpoints request.
    async arm(sites){
      const next=new Set([...pending,...sites]);
      if(next.size===pending.size)return;
      await save([...entries.filter(e=>e.image!==image),{image,file:t.elfPath,sites:[...next]}]);
      for(const pc of next)pending.add(pc);
    },
    merge(base,current,desired,loads){
      for(const entry of prior)for(const pc of entry.sites){
        const offset=pc-base;
        if(offset<0 || offset+2>current.length)continue;
        const covers=p=>p.address<=pc && pc+2<=p.address+p.data.length;
        const active=loads.find(covers);
        if(active && entry.image!==image){resolved.add(pc);continue;}
        const segment=active??oldLoads(entry).find(covers);
        if(!segment)continue; // Never expand the ELF download into another sector.
        const pos=pc-segment.address;
        const code=segment.data.subarray(pos,pos+4);
        const thumb=t.plan.machine===40;
        const trap=thumb?[0,0xbe]:(code[0]&3)===3?[0x73,0,0x10,0]:[2,0x90];
        if(code.length<trap.length || offset+trap.length>current.length)continue;
        if(!active && loads.some(p=>p.address<pc+trap.length && pc<p.address+p.data.length))continue;
        resolved.add(pc);
        if(!trap.every((b,i)=>current[offset+i]===b))continue;
        if(!active){
          // A gap in the new ELF may contain a trap from the previous launch.
          // Require matching adjacent code before using that ELF in the gap.
          const n=Math.min(8,segment.data.length-pos-trap.length,current.length-offset-trap.length);
          if(n<2 || !segment.data.subarray(pos+trap.length,pos+trap.length+n)
            .equals(current.subarray(offset+trap.length,offset+trap.length+n)))continue;
        }
        if(trap.every((b,i)=>code[i]===b))continue; // an application's own trap
        code.copy(desired,offset,0,trap.length);
        restored.add(pc);
      }
    },
    async downloaded(){
      if(!prior.length)return;
      const remaining=prior.map(e=>({...e,sites:e.sites.filter(pc=>!resolved.has(pc))}))
        .filter(e=>e.sites.length);
      await save(remaining);
      if(restored.size)t.flash.restored=[...restored];
    },
    async released(){
      if(pending.size)await save(entries.filter(e=>e.image!==image));
    }
  };
}
module.exports={recovery};
