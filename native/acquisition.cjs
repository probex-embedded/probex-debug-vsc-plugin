// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {scopePeriodsUs,sampleLayout,typeOf}=require("./signals.cjs");
const {hex}=require("../prototype/session.js");
const {readScalar}=require("./insight-live.cjs");

function requestWindow({rate,count,continuous,trigger},plan,variables=[]) {
  if(!scopePeriodsUs.includes(1e6/rate) || plan?.rates && !plan.rates.includes(rate) ||
      ![64,128,256,512,1024].includes(count) || count>rate)
    throw Error(pxText("请选择当前通道和调试时钟支持的采样率，每窗最多 1 秒"));
  const window={rate,count,continuous:continuous===true};
  if(trigger!=null){
    const {index,rise,level}=trigger;
    if(!Number.isInteger(index) || !variables[index] || !Number.isFinite(level) || typeof rise!=="boolean" || continuous)
      throw Error(pxText("请选择触发通道、边沿和有效阈值"));
    window.trigger={index,rise,level,channel:variables[index].name};
  }
  return window;
}
// Persist the symbol, never the old slot or its memory address.
function scopeSettings(message,plan,variables){
  const {rate,count,trigger}=requestWindow(message,plan,variables);
  return {rate,count,relative:message.relative===true,
    split:typeof message.split==="boolean"?message.split:undefined,
    trigger:trigger && {name:trigger.channel,level:trigger.level,rise:trigger.rise}};
}
function crossings(rows,column,level,rise=true) {
  const indices=[];
  for(let i=1;i<rows.length;i++){
    const a=rows[i-1][column],b=rows[i][column];
    if(Number.isFinite(a) && Number.isFinite(b) && (rise?a<level && b>=level:a>level && b<=level))indices.push(i);
  }
  return indices;
}
function statistics(rows,i,type) {
  const values=rows.map(row=>row[i]).filter(Number.isFinite);
  const invalid=rows.length-values.length;
  const result={invalid,min:null,max:null,mean:null,peak_to_peak:null,threshold:null,frequency_hz:null};
  if(!values.length)return result;
  const min=Math.min(...values),max=Math.max(...values);
  const midpoint=min/2+max/2;
  const threshold=type.startsWith("f")?midpoint:Math.ceil(midpoint);
  const rises=crossings(rows,i,threshold);
  const frequency=!invalid && rises.length>1?(rises.length-1)*1e6/(rows[rises.at(-1)][0]-rows[rises[0]][0]):null;
  return {...result,min,max,mean:values.reduce((s,v)=>s+v/values.length,0),peak_to_peak:max-min,
    threshold,frequency_hz:Number.isFinite(frequency)?Math.round(frequency*100)/100:null};
}

// Every time coordinate comes from the probe cycle counter. A window does
// not imply continuous acquisition across successive USB requests.
function waveform(result,window,id,variables) {
  const {rate,count,trigger}=window;
  const {regions,fields,bytes}=window.fields?window:sampleLayout(variables);
  if((result.strict!==true && result.timing!=="probe_ticks") || result.captured_sets!==count || result.preview_truncated ||
      !Array.isArray(result.samples) || result.samples.length!==count ||
      !Number.isFinite(result.probe_cpu_hz) || result.probe_cpu_hz<=0 ||
      (count>1 && (!Number.isFinite(result.achieved_hz) || result.achieved_hz<=0)) ||
      !Number.isInteger(result.late_frames) || result.late_frames<0)
    throw Error(pxText("探针没有返回完整的定时采样窗口"));
  const channels=variables.map(v=>v.name);
  const view=new DataView(new ArrayBuffer(bytes));
  let prev=-1;
  const raw=Buffer.alloc(bytes*count);
  const rows=result.samples.map(({values,t_us,index},i)=>{
    if(index!==i || !Number.isFinite(t_us) || t_us<0 || t_us<=prev || !Array.isArray(values) || values.length!==regions.length)
      throw Error(pxText("采样时序或通道数据不完整"));
    prev=t_us;
    let offset=0;
    for(const [j,r] of regions.entries()){
      if(!Array.isArray(values[j]) || values[j].length!==r.length/4)throw Error(pxText("采样时序或通道数据不完整"));
      for(const value of values[j]){
        if(!Number.isInteger(value) || value<0 || value>0xffffffff)throw Error(pxText("采样时序或通道数据不完整"));
        view.setUint32(offset,value,true);
        offset+=4;
      }
    }
    raw.set(new Uint8Array(view.buffer),i*bytes);
    return [t_us,...fields.map(f=>{
      const v=readScalar(view,f.offset,f.type);
      return Number.isFinite(v)?v:null;
    })];
  });
  const stats=Object.fromEntries(channels.map((name,i)=>[name,statistics(rows,i+1,fields[i].type)]));
  const hit=trigger && crossings(rows,trigger.index+1,trigger.level,trigger.rise)[0];
  return {id,time:Date.now(),channels,rows,stats,rate,count,hz:result.achieved_hz,late:result.late_frames,
    frames:result.frames,elapsed_ms:result.elapsed_ms,probe_hz:result.probe_cpu_hz,
    first_cycle:result.samples[0].cycles,max_phase_error_us:result.max_phase_error_us,
    ...(result.deadline_origin_cycles!=null && {deadline_origin_cycles:result.deadline_origin_cycles,
      max_deadline_lateness_us:result.max_deadline_lateness_us}),
    cycles:result.samples.map(sample=>sample.cycles),raw:raw.toString("base64"),sampleBytes:bytes,
    regions:regions.map(r=>({address:hex(r.address),length:r.length})),offsets:fields.map(f=>f.offset),
    columns:["t_us",...channels],types:variables.map(typeOf),addresses:variables.map(v=>hex(v.address)),
    command:result.arch==="arm_swd" || result.arch==="arm_jtag"?"0x0F":"0x2D",
    ...(hit!=null && {trigger:{...trigger,sample:hit,t_us:rows[hit][0]}})};
}
// The transport validates sequence and deadlines before releasing a block.
// Split at display boundaries only, carrying partial windows across USB frames.
function* streamWindows(block,window,final=false){
  const {bytes}=window,stride=8+bytes;
  if(block.started){
    delete window.tail;
    delete window.streamOrigin;
    delete window.latest;
    window.frameEnds=[];
    window.received=0;
  }
  const raw=Buffer.from(block.scope_data,"base64"),hz=block.probe_cpu_hz;
  if(raw.length!==block.captured_sets*stride || raw.length && !(hz>0))
    throw pxText.error("采样时序或通道数据不完整");
  const first=block.first_set??window.received??0;
  if(first!==(window.received??0))throw pxText.error("采样时序或通道数据不完整");
  // Close a short window at a wire handoff. Never interpolate across a gap.
  if(block.service_breaks?.length){
    let frame=0,row=0,origin=window.streamOrigin??block.first_origin;
    for(const [limit,next] of [...block.service_breaks,[block.frame_sets.length,null]]){
      if(!Number.isInteger(limit) || limit<frame || limit>block.frame_sets.length)
        throw pxText.error("采样时序或通道数据不完整");
      if(limit>frame){
        const frames=block.frame_sets.slice(frame,limit),n=frames.reduce((a,b)=>a+b,0);
        yield* contiguousWindows(window,raw.subarray(row*stride,(row+n)*stride),hz,
          first+row,frames,origin,block.arch);
        row+=n;
      }
      if(next!=null){
        const pending=(window.tail?.length??0)/stride;
        if(pending>0){
          yield* contiguousWindows({...window,count:pending},raw.subarray(0,0),hz,
            first+row,[],origin,block.arch);
        }
        delete window.tail;
        window.frameEnds=[];
        origin=next;
      }
      frame=limit;
    }
    if(row!==block.captured_sets)throw pxText.error("采样时序或通道数据不完整");
  }else{
    yield* contiguousWindows(window,raw,hz,first,block.frame_sets,block.origin,block.arch);
  }
  window.streamOrigin=block.origin;
  // USB cancellation may end between display windows. Publish only actual
  // samples from the final epoch; never bridge the RTT transaction.
  if(final && window.tail?.length){
    const count=window.tail.length/stride;
    yield* contiguousWindows({...window,count},Buffer.alloc(0),hz,window.received,[],block.origin,block.arch);
    delete window.tail;
    window.frameEnds=[];
  }
}
function* contiguousWindows(window,raw,hz,first,frameSets,epoch,arch){
  const {bytes,count}=window,stride=8+bytes,size=count*stride;
  const ends=window.frameEnds??=[];
  let end=first;
  for(const n of frameSets??(raw.length?[raw.length/stride]:[])){
    if(!Number.isSafeInteger(n) || n<1)throw pxText.error("采样时序或通道数据不完整");
    ends.push(end+=n);
  }
  if(end!==first+raw.length/stride)throw pxText.error("采样时序或通道数据不完整");
  window.received=end;
  // The transport has already validated the sequence and timing. Publish
  // the newest raw row even if the display or trigger window is incomplete.
  if(raw.length)window.latest={time:Date.now(),data:Buffer.from(raw.subarray(-bytes))};
  const base=first-(window.tail?.length??0)/stride;
  const period=window.rate?BigInt(Math.floor(hz*Math.round(1e6/window.rate)/1e6)):0n;
  const data=window.tail?.length?Buffer.concat([window.tail,raw]):raw;
  window.tail=data.subarray(data.length-data.length%size);
  for(let start=0;start+size<=data.length;start+=size){
    const origin=data.readBigUInt64LE(start);
    const index0=base+start/stride;
    const due=epoch==null?origin:BigInt(epoch)+BigInt(index0)*period;
    let worst=0;
    let frames=0;
    while(ends.length){
      frames++;
      if(ends[0]>index0+count)break;
      if(ends.shift()===index0+count)break;
    }
    const samples=[];
    for(let index=0,offset=start;index<count;index++,offset+=stride){
      const tick=data.readBigUInt64LE(offset);
      if(period){
        const error=Number(tick-due-BigInt(index)*period);
        if(Math.abs(error)>Number(period)/20)throw Error("Probe sample missed its deadline");
        worst=Math.max(worst,Math.abs(error));
      }
      let cursor=offset+8;
      const values=(window.regions??[{length:bytes}]).map(({length})=>{
        const words=[];
        for(let end=cursor+length;cursor<end;cursor+=4)words.push(data.readUInt32LE(cursor));
        return words;
      });
      samples.push({index,cycles:Number(tick),t_us:Number(tick-origin)*1e6/hz,values});
    }
    const duration=samples.at(-1).t_us;
    yield {arch,strict:true,captured_sets:count,probe_cpu_hz:hz,late_frames:0,
      frames,deadline_origin_cycles:Number(due),max_phase_error_us:worst*1e6/hz,
      ...(arch==="arm_swd" && {max_deadline_lateness_us:worst*1e6/hz}),
      achieved_hz:count>1?(count-1)*1e6/duration:null,elapsed_ms:duration/1000,samples};
  }
}
module.exports={streamWindows,requestWindow,scopeSettings,waveform,crossings,statistics};
