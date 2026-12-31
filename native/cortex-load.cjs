// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Resolve erase geometry only for a launch. Attach and offline inspection
// need neither a flash loader nor a reset vector.
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {text:pxText}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");
const {alignedRanges,segments,overlay}=require("./hardware.cjs");
const {splitPayload}=require("./memory-map.cjs");

function eraseWindows(plan){
  const runs=[];
  for(const range of plan.ranges){
    if(range.type!=="flash")continue;
    const candidates=plan.flashBanks?.filter(bank=>bank.start<=range.start && range.end<=bank.end);
    if(candidates?.length!==1 || !candidates[0].sectors?.length || !candidates[0].loader)
      throw pxText.error("{0} 缺少唯一的 Flash 下载算法或扇区参数",range.region);
    const bank=candidates[0];
    // CMSIS FLM SectorInfo is a list of (offset, erase size) changes,
    // relative to this bank, not a single size for the entire part.
    const map=bank.sectors;
    if(map[0][0]!==0)throw pxText.error("擦除范围超出 {0} 窗口",bank.name);
    for(let i=0;i<map.length;i++){
      const [offset,size]=map[i],base=bank.start+offset;
      const end=i+1<map.length?bank.start+map[i+1][0]:bank.end;
      if(!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || size<=0 ||
        base<bank.start || base>=end || end>bank.end || (end-base)%size)
        throw pxText.error("擦除范围超出 {0} 窗口",bank.name);
      const from=Math.max(range.start,base),to=Math.min(range.end,end);
      if(from>=to)continue;
      const first=base+Math.floor((from-base)/size)*size;
      const last=base+Math.ceil((to-base)/size)*size;
      runs.push({start:first,end:last,bank});
    }
  }
  const merged=[];
  for(const r of runs.sort((a,b)=>a.start-b.start)){
    const prev=merged.at(-1);
    if(prev?.bank===r.bank && prev.end>=r.start)prev.end=Math.max(prev.end,r.end);
    else if(prev && prev.end>r.start)throw pxText.error("目标内存映射存在重叠或无效范围 {0}",r.bank.name);
    else merged.push(r);
  }
  return merged;
}

function vectorTable(plan,loads,sections=[]){
  // A linker can put the table after a boot header. Consider load and
  // section boundaries rather than assuming a fixed section name or base.
  const candidates=new Set([...loads.map(s=>s.address),...sections.filter(s=>(s.flags&2) && s.size>=8).map(s=>s.addr)]);
  const tables=[];
  for(const vtor of candidates){
    if(!Number.isInteger(vtor) || vtor%128)continue;
    const s=loads.find(s=>s.address<=vtor && vtor+8<=s.address+s.data.length);
    if(!s)continue;
    const sp=s.data.readUInt32LE(vtor-s.address);
    const pc=s.data.readUInt32LE(vtor-s.address+4);
    if(!(pc&1) || pc-1!==plan.entry || sp%4 || !plan.ramRanges.some(r=>sp>r.start && sp<=r.end))continue;
    tables.push({vtor,sp,pc:pc-1});
  }
  if(tables.length!==1)throw pxText.error("无法从 ELF 确定唯一的初始栈指针和复位向量");
  return tables[0];
}

// This part of the launch plan only inspects the ELF and the catalog.
// The setup editor and the final transfer use the same checks.
function layout(plan,loads,sections){
  const flash=eraseWindows(plan);
  const vector=plan.entryLoad.type==="ram"?vectorTable(plan,loads,sections):undefined;
  const ram=alignedRanges({ranges:plan.ranges.filter(r=>r.type==="ram")},4);
  return {flash,ram,vector};
}
function prepareDownload(t){
  if(t.request!=="launch" || !t.plan.capabilities?.launch)throw pxText.error("目标核不支持该启动方式");
  const loads=t.image.loadSegments??segments(t.image.debugBytes,t.board,t.coreId);
  const payload=splitPayload(t.plan,loads);
  const download={loads,payload,...layout(t.plan,loads,t.image.monitor.sections)};
  const recovery=t.flashRecovery?.ranges()??[];
  if(recovery.length)download.flash=eraseWindows({...t.plan,ranges:[...t.plan.ranges,...recovery]});
  if(t.secondaryCores?.length){
    const headers=[...t.image.monitor.programHeaders];
    for(const peer of t.secondaryCores){
      headers.push(...peer.headers);
      payload.ram.push(...peer.ram);
    }
    // Validate shared RAM and bus aliases before the first probe request.
    const shared=require("./memory-map.cjs").planLoads(t.plan.memoryMap,headers,t.plan.entry);
    download.ram=alignedRanges({ranges:shared.ranges.filter(r=>r.type==="ram")},4);
  }
  return download;
}
function staging(){
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),"probex-image-"));
  const file=path.join(folder,"sector.bin");
  return {file,dispose(){
    try{fs.unlinkSync(file)}catch(e){if(e.code!=="ENOENT")throw e}
    fs.rmdirSync(folder);
  }};
}

function flashTarget(b,{bank,start}){
  const {plan}=b.target;
  return {...(plan.dfp && {dfp:plan.dfp}),device:plan.chip,vendor:plan.dfp?undefined:plan.vendor,
    core:plan.core,processor:plan.processor,ap:b.ap,flash_base:bank.start,address:start};
}
// A zero-length query resolves the same FLM as download, without target I/O.
// The controller uses complete erase units, even for a short debugger read.
async function inspectFlash(b,address,length){
  const plan=b.target.plan,end=address+length;
  const banks=plan.flashBanks?.filter(r=>r.start<end && r.end>address && r.loader);
  if(!banks?.length)return;
  const bank=banks[0];
  if(banks.length!==1 || address<bank.start || end>bank.end)
    throw pxText.error("目标内存读取不完整 {0}",hex(address));
  b.flashAccess??=new Map();
  if(!b.flashAccess.has(bank)){
    const result=await b.client.call("flash",{action:"read",...flashTarget(b,{bank,start:address}),length:0});
    b.flashAccess.set(bank,result.mapped===true);
  }
  if(b.flashAccess.get(bank))return;
  if(b.lastObservation?.state!=="halted"){
    const error=pxText.error("请先暂停 {0}",b.target.access);
    error.code="flash_requires_halt";
    throw error;
  }
  const [window]=eraseWindows({...plan,ranges:[{type:"flash",start:address,end}]});
  const result=await b.client.call("flash",{action:"read",...flashTarget(b,window),length:window.end-window.start});
  if(result.bytes?.length!==window.end-window.start)throw pxText.error("目标内存读取不完整 {0}",hex(address));
  return Buffer.from(result.bytes.slice(address-window.start,end-window.start));
}
async function program(b,window,data,onProgress){
  const {start}=window;
  const file=b.stage.file;
  fs.writeFileSync(file,data,{mode:0o600,flag:"wx"});
  try{
    // The host runtime resolves the FLM from the selected DFP or its catalog.
    const receipt=await b.client.call("flash",{action:"program",...flashTarget(b,window),
      file_path:file,verify:true,erase:true,confirm:true,reset_and_run:false},onProgress);
    if(!receipt.programmed || receipt.ap!==b.ap || receipt.reset_and_run)
      throw pxText.error("Flash 写入校验失败 {0}",hex(start));
  }finally{
    fs.unlinkSync(file);
  }
  await b.selectView();
}
async function writeRam(b,address,data){
  await b.writeBytes(address,data);
  if(!data.equals(await b.read(address,data.length)))throw pxText.error("RAM 回读校验失败 {0}",hex(address));
}
// Read each mapped window once, then split it at actual FLM erasure
// boundaries. Equal pages stay untouched even between two changed pages.
// Adjacent dirty sectors still use a single accelerated program request.
function flashRuns(window,bytes,data){
  const {start,end,bank}=window;
  if(bytes.length!==end-start || data.length!==bytes.length)
    throw pxText.error("目标内存读取不完整 {0}",hex(start));
  const runs=[];
  for(const [i,[offset,size]] of bank.sectors.entries()){
    const from=Math.max(start,bank.start+offset);
    const limit=Math.min(end,i+1<bank.sectors.length?bank.start+bank.sectors[i+1][0]:bank.end);
    for(let address=from;address<limit;address+=size){
      const pos=address-start;
      const changed=!bytes.subarray(pos,pos+size).equals(data.subarray(pos,pos+size));
      const previous=runs.at(-1);
      if(previous?.changed===changed){
        previous.window.end=address+size;
        previous.sectors.push(address);
      }else runs.push({window:{bank,start:address,end:address+size},changed,sectors:[address]});
    }
  }
  return runs.map(run=>{
    const lo=run.window.start-start,hi=run.window.end-start;
    return {...run,data:data.subarray(lo,hi)};
  });
}

async function loadFlash(b,progress){
  const {flash,payload}=b.download,t=b.target;
  const runs=[];
  b.resetOnExit=true;
  // Compare and merge only the current window. The FLM owns final verification.
  for(const window of [...flash].reverse()){
    progress?.compare();
    const length=window.end-window.start;
    const result=await b.client.call("flash",{action:"read",...flashTarget(b,window),length});
    b.flashAccess??=new Map();
    b.flashAccess.set(window.bank,result.mapped===true);
    const bytes=result.mapped===true?await b.read(window.start,length):Buffer.from(result.bytes);
    const data=overlay(window.start,bytes,payload.flash);
    t.flashRecovery?.merge(window.start,bytes,data,payload.flash);
    progress?.advance(length);
    for(const run of flashRuns(window,bytes,data).reverse()){
      if(run.changed)await program(b,run.window,run.data,progress?.program(run.data.length));
      progress?.advance(run.data.length);
      runs.unshift({changed:run.changed,sectors:run.sectors});
    }
  }
  if(runs.length){
    const banks=Array.from(new Set(flash.map(w=>w.bank)),bank=>({
      name:bank.name,base:hex(bank.start),capacity:bank.end-bank.start,loader:bank.loader,
      ...(bank.sectors.length===1?{sectorSize:bank.sectors[0][1]}:{sectors:bank.sectors})}));
    t.flash={banks,changed:[],skipped:[]};
    await t.flashRecovery?.downloaded();
    for(const {sectors,changed} of runs){
      const list=t.flash[changed?"changed":"skipped"];
      for(const address of sectors)list.push(hex(address));
    }
    if(banks.length===1)Object.assign(t.flash,{capacity:banks[0].capacity,sectorSize:banks[0].sectorSize});
  }
  progress?.reset();
  await b.resetAndHalt();
}

async function transfer(b){
  const {loads,payload,flash,ram,vector}=b.download;
  const t=b.target;
  let status;
  if(t.connectUnderReset)status=await b.connectUnderReset();
  else{
    await b.completeAttach();
    status=await b.control("status");
    // S_RESET_ST is read-to-clear. Resample once on launch, without issuing
    // another reset. A locked core must enter debug before running the FLM.
    if(status.state==="uncertain" && status.reset_sticky){
      status=await b.control("status");
      if(status.reset_sticky)throw pxText.error("处理器仍处于复位状态");
    }
  }
  await b.recoverControl?.(true);
  await b.saveControl?.();
  if(status.state==="running" || (status.state==="uncertain" && status.lockup))await b.control("halt");
  else if(status.state!=="halted")throw pxText.error("无法读取停机地址");
  if(t.connection.dfpLaunch)await b.client.call("session_manage",{action:"dfp_after_halt"});
  await b.recoverPoints?.();
  if(t.initScript)await require("./init-script.cjs").run(b);
  await require("./flash-progress.cjs").withFlashProgress(t,flash,progress=>loadFlash(b,progress));
  if(t.postResetScript)await require("./init-script.cjs").run(b,"postResetScript");
  for(const {address,data} of payload.ram){
    for(let i=0;i<data.length;i+=4096)await writeRam(b,address+i,data.subarray(i,i+4096));
  }
  if(t.secondaryCores?.length)await require("./secondary.cjs").start(b);
  if(vector)await b.enter(vector);
  if(t.catchFaults)await b.catchFaults(true);
  const obs=b.lastObservation?.pc===t.stopAddress?b.lastObservation:await b.runTo(t.stopAddress);
  const initial=await b.capture(obs);
  if(!initial.vectorCatch && initial.pc!==t.stopAddress)throw pxText.error("启动 PC 与 ELF 不符");
  t.download=loads.map(s=>({address:hex(s.address),bytes:s.data.length,verified:true}));
  b.resetOnExit=!!ram.length;
  return initial;
}

async function restore(b){
  if(b.startedPeers?.length)await require("./secondary.cjs").stop(b);
  if(b.resetOnExit)await b.resetAndHalt();
  if(b.originalState==="running" && (b.pausedByUs || b.lastObservation?.state==="halted"))await b.control("resume");
}
module.exports={inspectFlash,eraseWindows,flashRuns,vectorTable,layout,prepareDownload,staging,transfer,restore};
