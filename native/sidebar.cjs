"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const path=require("node:path");
const {regionAt}=require("./memory-map.cjs");
const {basename}=require('./targets.cjs');

function sourcePreview(t,focus){
  const row=t.byAddress.get(focus);
  const source=t.sources.get(row?.file);
  if(!source || !row.line)return;
  const first=Math.max(0,row.line-6);
  const text=source.split(/\r?\n/).slice(first,row.line+5).map((line,i)=>(first+i+1)+"  "+line).join("\n");
  return {file:basename(row.file),line:row.line,text,status:t.sourceStatus?.get(row.file)??"unknown"};
}

// Addresses come from the selected image. Only an explicit click may read memory.
function isDataSymbol(t,s){
  if(!t.hardware || s.type!=="OBJECT" || !s.name || !Number.isSafeInteger(s.address))return false;
  return ["ram","flash","rom"].includes(regionAt(t.plan.memoryMap,s.address)?.type);
}
function hasObject(t,{generation,name,address}){
  return t.generation===generation && t.image.symbols.some(s=>
    s.address===address && s.name===name && isDataSymbol(t,s));
}

function catalog(t,workspace){
  const files=[];
  for(const [key,lines] of t.lines){
    const file=t.files.get(key);
    const relative=file?workspace.asRelativePath(file,false):key;
    const parts=relative.split(/[\\/]/).filter(Boolean);
    const name=parts.pop();
    const external=path.isAbsolute(relative);
    // Keep real directory names and expansion keys locale-independent.
    // Only the synthetic headings are translated in the view.
    const heading=!file?"待关联":!parts.length?"工作区":undefined;
    const group=heading??parts.join("/");
    files.push({file:key,name,group,heading,external,address:lines.values().next().value,lines:lines.size,bound:!!file});
  }
  const external=files.filter(f=>f.external && f.bound);
  if(external.length){
    const root=external[0].group.split("/");
    for(const f of external){
      const directories=f.group.split("/");
      let n=0;
      while(n<root.length && root[n]===directories[n])n++;
      root.length=n;
    }
    for(const f of external){
      const parts=f.group.split("/").slice(root.length);
      f.heading="外部源码";
      f.group="外部源码/"+(parts.join("/")||root.at(-1)||"…");
    }
  }
  files.sort((a,b)=>Number(a.external)-Number(b.external)||a.group.localeCompare(b.group)||a.name.localeCompare(b.name));
  const symbols=t.image.symbols.filter(s=>s.type==="FUNC" && t.byAddress.has(s.address))
    .map(({name,address,displayName})=>({name:displayName??name,...(displayName && {raw:name}),address,file:t.byAddress.get(address).file}));
  const objects=[],seen=new Set();
  for(const entry of t.image.symbols){
    if(!isDataSymbol(t,entry))continue;
    const {name,address,size}=entry;
    const key=address+":"+name;
    if(seen.has(key))continue;
    seen.add(key);
    objects.push({name,address,size});
  }
  objects.sort((a,b)=>a.name.localeCompare(b.name)||a.address-b.address);
  return {type:"catalog",generation:t.generation,files,symbols,objects,
    target:{name:t.probe.name,probe:t.probe.address,board:t.plan?.name??t.plan?.chip??t.board,chip:t.core,core:t.access,
      symbolsOnAttach:t.hardware && t.request==="attach",elf:t.image.name,isa:t.image.isa||t.decoder,clock:t.clock,link:t.link,hardware:t.hardware,local:t.local}};
}

function sidebarState({session,target},focus){
  const at=target.byAddress.get(focus);
  const pc=session.phase==="paused"?target.byAddress.get(session.scene.pc):undefined;
  return {type:"state",generation:target.generation,phase:session.phase,file:at?.file,line:at?.line,pcFile:pc?.file};
}

module.exports={sourcePreview,catalog,sidebarState,hasObject};
