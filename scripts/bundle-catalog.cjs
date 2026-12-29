// SPDX-License-Identifier: BSD-3-Clause
// Import the probe backend's resolved device description. No scripts or
// executable loaders are taken from a catalog into the offline analyzer.
"use strict";
const fs=require("node:fs");
const path=require("node:path");
const zlib=require("node:zlib");
const {execFileSync}=require("node:child_process");
const {armIsa}=require("../native/architectures.cjs");

function valid(range){
  return range && Number.isSafeInteger(range.start) && range.start>=0 &&
    Number.isSafeInteger(range.size) && range.size>0 && range.start+range.size<=0x100000000;
}

// Multiple algorithms often describe the same physical address window.
// The offline view needs just address coverage. Keep adjacent banks separate
// and reject contradictory RAM/Flash types instead of choosing by precedence.
function coverage(device,board) {
  const ranges=[];
  const add=(type,r,physical)=>{
    if(!valid(r))return;
    const item={type,start:r.start,end:r.start+r.size};
    if(physical!=null && physical!==item.start)item.bus=physical;
    ranges.push(item);
  };
  for(const r of device.memory_regions??[]){
    if(r.kind==="ram" || r.kind==="flash")add(r.kind,r.range,r.alias_of);
  }
  for(const seq of device.sequence_regions??[]){
    for(const w of seq.windows)add("flash",w,seq.physical_start);
  }
  for(const [i,bank] of (device.flash_banks??[]).entries()){
    const allowed=board ? device.boards[board.name]?.banks.includes(i) : bank.board_id==null;
    if(!allowed)continue;
    for(const w of bank.windows)add("flash",w,bank.physical_start);
  }
  const result=[];
  for(const r of ranges.sort((a,b)=>a.start-b.start || b.end-a.end)){
    const prev=result.at(-1);
    if(!prev || prev.end<=r.start)result.push(r);
    else{
      if(prev.type!==r.type)return;
      if(prev.start===r.start && prev.end===r.end && prev.bus==null)prev.bus=r.bus;
      if(prev.bus!=null && r.bus!=null && prev.bus-prev.start!==r.bus-r.start)return;
      prev.end=Math.max(prev.end,r.end);
    }
  }
  if(!result.length)return;
  return result.map(r=>[r.type,r.start,r.end,...(r.bus==null?[]:[r.bus])]);
}

// Keep only the geometry for the backend's automatically programmable,
// internal banks. The runtime resolves and executes the original loader.
function programmingBanks(d,board){
  const banks=[];
  for(const [i,bank] of (d.flash_banks??[]).entries()){
    const loader=d.loaders?.[i];
    if(!loader?.sectors?.length || loader.external || !bank.auto_program)continue;
    if(d.routed_swd && loader.port!==d.routed_swd.base)continue;
    if(board?!d.boards[board.name]?.banks.includes(i):bank.board_id!=null)continue;
    for(const w of bank.windows)if(valid(w)){
      const sectors=loader.sectors.map(s=>[s.offset,s.sector_size]);
      banks.push({name:bank.name,start:w.start,end:w.start+w.size,sectors,ownership:bank.ownership,
        loader:bank.loader_id.split(":").at(-1)});
    }
  }
  return banks;
}

function compact(doc,variants=[]) {
  if(doc.schema_version!==1)throw Error("Unsupported ProbeX catalog schema");
  const chips=new Map(),maps=[],indices=new Map(),targets=[];
  const partKey=(vendor,part)=>JSON.stringify([vendor,part.toUpperCase()]);
  for(const d of doc.devices){
    if(d.arch!=="cortex-m" || !Object.hasOwn(armIsa,d.core) || !Number.isInteger(d.ap))continue;
    const key=partKey(d.vendor,d.part);
    if(!chips.has(key))chips.set(key,[]);
    chips.get(key).push(d);
  }
  const ids=new Set();
  function add(devices,board,id){
    const cores=[];
    for(const d of devices){
      if(board && !d.boards[board.name])continue;
      const map=coverage(d,board);
      if(!map)continue;
      const key=JSON.stringify(map);
      if(!indices.has(key))indices.set(key,maps.push(map)-1);
      const programCore=board?d.boards[board.name].program:undefined;
      cores.push({id:d.id,name:d.core,processor:d.processor,ap:d.ap,map:indices.get(key),
        jtag:d.jtag??undefined,bypass:d.bypass||undefined,programCore,dfpLaunch:d.scripted_swd||undefined,swd:d.direct_swd||undefined,apv2:d.routed_swd||undefined,
        banks:(d.direct_swd || d.scripted_swd || d.routed_swd) && programCore!==false?programmingBanks(d,board):undefined});
    }
    if(!cores.length)return;
    const {vendor,part,family}=devices[0];
    if(ids.has(id))throw Error("Duplicate catalog key "+id);
    ids.add(id);
    targets.push({id,vendor,chip:part,family,name:board?.name,aliases:board?.aliases,cores});
  }
  for(const devices of chips.values()){
    const {vendor,part}=devices[0];
    add(devices,undefined,"device:"+[vendor,part].map(s=>encodeURIComponent(s).toLowerCase()).join(":"));
  }
  for(const board of doc.boards){
    const variants=board.part_refs.map(part=>chips.get(partKey(board.vendor,part))).filter(Boolean);
    for(const devices of variants){
      const suffix=variants.length===1?"":"@"+encodeURIComponent(devices[0].part).toLowerCase();
      add(devices,board,board.id.toLowerCase()+suffix);
    }
  }
  // Boards without a separate memory device inherit their complete SoC
  // profile. The assembly manifest only selects a package and boot core.
  for(const v of variants){
    const device=targets.find(t=>t.id===v.device);
    if(!device || ids.has(v.id))throw Error("Invalid board reference "+v.id);
    const boot=device.cores.find(c=>c.id===v.bootCore);
    if(!boot)throw Error("Unknown boot processor "+v.bootCore);
    ids.add(v.id);
    targets.push({...device,id:v.id,name:v.name,aliases:v.aliases,part:v.part,
      cores:[boot,...device.cores.filter(c=>c!==boot).map(c=>({...c,programCore:false,banks:[]}))]});
  }
  return {maps,targets};
}

// Cargo and the catalog source are development tools only. Use a temporary
// manifest so building the VSIX never changes the backend checkout or lock.
function resolve(backend){
  const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"probex-boards-"));
  try{
    const file=path.join(dir,"catalog.json");
    const manifest=path.join(dir,"Cargo.toml");
    fs.writeFileSync(manifest,`[package]
name = "probex-vscode-catalog"
version = "0.0.0"
edition = "2021"
publish = false
[dependencies]
probex-cortex = { path = ${JSON.stringify(path.join(backend,"crates/probex-cortex"))}, features = ["bundled-catalog"] }
serde_json = "1"
`);
    fs.mkdirSync(path.join(dir,"src"));
    fs.copyFileSync(path.join(__dirname,"resolve-boards.rs"),path.join(dir,"src/main.rs"));
    fs.copyFileSync(path.join(backend,"Cargo.lock"),path.join(dir,"Cargo.lock"));
    const fd=fs.openSync(file,"w");
    try{
      execFileSync("cargo",["run","--offline","--manifest-path",manifest],{
        cwd:backend,stdio:["ignore",fd,"inherit"],env:{...process.env,CARGO_PROFILE_DEV_DEBUG:"0",CARGO_INCREMENTAL:"0",
          CARGO_TARGET_DIR:process.env.CARGO_TARGET_DIR||path.join(dir,"target")}});
    }finally{fs.closeSync(fd)}
    return JSON.parse(fs.readFileSync(file,"utf8"));
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}

function generate(backend,check){
  const root=path.join(__dirname,"../native/providers");
  const save=(name,bytes)=>{
    const file=path.join(root,name);
    if(check){
      if(!fs.readFileSync(file).equals(Buffer.from(bytes)))throw Error("Regenerate "+name);
    }else fs.writeFileSync(file,bytes);
  };
  const payload=compact(resolve(backend),require("./cortex-boards.json"));
  const revision=execFileSync("git",["-C",backend,"rev-parse","HEAD"],{encoding:"utf8"}).trim();
  const bytes=zlib.brotliCompressSync(JSON.stringify(payload),{
    params:{[zlib.constants.BROTLI_PARAM_QUALITY]:6}});
  save("cortex-m.json.br",bytes);
  const notices=["LICENSE","assets/dfp-inventory-NOTICE.txt","assets/pyocd-catalog-NOTICE.txt"];
  save("catalog-NOTICE.txt",["Device and board data from ProbeX backend "+revision,
    ...notices.map(file=>fs.readFileSync(path.join(backend,file),"utf8"))].join("\n\n"));
  const chips=payload.targets.filter(t=>!t.name);
  const boards=payload.targets.filter(t=>t.name);
  console.log({revision,vendors:new Set(chips.map(t=>t.vendor)).size,parts:chips.length,
    boards:new Set(boards.map(t=>t.id.split("@")[0])).size,boardVariants:boards.length,
    cores:chips.reduce((n,t)=>n+t.cores.length,0),maps:payload.maps.length,bytes:bytes.length});
}
if(require.main===module)generate(path.resolve(process.argv.slice(2).find(s=>!s.startsWith("--"))??"../probex-backend"),process.argv.includes("--check"));
module.exports={coverage,compact,resolve};

