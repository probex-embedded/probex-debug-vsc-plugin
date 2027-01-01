// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {architecture}=require("./architectures.cjs");
const {capabilities,operations}=require("./drivers.cjs");
const providers={pack:require("./providers/pack.cjs"),hpm:require("./providers/hpm.cjs"),cortex:require("./providers/cortex.cjs"),gd32:require("./providers/gd32.cjs")};

// Local target ids include their catalog identity. Part and marketing names
// are not unique, and an AP and a Hart must never be chosen by the same number.
const boards=Object.values(providers).flatMap(p=>p.boards??[]);
const liveIndex=new Map(boards.map(b=>[b.board,b]));
function findTarget(key){
  if(!key)return;
  const id=String(key).toLowerCase();
  const board=liveIndex.get(id);
  if(board)return board;
  for(const p of Object.values(providers)){
    const item=p.describe?.(id);
    if(item)return item;
  }
}
function chooseCore(device,selection) {
  if(selection==null)return device.cores[0];
  const core=device.cores.find(c=>Number.isInteger(selection)?c.hart===selection:c.id===selection);
  if(!core)throw Error(device.chip+pxText(" 不存在 ")+(Number.isInteger(selection)?"Hart ":pxText("目标核 "))+selection);
  return core;
}
function boardMemoryMap(key,selection) {
  if(!key)throw pxText.error("请选择芯片或开发板");
  const device=findTarget(key);
  if(!device)throw pxText.error("未配置的芯片或开发板 {0}",key);
  const core=chooseCore(device,selection);
  const arch=architecture(core.machine);
  const map=providers[device.provider].memory(device,core);
  return {...device,...map,isa:core.isa,core:core.name??device.core,coreId:core.id,
    machine:arch.machine,rv:arch.machine===243,access:core.access??core.label,decoder:arch.decoder(core.isa),
    capabilities:operations(core,map),ramRanges:map.memoryMap.filter(r=>r.type==="ram")};
}

// Keep the full index in the extension host. The webview only receives the
// matching page and the selected core's map. A board and its bare chip are
// distinct results even if both have the same part number.
let index;
function targetIndex(){
  index??=Object.values(providers).flatMap(p=>p.entries?.()??p.boards).map(t=>{
    const cores=[...new Set(t.cores.map(c=>c.name??c.isa))].join(" / ");
    const names=[t.name,t.board,t.chip,t.part,...(t.aliases??[])].filter(Boolean).map(s=>String(s).toLowerCase());
    const text=[...names,t.family,t.vendor,cores,t.id].join(" ").toLowerCase();
    return {id:t.board??t.id,name:t.name,vendor:t.vendor,chip:t.chip,cores,names,text};
  });
  return index;
}
function targetVendors(){
  const vendors=new Set(targetIndex().map(r=>r.vendor));
  const first=vendors.delete("HPMicro")?["HPMicro"]:[];
  return first.concat([...vendors].sort((a,b)=>a.localeCompare(b)));
}
function vendorTargets(vendor){
  const rows=targetIndex().filter(r=>r.vendor===vendor);
  const list=items=>items.map(r=>({id:r.id,label:r.name??r.chip,
    description:[r.name && r.chip,r.cores].filter(Boolean).join(" · ")}))
    .sort((a,b)=>a.label.localeCompare(b.label));
  return {chip:list(rows.filter(r=>!r.name)),board:list(rows.filter(r=>r.name))};
}
function searchTargets(query,limit=40){
  const words=String(query??"").toLowerCase().trim().split(/\s+/).filter(Boolean);
  if(!words.length)return {total:0,rows:[]};
  const best=[],exactCores=[],rest=[];
  let total=0;
  const phrase=words.join(" ");
  for(const row of targetIndex()){
    if(!words.every(w=>row.text.includes(w)))continue;
    total++;
    const list=row.names.includes(phrase)?best:
      row.cores.toLowerCase().split(" / ").some(core=>words.includes(core))?exactCores:rest;
    if(list.length<limit){
      const {names,text,...item}=row;
      list.push(item);
    }
  }
  return {total,rows:[...best,...exactCores,...rest].slice(0,limit)};
}
function targetModes(device){
  const modes=device.cores.map(core=>boardMemoryMap(device.board,core.id).capabilities);
  return {attach:modes.some(c=>c.attach),launch:modes.some(c=>c.launch),
    ram:modes.some(c=>c.ram),flash:modes.some(c=>c.flash.length)};
}
module.exports={targetVendors,vendorTargets,targetModes,boards,findTarget,chooseCore,capabilities,boardMemoryMap,searchTargets};

