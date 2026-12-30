// SPDX-License-Identifier: BSD-3-Clause
// Real-time channels are stable RAM objects. Never follow a changing pointer,
// an automatic local or a device register while sampling a running CPU.
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {readScalar,widthOf,watchPath,scopeLayout,watchSpan,scalarType,
  stoppedWatches,scopeRatesFor,scopePeriodsUs,scopeFrameSamples,Link,OB,ETH}=require("./insight-live.cjs");
const {isRttSymbol}=require("./elf-rtt.cjs");
const {memoryAccess,regionAt,probeAddress}=require("./memory-map.cjs");
const {typeOf,valueText}=require("./scalar-format.js");
const MAX_CHANNELS=8;
const MAX_WATCHES=32;

function ramBus(plan,address,length) {
  if(!Number.isSafeInteger(address) || address<0 || !Number.isSafeInteger(length) || length<1 || address+length>0x100000000)return;
  const bank=plan?.ramRanges?.find(r=>address>=r.start && address+length<=r.end);
  if(!bank)return;
  const bus=probeAddress(plan,bank,address);
  if(Number.isSafeInteger(bus) && bus>=0 && bus+length<=0x100000000)return bus;
}
// A raw watch uses a CPU address. Translate and merge aligned spans only
// in layout(), exactly as for a DWARF scalar on the selected core.
function addressSignal(image,name){
  const match=/^(0x[0-9a-f]{1,8})(?::([ui](?:8|16|32)|f32|f64))?$/i.exec(name);
  if(!match)return;
  const address=Number(match[1]),type=match[2]?.toLowerCase()??"u32";
  const size=widthOf(type),span=watchSpan(address,size);
  const bus=ramBus(image.plan,span.address,span.length);
  if(bus==null || bus%4)return;
  const access=memoryAccess({plan:image.plan,image},span.address,span.length,false);
  return {name,address,type,size,typeName:type,haltOnly:access==="bus"};
}
function scalar(bytes,v,off=0) {
  return readScalar(new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),off,typeOf(v));
}
function printable(n) {
  return Number.isFinite(n)?n:String(n);
}
// The complete ELF/DWARF index is owned by this one session and shared with
// DAP. The picker gets a compact index of names only. Array elements beyond
// the initial page are resolved by full expression when requested.
function typedCatalog(image,metadata) {
  const {bindingInfo:info,plan}=image;
  const symbols=new Map(),defs=new Map();
  for(const v of image.symbols){
    if(v.type!=="OBJECT" || !v.size || ramBus(plan,v.address,v.size)==null)continue;
    const old=symbols.get(v.name);
    if(old===null || old && (old.address!==v.address || old.size!==v.size))symbols.set(v.name,null);
    else symbols.set(v.name,v);
  }
  for(const v of metadata.dwarfVariables??[]){
    const symbol=symbols.get(v.name);
    if(!symbol || symbol.address!==v.address || symbol.size!==v.byteSize)continue;
    const old=defs.get(v.name);
    defs.set(v.name,old===null || old && (old.scalarKind!==v.scalarKind || old.typeName!==v.typeName)?null:v);
  }
  const candidates=new Map(),base=[],arrays=new Map();
  const types=metadata.dwarfTypes??{};
  function remember(v,primary=false){
    const span=watchSpan(v.address,v.size);
    const bus=ramBus(plan,span.address,span.length);
    if(bus==null || bus%4)return;
    if(plan.machine!==40 && (plan.board||plan.chip) && image.monitor?.header){
      const elf={header:image.monitor.header,noncacheable:metadata.noncacheable};
      // External banks are absent from Insight's SoC table. The board map
      // and this ELF's non-cacheable ranges govern those aligned reads.
      v.haltOnly=regionAt(plan.ramRanges,span.address)?.external
        ? memoryAccess({plan,image:{monitor:elf}},span.address,span.length,false)!=="sba"
        : stoppedWatches([{...v,id:0}],plan.board??plan.chip,elf,plan.hart??0).has(0);
    }
    if(primary)base.push(v);
    candidates.set(v.name,v);
    return v;
  }
  function resolve(name){
    if(candidates.has(name))return candidates.get(name);
    if(/^0x/i.test(name))return addressSignal(image,name);
    const m=/^([a-zA-Z_]\w*)(?:\[([0-9]+)\]|(?:\.\w+)+)$/.exec(name);
    if(!m || (m[2] && String(Number(m[2]))!==m[2]))return;
    const root=defs.get(m[1]);
    if(!root || isRttSymbol(root.name))return;
    // Use the same member/array resolver as Insight. Passing just the one
    // matched definition prevents unrelated compilation units from winning.
    const path=watchPath({dwarfVariables:[root],dwarfTypes:types},name);
    if(!path)return;
    const size=widthOf(path.type);
    return remember({...path,size,typeName:path.type});
  }
  function members(prefix,typeName,parents=new Set()){
    if(parents.has(typeName) || !Object.hasOwn(types,typeName))return;
    const fields=types[typeName].fields;
    if(!Array.isArray(fields))return;
    const path=new Set(parents).add(typeName);
    for(const f of fields){
      if(!/^[a-zA-Z_]\w*$/.test(f.name) || !Number.isSafeInteger(f.offset) || f.offset<0 ||
         !Number.isSafeInteger(f.byteSize) || f.byteSize<=0 || f.offset+f.byteSize>types[typeName].byteSize)continue;
      const full=prefix+"."+f.name;
      if(f.kind==="struct" || f.kind==="union")members(full,f.structTypeName??f.typeName,path);
      else if(scalarType(f.kind,f.byteSize)){
        const v=resolve(full);
        if(v)v.typeName=f.typeName;
      }
    }
  }
  for(const [name,symbol] of symbols){
    // Sampling policy must not hide DWARF types from the native debugger.
    if(!symbol || isRttSymbol(name))continue;
    const {address,size}=symbol,def=defs.get(name);
    const type=def?scalarType(def.scalarKind,size):scalarType("uint",size);
    if(type)remember({name,address,size,type,typeName:def?.typeName??"uint"+size*8+"_t",typed:!!def},true);
    else if(def?.array && Number.isSafeInteger(def.array.count) && def.array.count>0 &&
        def.array.count*def.array.stride===size){
      arrays.set(name,def.array.count);
      for(let i=0;i<Math.min(16,def.array.count);i++)resolve(name+"["+i+"]");
    }else if(def?.scalarKind==="struct" || def?.scalarKind==="union")members(name,def.typeName);
  }
  info.variables=base;
  info.sampleCandidates=[...candidates.values()];
  Object.defineProperties(info,{
    resolve:{value:resolve,configurable:true},
    aggregates:{value:new Map([...defs].filter(([,v])=>v && (arrays.has(v.name) ||
      (v.scalarKind==="struct" || v.scalarKind==="union") && types[v.typeName]?.fields?.length))),configurable:true},
    arrays:{value:arrays,configurable:true}
  });
  return info;
}
function selectSignals(info,names,limit=MAX_CHANNELS,{allowStopped=false}={}) {
  if(!Array.isArray(names) || names.length>limit || new Set(names).size!==names.length)
    throw pxText.error("请选择至多 {0} 个不同的变量",limit);
  return names.map(name=>{
    const v=typeof name==="string" && (info.resolve?info.resolve(name):info.sampleCandidates.find(s=>s.name===name));
    if(!v)throw pxText.error("当前 ELF 中找不到可读取的 RAM 变量 {0}",name);
    if(v.haltOnly && !allowStopped)throw Error(name+pxText(" 位于可能缓存的 RAM，暂停后可在“变量监测”中读取"));
    return v;
  });
}

// Apply the selected hart's CPU-to-SBA translation *before* merging. Only
// contiguous spans in the same physical bank may use auto-increment.
function layout(variables,plan,cpu=false) {
  if(!variables.length)throw pxText.error("请先在示波器或周期采样中选择通道");
  const groups=new Map();
  for(const [index,v] of variables.entries()){
    const {address,size}=v,type=typeOf(v);
    if(!["u8","i8","u16","i16","u32","i32","f32","f64","hex32"].includes(type) ||
        widthOf(type)!==size || !Number.isSafeInteger(address) || address<0 || address+size>0x100000000 ||
        (!v.type && address%4+size>4))throw pxText.error("采样变量的地址或类型无效");
    const span=watchSpan(address,size);
    const bus=plan?ramBus(plan,span.address,span.length):span.address;
    if(bus==null || bus%4)throw pxText.error("采样变量不在当前核的 RAM 范围");
    const bank=plan?.ramRanges.find(b=>span.address>=b.start && span.address+span.length<=b.end);
    if(!groups.has(bank))groups.set(bank,[]);
    groups.get(bank).push({index,address:cpu?address:bus+address-span.address,type});
  }
  const regions=[],fields=[];
  let bytes=0;
  for(const items of groups.values()){
    const block=scopeLayout(items);
    // Keep previously selected regions first even when physical order
    // differs. Packed channels still share the read and their byte offsets.
    const spans=new Set();
    for(const off of block.offsets)spans.add(block.spans.find(s=>off>=s.offset && off<s.offset+s.length));
    for(const {address,length,offset} of spans){
      regions.push({address,length,access_size:4});
      items.forEach(({index,type},j)=>{
        const local=block.offsets[j]-offset;
        if(local>=0 && local<length)fields[index]={type,offset:bytes+local};
      });
      bytes+=length;
    }
  }
  return {regions,fields,bytes};
}
function sampleLayout(variables,plan) {
  if(variables.some(v=>v.haltOnly))throw pxText.error("可缓存 RAM 的变量仅支持暂停时读取");
  const result=layout(variables,plan);
  if(variables.length>MAX_CHANNELS || result.regions.length>8 || result.bytes>64)
    throw pxText.error("采样最多支持 8 个通道、8 个内存段和 64 字节，请减少通道");
  return result;
}
function ratePlan(target,regions) {
  const {connection,probe,clock}=target;
  const fallback=probe?.type==="ob"?OB:probe?.type==="eth"?ETH:undefined;
  const id=probe?.firmware?.profileId;
  const firmware={profileId:id===ETH?fallback:id??fallback,version:probe?.firmware?.version??probe?.version};
  const activeTransport={kind:connection?.transport==="swd"?Link.ArmSwd:connection?.transport==="cjtag"?Link.RiscvCjtag:Link.RiscvJtag,
    clockHz:clock*1e6,rv:{...target.rvSampling,dmi:target.dmi}};
  const rates=scopeRatesFor({firmware,activeTransport},regions.map(r=>({addr:r.address,bytes:r.length})));
  // APv2 STRICT_DUMP uses one banked window, with an integral timer tick per word.
  let periods=rates.periods;
  if(connection?.apv2){
    const region=regions[0],words=region.length/4;
    const hz=activeTransport.clockHz;
    // Same compact window and negotiated foreground budget as Insight pacedApv2.
    periods=connection.transport==="swd" && regions.length===1 && (region.address&15)+region.length<=16
      ?periods.filter(us=>{
        if(probe?.type==="eth"){
          // Ethernet schedules one MEM-AP window read per group. Its
          // documented budget includes fixed overhead and scales with SWD clock.
          return target.apv2Paced===true && us>=20+Math.ceil(130e6*(words+3)/hz);
        }
        if(us%words)return false;
        const tick=us/words;
        if(target.apv2MinTick!=null){
          if(target.apv2MinTick>0 && tick>=target.apv2MinTick)return true;
        }else if(clock===20 && tick>=6 || clock===30 && tick>=5)return true;
        return target.apv2Paced===true && tick>=20 && (64e6+2*hz)*100<=hz*tick*65;
      }):[];
  }
  return {rates:periods.map(p=>1e6/p),
    perFrame:Object.fromEntries(periods.map(p=>[1e6/p,scopeFrameSamples(rates,p)])),
    recommended:rates.recommendedUs && (!connection?.apv2 || periods.includes(rates.recommendedUs))?1e6/rates.recommendedUs:undefined};
}
function channelPlan(target) {
  if(!target.sampleVariables?.length)return {rates:[]};
  const {regions,bytes}=sampleLayout(target.sampleVariables,target.plan);
  return {...ratePlan(target,regions),regions:regions.length,bytes};
}
module.exports={ramBus,addressSignal,scalar,printable,valueText,typeOf,typedCatalog,selectSignals,
  layout,sampleLayout,channelPlan,scopePeriodsUs,MAX_CHANNELS,MAX_WATCHES};
