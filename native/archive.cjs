// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {architecture}=require("./architectures.cjs");
const CpuRegisters=require("./cpu-registers.js");
const {boardMemoryMap}=require("./plan.cjs");
const {save,checkFrame}=require("./exports.cjs");
const {statistics,crossings}=require("./acquisition.cjs");
const {hex}=require("../prototype/session.js");

// Stored paths, chip values and messages are data, never commands or filenames.
const text=v=>typeof v==="string"?v.slice(0,256):"";
function word(v){
  const n=typeof v==="string" && /^0x[0-9a-f]{1,8}$/i.test(v)?Number(v):v;
  if(Number.isInteger(n) && n>=0 && n<=0xffffffff)return n;
}
function readings(record,types,bank){
  if(!bank)return;
  const registers={};
  for(const [key,value] of Object.entries(record.registers??{})){
    const name=bank.normalize(key),n=word(value);
    if(n==null || !bank.has(name))continue;
    if(Object.hasOwn(registers,name) && registers[name]!==n)throw Error(pxText("快照中的寄存器别名与原值不一致"));
    registers[name]=n;
  }
  const variables=Object.fromEntries(Object.entries(record.variables??{})
    .filter(([k,v])=>k.length<=256 && Number.isFinite(v) && (Number.isSafeInteger(v) || /^f(?:32|64)$/.test(types.get(k)?.type))).slice(0,128));
  const pc=word(record.pc)??registers.pc;
  if(pc==null || !Object.keys(registers).length)return;
  return {pc,registers,variables,stop_id:word(record.stop_id)??0};
}
// History accepts only numbers and bounded labels. Recompute all derived
// values from the time series, even when the file includes a statistics table.
function savedWindow(f){
  if(!f)return;
  try{checkFrame(f)}catch{return}
  const {rows,channels,types,id,rate}=f,n=channels.length;
  if(rows.length<2 || rows.length!==f.count || !Number.isSafeInteger(id) || id<1 ||
      !Number.isFinite(rate) || rate<=0 || !Array.isArray(types) ||
      !Array.isArray(f.addresses) || f.addresses.length!==n || f.addresses.some(x=>word(x)==null) ||
      new Set(channels).size!==n || channels.some(name=>!name || name.length>256) ||
      types.some(t=>typeof t!=="string" || !/^(?:[iu](?:8|16|32)|f(?:32|64)|hex32)$/.test(t)))return;
  for(const [i,t] of types.entries()){
    if(!t.startsWith("f") && rows.some(row=>row[i+1]!=null && !Number.isSafeInteger(row[i+1])))return;
  }
  const frame={id,channels,rows,types,addresses:f.addresses.map(a=>hex(word(a))),
    columns:["t_us",...channels],count:rows.length,rate,late:word(f.late)??0,
    time:Number.isFinite(f.time) && Math.abs(f.time)<8.64e15?f.time:0,
    hz:Number.isFinite(f.hz)?f.hz:rate,
    stats:Object.fromEntries(channels.map((name,i)=>[name,statistics(rows,i+1,types[i])]))};
  const {index,level,rise}=f.trigger??{};
  if(Number.isInteger(index) && index>=0 && index<n && Number.isFinite(level) && typeof rise==="boolean"){
    const sample=crossings(rows,index+1,level,rise)[0];
    if(sample!=null)frame.trigger={index,level,rise,sample};
  }
  if(Array.isArray(f.cycles) && f.cycles.length===rows.length && f.cycles.every(Number.isSafeInteger))
    frame.cycles=f.cycles;
  if(Number.isFinite(f.probe_hz) && f.probe_hz>0)frame.probe_hz=f.probe_hz;
  if(typeof f.raw==="string" && f.raw.length<=87384 && Number.isInteger(f.sampleBytes) &&
     f.sampleBytes>0 && f.sampleBytes<=64 && Buffer.from(f.raw,"base64").length===rows.length*f.sampleBytes){
    frame.raw=f.raw;
    frame.sampleBytes=f.sampleBytes;
  }
  return frame;
}

function savedScene(packet){
  if(packet?.mode!=="hardware" || packet.access!=="snapshot_only")throw Error(pxText("请选择 ProbeX 保存的调试快照"));
  const stop=packet.status==="paused"?packet:packet.last_stop;
  const types=new Map();
  for(const list of [packet.instruments?.variables,packet.instruments?.sampleVariables]){
    if(!Array.isArray(list))continue;
    for(const v of list){
      if(!text(v?.name) || word(v.address)==null || ![1,2,4,8].includes(v.size))continue;
      const type=text(v.type);
      if(type && type!=="hex32" && !["f32","f64","u8","u16","u32","i8","i16","i32"].includes(type))continue;
      if(type && !type.endsWith(String(v.size*8)))continue;
      types.set(v.name,{name:v.name,address:word(v.address),type:type||undefined,size:v.size,typeName:text(v.typeName)||undefined});
    }
  }
  // Older .probex files were RV32 only. New recordings identify the ELF
  // machine separately from the probe protocol and target selection.
  const machine=packet.elf_machine??(/^Arm|Thumb|Cortex-M/i.test(text(packet.isa))?40:243);
  const bank=CpuRegisters.forMachine(machine);
  const current=stop && readings(stop,types,bank);
  const windows=[];
  for(const key of ["capture","cited"]){
    const frame=savedWindow(packet.instruments?.[key]);
    if(frame && !windows.some(w=>w.id===frame.id))windows.push(frame);
  }
  if(!current && !windows.length)return;
  const previous=current && stop.previous && readings(stop.previous,types,bank);
  const variables=current?[...types.values()].filter(v=>Object.hasOwn(current.variables,v.name)):[];
  const board=text(packet.board),coreId=text(packet.core_id),ap=word(packet.ap);
  const hart=machine===243?word(packet.hart)??0:undefined;
  const access=text(packet.core_access)||(hart!=null?"Hart "+hart:ap!=null?"AP"+ap:coreId);
  const plan={memoryMap:[]};
  if(Array.isArray(packet.memory_map)){
    plan.memoryMap=packet.memory_map.slice(0,128).filter(r=>word(r?.start)!=null && Number.isInteger(r.end) &&
      r.start<r.end && r.end<=0x100000000).map(r=>({start:Number(r.start),end:r.end,name:text(r.name)}));
  }else if(board){
    // Old recordings predate memory_map. Use only a built-in local catalog.
    try{plan.memoryMap=boardMemoryMap(board,coreId||hart).memoryMap}catch{}
  }
  const image={name:text(packet.elf),machine,isa:text(packet.isa),fingerprint:text(packet.elf_fingerprint)};
  const core=text(packet.core)||text(packet.chip);
  const reason=text(stop?.reason);
  const target={archived:true,hardware:true,core,coreId,access,board,plan,image,
    probe:{address:text(packet.probe_id)},sampleVariables:[]};
  const title=[pxText("历史快照"),core,target.access,image.name].filter(Boolean).join(" · ");
  const scene={phase:"attached",generation:0};
  if(current){
    const csr=architecture(machine).decodeTrap?.({rv:machine===243,byAddress:new Map(),plan},current.registers);
    Object.assign(scene,current,{csr,phase:"paused",stop:current.stop_id});
  }
  return {type:"state",target,reason,scene,windows,title,
    stopTitle:current?[title,pxText("停机 #{0}",current.stop_id),reason,"PC "+hex(current.pc)].filter(Boolean).join(" · "):undefined,
    snapshot:JSON.stringify({previous}),instruments:{variables,rtt:{},sampleVariables:[]}};
}

function saveSnapshot(vscode,target,contents){
  // Freeze the string before the save dialog. Sampling can continue while it is open.
  const data=JSON.parse(contents);
  if(!target.hardware || data.generation!==target.generation || data.elf_fingerprint!==target.image.fingerprint || data.probe_id!==target.probe.address)
    throw Error(pxText("快照与当前调试会话不一致，请重新打开"));
  const stamp=new Date().toISOString().replace(/[-:]/g,"").slice(0,15);
  return save(vscode,target,stamp+".probex",{json:[pxText("ProbeX 调试快照"),()=>contents]});
}

module.exports={savedScene,saveSnapshot};
