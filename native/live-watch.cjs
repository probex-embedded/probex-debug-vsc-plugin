// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {coherence}=require("./memory-map.cjs");
const {layout,selectSignals,MAX_WATCHES,printable,scalar,valueText}=require("./signals.cjs");

const watchIntervals=[100,250,500,1000,2000];
function configureWatch(target,names,interval=target.watchInterval??250){
  const variables=selectSignals(target.image?.bindingInfo,names,MAX_WATCHES,{allowStopped:true});
  // Observe selection and acquisition are independent. Opening a project
  // with saved watches must not cause a target read or start a timer.
  if(variables.length)layout(variables,target.plan);
  return {variables,interval,active:false,count:0,rows:[]};
}

// Reuse the last acquired row only for this same poll. A held/stale display
// or a window acquired before the observations began is not a measurement.
async function observe(board,target,watch,frame,paused=false,beforeRead,readSample){
  if(!watch.variables.length)throw Error(pxText("请先添加观察变量"));
  const fromScope=new Map(),rawRows=new Set();
  if(!paused && frame?.rows.length)frame.channels.forEach((name,i)=>{
    const v=watch.variables.find(v=>v.name===name);
    if(v && !v.haltOnly && v.address===Number(frame.addresses[i]) && v.type===frame.types[i]){
      const n=frame.rows.at(-1)[i+1];
      if(n!=null)fromScope.set(name,n);
    }
  });
  if(!paused && readSample)for(const v of watch.variables){
    if(v.haltOnly)continue;
    const raw=readSample(v.address,v.size);
    if(raw){fromScope.set(v.name,scalar(raw,v));rawRows.add(v.name)}
  }
  const measured=new Map();
  const cpu=paused && target.plan?.machine!==40;
  const missing=watch.variables.filter(v=>(paused || !v.haltOnly) && !fromScope.has(v.name));
  if(missing.length){
    await beforeRead?.();
    const {regions,fields,bytes}=layout(missing,target.plan,cpu);
    const reads=[];
    if(cpu){
      for(const {address,length} of regions)reads.push({address,data:await board.cpuBytes(address,length)});
    }else reads.push(...await board.captureWindows(regions.map(r=>({start:r.address,end:r.address+r.length}))));
    const buffer=Buffer.alloc(bytes);
    let offset=0;
    for(const r of regions){
      const part=reads.find(w=>w.address===r.address && w.data.length===r.length);
      if(!part)throw Error(pxText("实时变量未完整返回，请重新读取"));
      part.data.copy(buffer,offset);
      offset+=r.length;
    }
    missing.forEach((v,i)=>measured.set(v.name,scalar(buffer,v,fields[i].offset)));
  }
  const time=Date.now();
  const rows=watch.variables.map((v,i)=>{
    const prev=watch.rows[i];
    if(v.haltOnly && !paused)return {name:v.name,unavailable:pxText("仅暂停时可读"),changes:prev?.changes??0,
      min:prev?.min,max:prev?.max};
    const scope=fromScope.has(v.name);
    const value=printable(scope?fromScope.get(v.name):measured.get(v.name));
    const finite=Number.isFinite(value);
    const changed=!!prev && !prev.unavailable && !Object.is(value,prev.value);
    const access=cpu?"progbuf":scope?"periodic_dump":target.plan?.machine===40?"mem-ap":"sba";
    return {name:v.name,value,access,coherence:coherence(target,v.address,v.size,access),hex:valueText(v,value,true),text:valueText(v,value),
      changed,changes:(prev?.changes??0)+Number(changed),
      min:finite?Math.min(prev?.min??value,value):prev?.min,
      max:finite?Math.max(prev?.max??value,value):prev?.max,
      ...(scope && !rawRows.has(v.name) && {window:frame.id,point:frame.rows.length-1})};
  });
  return {time,valid:true,period:watch.time?time-watch.time:undefined,rows,count:watch.count+1,error:undefined};
}
module.exports={configureWatch,observe,watchIntervals};
