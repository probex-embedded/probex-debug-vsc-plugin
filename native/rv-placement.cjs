// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");
const {regionAt}=require("./memory-map.cjs");

// Use ELF instruction boundaries and original bytes even when NOR contains
// C.EBREAK. Only persistent, launch-owned Flash addresses may trade slots.
function placement(board,address,addresses){
  const {plan,byAddress}=board.target;
  if(plan.machine!==243 || !plan.isa?.startsWith("RV32"))return;
  const bank=regionAt(plan.memoryMap??[],address);
  if(!bank?.sectorSize || bank.type!=="flash")return;
  let misa=0;
  for(const ext of plan.isa.slice(4).split("_")[0].toUpperCase())
    if(/[A-Z]/.test(ext))misa|=1<<(ext.charCodeAt(0)-65);
  const sites=[];
  for(const pc of addresses??new Set([...board.rvAuto,address])){
    if(!addresses && pc!==address && !board.points.has(pc))continue;
    if(regionAt(plan.memoryMap,pc)!==bank)continue;
    const row=byAddress.get(pc);
    const code=Buffer.from(row?.bytesHex?.replace(/\s/g,"")??"","hex");
    if(code.length!==row?.size || ![2,4].includes(code.length))continue;
    const size=bank.sectorSize,base=pc-(pc-bank.start)%size;
    sites.push({pc,base,size,code:[...code],flash:board.flashPoints.has(pc)});
  }
  if(addresses || sites.some(s=>s.pc===address))return {misa,sites};
}

// Keep each bank and DAP allocation round independent. Unknown instructions
// keep their positions. The shared runtime owns both ranking and heat.
async function ordered(board,addresses){
  if(addresses.length<2)return addresses;
  const result=addresses.slice(),banks=new Map();
  addresses.forEach((pc,i)=>{
    const bank=regionAt(board.target.plan.memoryMap??[],pc);
    if(!bank?.sectorSize || bank.type!=="flash")return;
    if(!banks.has(bank))banks.set(bank,new Map());
    banks.get(bank).set(pc,i);
  });
  for(const group of banks.values()){
    if(group.size<2)continue;
    const plan=placement(board,group.keys().next().value,group.keys());
    if(!plan || plan.sites.length<2)continue;
    const {order}=await board.client.call("breakpoints",{action:"rv_order",...plan});
    const slots=plan.sites.map(s=>group.get(s.pc));
    order.forEach((pc,i)=>result[slots[i]]=pc);
  }
  return result;
}

async function edit(board,add_addrs,remove_addrs,forget=false){
  if(add_addrs.length)await board.borrowEbreak?.();
  const r=await board.client.call("breakpoints",{action:"edit_flash_bp",add_addrs,remove_addrs,...(forget && {kind:"auto"})});
  if(r.added!==add_addrs.length || r.removed!==remove_addrs.length)
    throw pxText.error("Flash 断点操作未完成 · {0}",hex(add_addrs[0]??remove_addrs[0]));
}

async function commit(board,add,remove,forget=true){
  if(!add.length && !remove.length)return;
  await edit(board,add,remove,forget);
  for(const set of [board.points,board.rvAuto,board.flashPoints]){
    for(const pc of remove)set.delete(pc);
    for(const pc of add)set.add(pc);
  }
}

async function hardware(board,address,set){
  const r=await board.client.call("breakpoints",{action:set?"set_bp":"clear_bp",kind:"hardware",address:hex(address)});
  if(set?!r.set || Number(r.address)!==address:!r.cleared)throw pxText.error("硬件断点操作未完成 · {0}",hex(address));
}

async function rollback(board,error,actions){
  const errors=[error];
  for(const undo of actions)try{await undo()}catch(e){errors.push(e)}
  if(errors.length===1)throw error;
  board.layoutError=new AggregateError(errors,errors.map(e=>e.message).join(" · "));
  throw board.layoutError;
}

// Only while halted: transfer a trigger to a NEW address without editing
// NOR yet. The displaced point joins all other edits at the run boundary.
async function transfer(board,from,to){
  await hardware(board,from,false);
  try{await hardware(board,to,true)}
  catch(error){
    await rollback(board,error,[()=>hardware(board,from,true)]);
  }
  for(const set of [board.points,board.rvAuto]){
    set.delete(from);
    set.add(to);
  }
}

// Move the patch in a single backend sector transaction. Keep logical DAP
// points (including conditions, hit counters and source groups) unchanged.
async function exchange(board,hot,cold){
  if(!board.rvAuto.has(cold) || !board.points.has(cold) || board.flashPoints.has(cold) || hot===cold)
    throw pxText.error("硬件断点操作未完成 · {0}",hex(cold));
  const replacing=board.flashPoints.has(hot);
  const old=replacing?[hot]:[];
  await hardware(board,cold,false);
  let edited=false;
  try{
    await edit(board,[cold],old);
    edited=true;
    await hardware(board,hot,true);
  }catch(error){
    await rollback(board,error,[...(edited?[()=>edit(board,old,[cold])]:[]),()=>hardware(board,cold,true)]);
  }
  board.flashPoints.add(cold);
  board.flashPoints.delete(hot);
}

async function crossed(board,pc){
  if(!board.flashPoints.size || !board.rvAuto.has(pc))return;
  const plan=placement(board,pc);
  if(!plan)return;
  await board.client.call("breakpoints",{action:"rv_hit",address:hex(pc),...plan});
}

// Only an actual user patch edit can pay for moving an existing patch.
// Keep the same bank and erase sector; unknown geometry never opts in.
async function applyLayout(board,add,remove){
  if(!add.length && !remove.length)return;
  const promote=[],demote=[],dirty=new Set();
  let free=board.releasedSlots;
  for(const address of [...add,...remove]){
    const plan=placement(board,address);
    const base=plan?.sites.find(s=>s.pc===address)?.base;
    if(base==null || dirty.has(base))continue;
    dirty.add(base);
    const peers=plan.sites.filter(s=>s.base===base && !remove.includes(s.pc) && !add.includes(s.pc));
    const sw=peers.filter(s=>s.flash).map(s=>s.pc);
    if(!sw.length)continue;
    const hw=peers.filter(s=>!s.flash).map(s=>s.pc);
    // Stable order gives the existing trigger priority on ties.
    const order=await ordered(board,[...hw,...sw]);
    const used=Math.min(free,sw.length);
    const split=hw.length+used;
    promote.push(...order.slice(0,split).filter(pc=>board.flashPoints.has(pc)));
    demote.push(...order.slice(split).filter(pc=>!board.flashPoints.has(pc)));
    free-=used;
  }
  if(!promote.length)return commit(board,add,remove);
  const cleared=[],claimed=[];
  let edited=false;
  const inserts=[...add,...demote],deletes=[...remove,...promote];
  try{
    for(const pc of demote){await hardware(board,pc,false);cleared.push(pc)}
    await edit(board,inserts,deletes);
    edited=true;
    for(const pc of promote){await hardware(board,pc,true);claimed.push(pc)}
  }catch(error){
    await rollback(board,error,[
      ...claimed.reverse().map(pc=>()=>hardware(board,pc,false)),
      ...(edited?[()=>edit(board,deletes,inserts)]:[]),
      ...cleared.reverse().map(pc=>()=>hardware(board,pc,true))
    ]);
  }
  board.releasedSlots=free;
  for(const pc of deletes)board.flashPoints.delete(pc);
  for(const pc of inserts)board.flashPoints.add(pc);
  for(const set of [board.points,board.rvAuto]){
    for(const pc of remove)set.delete(pc);
    for(const pc of add)set.add(pc);
  }
}

module.exports={rollback,applyLayout,placement,ordered,commit,transfer,exchange,crossed};
