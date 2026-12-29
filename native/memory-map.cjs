// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");

// All ranges are half-open and in the CPU address space. The board provider
// supplies their types. A bus alias is used for physical overlap checks, never
// to replace an ELF address as shown in the source view or sent to a loader.
const address=value=>"0x"+value.toString(16).padStart(8,"0");
const limit=0x100000000;
function regionAt(memoryMap,at) {
  return memoryMap.find(r=>r.start<=at && at<r.end);
}
// The memory viewer accepts code, global objects and linker symbols. Never
// guess between same-name locals in different translation units.
function mappedSymbols(memoryMap,symbols){
  const index=new Map();
  for(const {name,address} of symbols){
    if(!name || !Number.isInteger(address) || !regionAt(memoryMap,address))continue;
    index.set(name,index.has(name) && index.get(name)!==address?null:address);
  }
  return index;
}
// A symbol may have multiple ELF addresses. Only the selected row can
// disambiguate those. Types for members/array elements come from DWARF.
function memoryLocation(target,name,at){
  const {image,generation}=target;
  const symbol=image.addressSymbols.get(name);
  const variable=name && symbol!==null?image.bindingInfo.resolve?.(name):undefined;
  const address=at??symbol??variable?.address;
  const typed=variable && variable.address===address?variable:undefined;
  const object=typed || name && image.symbols.find(s=>s.type==="OBJECT" && s.name===name && s.address===address);
  return {generation,name,address,size:object?.size,scalarType:typed?.type};
}
function planLoads(memoryMap,headers,entry) {
  const map=[...memoryMap].sort((a,b)=>a.start-b.start);
  for(const [i,r] of map.entries()){
    if(!Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start<0 ||
        r.end>limit || r.start>=r.end || i && map[i-1].end>r.start)
      throw pxText.error("目标内存映射存在重叠或无效范围 {0}",r.name);
  }
  function region(p,at,runtime) {
    const r=regionAt(map,at);
    if(!r || (runtime? !["ram","flash","rom"].includes(r.type):!["ram","flash"].includes(r.type)))
      throw pxText.error("ELF 段 {0} 的{1}地址 {2} 超出目标内存映射{3}。请核对开发板和 ELF 文件。",p.index,runtime?pxText.message("运行"):pxText.message("装载"),address(at),r?"（"+r.name+"）":"");
    return r;
  }

  const placements=[],writes=[];
  let entryLoad;
  for(const p of headers){
    if(p.type!==1)continue;
    const {vaddr,paddr,filesz,memsz,index}=p;
    if(![vaddr,paddr,filesz,memsz].every(v=>Number.isSafeInteger(v) && v>=0) ||
        filesz>memsz || vaddr+memsz>limit || paddr+filesz>limit)
      throw pxText.error("PT_LOAD[{0}] 地址或长度超出范围",index);
    // LMA may be zero. Split at real region boundaries AND at the end of
    // file-backed data. Zero-fill memory is part of the run view only.
    for(let off=0;off<memsz;){
      const run=vaddr+off,load=paddr+off;
      const dst=region(p,run,true);
      const src=off<filesz?region(p,load,false):undefined;
      const bytes=Math.min(memsz-off,dst.end-run,src?filesz-off:Infinity,src?src.end-load:Infinity);
      const mapping={index,bytes,run,runRegion:dst.name,runType:dst.type};
      if(src){
        Object.assign(mapping,{load,region:src.name,type:src.type});
        const bus=(src.bus??src.start)+(load-src.start);
        writes.push({start:load,end:load+bytes,region:src.name,type:src.type,bus});
        if((p.flags&1) && entry>=run && entry<run+bytes){
          if(entryLoad)throw pxText.error("多个可执行段在 ELF 入口重叠 {0}",address(entry));
          entryLoad={address:load+entry-run,region:src.name,type:src.type};
        }
      }
      placements.push(mapping);
      off+=bytes;
    }
  }
  if(!entryLoad)throw pxText.error("ELF 入口不在可执行 PT_LOAD 段中");
  const byBus=[...writes].sort((a,b)=>a.bus-b.bus);
  for(let i=1;i<byBus.length;i++){
    const prev=byBus[i-1],row=byBus[i];
    if(prev.bus+prev.end-prev.start>row.bus)
      throw pxText.error("装载地址重叠（含总线别名） {0}",address(row.start));
  }
  const ranges=[];
  let bytes=0;
  for(const {start,end,type,region} of writes.sort((a,b)=>a.start-b.start)){
    bytes+=end-start;
    const last=ranges.at(-1);
    if(last?.end===start && last.type===type && last.region===region)last.end=end;
    else ranges.push({type,region,start,end});
  }
  return {placements,ranges,entryLoad,bytes};
}

// Derive the bytes passed to each writer from the exact same intervals as
// the UI. One PT_LOAD can span adjacent banks of different types.
function splitPayload(plan,segments){
  const payload={ram:[],flash:[]};
  let i=0,total=0;
  for(const {address:base,data} of segments){
    for(let offset=0;offset<data.length;){
      const at=base+offset;
      while(i<plan.ranges.length && plan.ranges[i].end<=at)i++;
      const range=plan.ranges[i];
      if(!range || at<range.start)throw pxText.error("ELF 载荷超出装载区域 {0}",address(at));
      const bytes=Math.min(data.length-offset,range.end-at);
      payload[range.type].push({address:at,data:data.subarray(offset,offset+bytes)});
      total+=bytes;
      offset+=bytes;
    }
  }
  if(total!==plan.bytes)throw pxText.error("ELF 载荷字节数与装载范围不符");
  return payload;
}

function loadLabel(plan) {
  return [...new Set((plan.ranges??[]).map(r=>r.type==="flash"?"Flash":"RAM"))].join(" + ");
}
// Start the memory view in a bank containing this image's data. A stripped
// program can still describe writable runtime storage with PF_W and VMA.
function initialRamWindow(plan,variables,headers,size=128){
  // The program may not have initialized the external memory controller yet
  // at the first stop. Leave board RAM available for explicit reads.
  const banks=plan.ramRanges.filter(bank=>!bank.external);
  const writable=headers.filter(p=>p.type===1 && (p.flags&2) && p.memsz>0);
  const addresses=[...variables.map(v=>v.address),...writable.map(p=>p.vaddr),
    ...plan.placements.filter(r=>r.runType==="ram").map(r=>r.run),...banks.map(r=>r.start)];
  for(const address of addresses){
    const bank=regionAt(banks,address);
    if(bank){
      const length=Math.min(size,bank.end-bank.start);
      return {address:Math.max(bank.start,Math.min(Math.floor(address/4)*4,bank.end-length)),length};
    }
  }
}

// A Cortex-M alias can select a different view on the same MEM-AP. Physical
// identity is useful to detect colliding loads but does not change its address.
// A RISC-V hart's private RAM, in contrast, can need a system bus translation.
function probeAddress(plan,bank,at) {
  return plan.machine===40 || bank.bus==null?at:bank.bus+(at-bank.start);
}

// Bus success and CPU cache coherence are independent. All-zero bytes
// alone say nothing about sleep state or whether the transfer succeeded.
function coherence(target,address,length,access){
  if(access==="progbuf")return "cpu";
  const bank=target.plan?.ramRanges?.find(r=>address>=r.start && address+length<=r.end);
  if(bank?.uncached || target.image?.monitor?.noncacheable?.some(
      ([start,end])=>address>=start && address+length<=end))return "uncached";
  return "unknown";
}

// Use the halted hart's address space for every RAM bank. Cache attributes
// only determine what can be observed through the bus while running.
function memoryAccess(target,address,length,paused) {
  if(target.plan.machine===40)return "mem-ap";
  const bank=target.plan.ramRanges?.find(r=>address>=r.start && address+length<=r.end);
  if(bank && paused)return "progbuf";
  return !bank || coherence(target,address,length)==="uncached"?"sba":"bus";
}
// Exact transactions only. Reading a wider word can touch another peripheral.
function peripheralReadIssue(address,width){
  if(![1,2,4].includes(width))return "仅支持读取 8、16 或 32 位寄存器";
  if(!Number.isSafeInteger(address) || address<0 || address+width>0x100000000 || address%width)
    return "地址未对齐";
}
module.exports={coherence,regionAt,mappedSymbols,memoryLocation,initialRamWindow,planLoads,splitPayload,loadLabel,memoryAccess,probeAddress,peripheralReadIssue};

