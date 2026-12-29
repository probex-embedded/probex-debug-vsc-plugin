// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../../prototype/i18n.js");
const fs=require("node:fs/promises");
const path=require("node:path").posix;
const {armIsa}=require("../architectures.cjs");
const {decodeXml}=require("../svd-text.cjs");
const {listZipEntries,extractZipEntry,parseXmlDocument,parseCmsisFlm}=require("../insight-io.cjs");
const devices=new Map();
const key=s=>s.replaceAll("\\","/").replace(/^\.\//,"").toLowerCase();
const children=(n,tag)=>n.children.filter(c=>c.tagName===tag);
const attr=(n,k)=>n?.getAttribute(k)??undefined;
function register(device){
  devices.set(device.board,device);
  return device;
}
function memory(device,core){
  const {memoryMap,flashBanks,ap,processor,svd}=core;
  return {memoryMap,flashBanks,ap,processor,dfp:device.dfp,svd};
}
async function open(file){
  const bytes=await fs.readFile(file);
  const entries=new Map(listZipEntries(bytes).map(e=>[key(e.name),e]));
  const descriptors=[...entries.keys()].filter(n=>n.endsWith(".pdsc"));
  const pdsc=descriptors.find(n=>!n.includes("/"))??descriptors[0];
  if(!pdsc)throw pxText.error("CMSIS-Pack：缺少 PDSC");
  async function read(name){
    const entry=entries.get(name===pdsc?pdsc:path.join(path.dirname(pdsc),key(name)))??entries.get(key(name));
    if(!entry)throw pxText.error("CMSIS-Pack：缺少 {0}",name);
    return Buffer.from(await extractZipEntry(bytes,entry));
  }
  return {pdsc,read};
}
async function load(file,part,processor){
  const {pdsc,read}=await open(file);
  const doc=parseXmlDocument(decodeXml(await read(pdsc)));
  const matches=[];
  function visit(node){
    const name=attr(node,"Dvariant")??attr(node,"Dname");
    if(name && ["device","variant"].includes(node.tagName) && (!part || key(name)===key(part)))matches.push(node);
    for(const c of node.children)if(["family","subFamily","device","variant"].includes(c.tagName))visit(c);
  }
  for(const root of children(doc.children[0],"devices"))visit(root);
  if(matches.length!==1)throw pxText.error("CMSIS-Pack：请指定唯一设备 (Dname/Dvariant)：{0}",(part??""));
  const chain=[];
  for(let n=matches[0];n;n=n.parent)chain.unshift(n);
  const chip=attr(matches[0],"Dvariant")??attr(matches[0],"Dname");
  const inherited=k=>chain.map(n=>attr(n,k)).filter(Boolean).at(-1);
  const vendor=inherited("Dvendor")?.split(":")[0];
  const all=tag=>chain.flatMap(n=>children(n,tag));
  const names=[...new Set(all("processor").map(n=>attr(n,"Pname")).filter(Boolean))];
  if(!processor && names.length>1)throw pxText.error("CMSIS-Pack：请选择 coreId：{0}",names.join(", "));
  processor??=names[0];
  const rows=tag=>all(tag).filter(n=>!attr(n,"Pname") || attr(n,"Pname")===processor);
  const last=(tag,k)=>rows(tag).map(n=>attr(n,k)).filter(Boolean).at(-1);
  const name=last("processor","Dcore")?.replace(/plus$/i,"+");
  if(!names.length && processor===name)processor=undefined;
  if(processor && !names.includes(processor))throw pxText.error("CMSIS-Pack：未知处理器 {0}",processor);
  if(!Object.hasOwn(armIsa,name))throw pxText.error("CMSIS-Pack：不支持的 Dcore {0}",name);
  const ref=last("debug","__apid");
  const port=ref && chain.flatMap(n=>n.children).findLast(n=>
    ["accessportV1","accessportV2"].includes(n.tagName) && attr(n,"__apid")===ref);
  if(ref && !port)throw pxText.error("CMSIS-Pack：缺少访问端口 {0}",ref);
  const ap=Number(attr(port,"index")??last("debug","__ap")??0);
  if(!Number.isInteger(ap)||ap<0||ap>255)throw pxText.error("CMSIS-Pack：AP 无效");
  const connection={mode:"arm_swd",transport:"swd",ap};
  const dp=Number(attr(port,"__dp")??last("debug","__dp")??0);
  const debugPort=rows("debugport").findLast(node=>Number(attr(node,"__dp")??0)===dp);
  const swdPort=debugPort && (children(debugPort,"swd")[0]??children(debugPort,"dp_swd")[0]);
  const jtagPort=debugPort && (children(debugPort,"jtag")[0]??children(debugPort,"dp_jtag")[0]);
  const enabled=protocol=>!["false","0"].includes(last("debugconfig",protocol)?.toLowerCase());
  const swd=enabled("swd") && (!jtagPort || !!swdPort);
  const jtag=enabled("jtag") && (!swdPort || !!jtagPort);
  if(attr(swdPort,"targetsel")!=null)connection.swdTargetSel=Number(attr(swdPort,"targetsel"));
  const tz=last("processor","Dtz"),fpu=last("processor","Dfpu");
  if(tz==="NO_TZ" || tz==="TZ")connection.trustZone=tz==="TZ";
  if(fpu)connection.fpu=fpu!=="NO_FPU";
  if(port?.tagName==="accessportV2"){
    const base=Number(attr(port,"address"));
    if(!Number.isSafeInteger(base)||base<0)throw pxText.error("CMSIS-Pack：APv2 地址无效");
    connection.apv2={base};
  }
  const regions=new Map(),algorithms=new Map();
  for(const n of rows("memory")){
    const id=attr(n,"id")??attr(n,"name");
    const access=(attr(n,"access")??"").toLowerCase();
    if(access.includes("p") || /PERIPH/i.test(id))continue;
    const type=/FLASH|ROM|MRAM/i.test(id)?"flash":
      access.includes("w") || (!access && /^(I?RAM|SRAM)/i.test(id))?"ram":
      access.includes("x")?"flash":undefined;
    const start=Number(attr(n,"start")),end=start+Number(attr(n,"size"));
    if(start>=0 && end>start && end<=2**32)
      regions.set(id??start,{name:id??type,start,end,type,alias:attr(n,"alias")});
  }
  for(const region of regions.values()){
    const visited=new Set();
    let root=region;
    while(root.alias && regions.has(root.alias)){
      if(visited.has(root))throw pxText.error("CMSIS-Pack：内存别名循环引用 {0}",region.name);
      visited.add(root);
      root=regions.get(root.alias);
    }
    if(root.type)region.type=root.type;
  }
  for(const n of rows("algorithm")){
    const start=Number(attr(n,"start")),loader=attr(n,"name");
    if(!Number.isInteger(start) || !/\.flm$/i.test(loader) ||
       !["Keil","CMSIS","CMSIS-Pack"].includes(attr(n,"style")??"Keil"))continue;
    if(!algorithms.has(start))algorithms.set(start,new Map());
    algorithms.get(start).set(key(loader),n);
  }
  const flashBanks=[];
  for(const [start,choices] of algorithms){
    const candidates=[...choices.values()];
    const defaults=candidates.filter(n=>["1","true"].includes(attr(n,"default")));
    const selected=defaults.length?defaults:candidates;
    // Never silently choose the last of several incompatible board loaders.
    if(selected.length!==1)continue;
    const n=selected[0],loader=attr(n,"name");
    let flm;
    try{flm=parseCmsisFlm(await read(loader),loader)}
    catch{continue} // A missing optional algorithm must not block SWD attach or RAM.

    const region=[...regions.values()].find(r=>r.type==="flash" && r.start<=start && start<r.end);
    const end=Math.min(start+Number(attr(n,"size")??flm.szDev),region?.end??Infinity);
    const sectors=flm.sectors.filter(s=>s.addrOffset<end-start).map(s=>[s.addrOffset,s.size]);
    if(!sectors.length || !(end>start && end<=2**32))continue;
    flashBanks.push({name:flm.deviceName,loader,start,end,sectors});
    if(!region)regions.set(start,{name:flm.deviceName,start,end,type:"flash"});
  }
  // The native DFP compiler resolves sequence inheritance and calls.
  if(rows("sequences").some(group=>children(group,"sequence")
      .some(seq=>!attr(seq,"Pname") || attr(seq,"Pname")===processor)))connection.dfpLaunch=true;
  const label=[processor,name,"AP"+ap].filter(Boolean).join(" · ");
  const core={name,jtag,swd,id:processor??name,processor,label,access:label,ap,connection,driver:"cortex-swd",
    machine:40,isa:armIsa[name],attach:true,launch:true,svd:last("debug","svd"),
    memoryMap:[...regions.values()].filter(r=>r.type),flashBanks};
  const previous=[...devices.values()].find(d=>d.dfp===file && d.chip===chip && d.cores[0].id===core.id);
  const board=previous?.board??["pack",devices.size+1,chip,core.id].join(":").toLowerCase();
  return register({provider:"pack",board,dfp:file,name:chip,chip,part:chip,vendor,family:inherited("Dfamily"),
    cores:[core],arch:"ARM_CORTEX_M",core:name,isa:core.isa,clocks:[5,10,2,1],clockMHz:5});
}
module.exports={load,register,open,memory,describe:id=>devices.get(id),entries:()=>[]};
