// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {RunIndex,Scheduling}=require("./timeline-analysis.cjs");
const {TraceArchive}=require("./insight-live.cjs");

// Count decoded packets on the archive clock. Coarsen adjacent bins in
// place so zooming out never needs to reload the whole recording.
class TimelineArchive extends TraceArchive {
  overview={step:0.001,bins:[]};
  record(packet){
    super.record(packet);
    const o=this.overview;
    while(this.duration>=o.step*1024){
      const bins=o.bins;
      for(let i=0;i<bins.length;i+=2)bins[i/2]=(bins[i]??0)+(bins[i+1]??0);
      bins.length=Math.ceil(bins.length/2);
      o.step*=2;
    }
    const i=Math.floor(this.duration/o.step);
    o.bins[i]=(o.bins[i]??0)+1;
  }
}

// Insight evicts completed pages from RAM. Back its random access API with
// a private, disposable index. The original .svdat stays the source of truth.
// Live observation uses Insight's resident pages only. CSV is materialized
// on explicit export. Recording and replay retain their full file index.
class LiveArchive extends TimelineArchive {
  append(){} // No spool for the rolling window.
  record(packet){
    super.record(packet);
    if(this.pages.length && !this.pages[0].rows)this.pages.shift();
  }
  get floor(){return this.evicted?(this.pages[0]?.start??this.tail[0]?.startUs??0):0}
  density(){
    if(!this.evicted)return this.overview;
    const origin=this.floor,step=Math.max(.001,(this.duration-origin)/1024);
    const bins=[];
    for(const rows of [...this.pages.map(p=>p.rows),this.tail]){
      for(const row of rows){
        const i=Math.min(1023,Math.floor((row.startUs-origin)/step));
        bins[i]=(bins[i]??0)+1;
      }
    }
    return {origin,step,bins};
  }
}
function liveArchive(){
  let header;
  const trace=new LiveArchive(async(op,at,count,text)=>{
    if(op==="create")header=text;
    return "";
  });
  return {trace,dispose(){},async exportCsv(target){
    await trace.lastWrite;
    const csv=[header,...trace.pages.map(p=>trace.csv(p.rows)),trace.csv(trace.tail)];
    await fs.promises.writeFile(target,csv.join(""));
    return target;
  }};
}
function archive(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"probex-trace-"));
  const file=path.join(dir,"pages");
  let fd,destination;
  try{fd=fs.openSync(file,"wx+",0o600)}
  catch(e){fs.rmdirSync(dir);throw e}
  const trace=new TimelineArchive(async(op,at,count,text)=>{
    if(fd==null)return "";
    if(op==="export"){
      const target=destination;
      const out=fs.createWriteStream(target);
      const {pipeline}=require("node:stream/promises");
      await pipeline(fs.createReadStream(file,{end:at-1}),out,{end:false});
      await new Promise((resolve,reject)=>{out.once("error",reject);out.end(text,resolve)});
      return target;
    }
    const data=op==="read"?Buffer.alloc(count):Buffer.from(text);
    const transfer=op==="read"?fs.readSync:fs.writeSync;
    for(let pos=0;pos<data.length;){
      const n=transfer(fd,data,pos,data.length-pos,at+pos);
      if(!n)throw Error("SystemView index I/O");
      pos+=n;
    }
    return op==="read"?data.toString():file;
  });
  return {trace,async exportCsv(target){
    if(destination || fd==null)return;
    destination=target;
    try{return await trace.exportCsv()}finally{destination=undefined}
  },dispose(){
    if(fd==null)return;
    fs.closeSync(fd);
    fd=undefined;
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }};
}

async function windowData(trace,from,to,ready=new Map(),exclusive=false){
  const {segments,events}=await trace.range(from,to);
  if(exclusive)while(events.length && events.at(-1).timestampUs>=to)events.pop();
  const times=new Map();
  for(const s of segments){
    s.startUs=Math.max(s.startUs,from);
    s.endUs=Math.min(s.endUs,to);
    const length=s.endUs-s.startUs;
    if(length>0)times.set(s.laneId,(times.get(s.laneId)??0)+length);
  }
  // Pair only complete ready/start transitions within this window. A
  // dropped packet or task ID reuse invalidates all outstanding evidence.
  const latency=new Map();
  for(const e of events){
    const id=e.laneId;
    if(["Overflow","Trace start","Trace stop","Init"].includes(e.apiName))ready.clear();
    else if(["Task create","Task terminate","Task wait"].includes(e.apiName))ready.delete(id);
    else if(e.type==="TASK_READY" && !ready.has(id))ready.set(id,e.timestampUs);
    else if(e.apiName==="Task start" && ready.has(id)){
      e.readyUs=e.timestampUs-ready.get(id);
      ready.delete(id);
      latency.set(id,Math.max(latency.get(id)??0,e.readyUs));
    }
  }
  const lanes=trace.lanes.map(l=>({...l,us:times.get(l.id)??0,maxReadyUs:latency.get(l.id)}));
  return {from,to,segments:segments.filter(s=>s.startUs<s.endUs),events,lanes};
}

// Half-open intervals keep boundary events unique. Carry outstanding
// ready transitions across archive reads, including when the UI is zoomed in.
async function measure(trace,marks,from,to,cancelled){
  const ready=new Map(),stats=new Scheduling(),duration=to-from;
  for(const end of [...marks,to]){
    if(end<=from || end>to)continue;
    if(cancelled())return;
    const page=await windowData(trace,from,end,ready,true);
    stats.add(page);
    from=end;
    if(from===to)break;
    await new Promise(resolve=>setImmediate(resolve));
  }
  const kinds=new Map(trace.lanes.map(l=>[l.id,l.kind]));
  const tracks=[...stats.rows.values()].sort((a,b)=>b.us-a.us);
  const active=tracks.reduce((sum,l)=>sum+(kinds.get(l.id)==="idle"?0:l.us),0);
  const {count,gaps,depth,switches}=stats;
  return {count,gaps,depth,switches,tracks,activePct:100*active/duration,rate:switches*1e6/duration};
}

function timeline(panel,live,actions={}){
  const index=actions.stream?liveArchive():archive(),{trace}=index;
  let summary,measurement;
  // A retained editor for an older capture must not replace the current
  // session's evidence when the user scrolls back through it.
  if(live){live.timelineOwner=index;delete live.data.timeline}
  let closed=false,ready=false,finished=false,error="",timer,busy=false,dirty=false;
  let follow=!!live,span=live?1_000_000:undefined,from=0,cutoff=0;
  // Bound each query by the density of the capture, not the target clock.
  const marks=[0];
  let runs=new RunIndex(trace,marks);
  let indexed=0,revision=0,page,interval,frozen;
  const owner=()=>live?.timelineOwner===index && live.current();
  function schedule(delay=0){
    if(closed || !ready)return;
    dirty=true;
    if(!timer && !busy)timer=setTimeout(render,delay);
  }
  async function render(){
    timer=undefined;
    if(closed)return;
    busy=true;
    dirty=false;
    try{
      const duration=trace.duration;
      const floor=trace.floor??0,lower=Math.max(floor,cutoff);
      const width=Math.min(duration-lower,span??duration);
      const start=follow?duration-width:Math.max(lower,Math.min(from,duration-width));
      const end=follow?duration:start+width;
      const version=revision,cancel=()=>closed || revision!==version;
      const reuse=frozen && frozen.from===start && frozen.to===end && end<duration;
      let data=reuse?frozen:null;
      if(!data){
        const reduced=await runs.range(start,end,follow,cancel,page);
        if(cancel())return;
        data=await windowData(trace,reduced?.detailFrom??start,reduced?.detailTo??end,new Map(),!!reduced && reduced.page<reduced.pageLast);
        if(cancel())return;
        if(reduced){
          const totals=new Map();
          for(const s of reduced.buckets)totals.set(s.laneId,(totals.get(s.laneId)??0)+(s.us??s.endUs-s.startUs));
          data.lanes=data.lanes.map(l=>({...l,us:totals.get(l.id)??0,maxReadyUs:undefined}));
          const {buckets,...detail}=reduced;
          Object.assign(data,detail,{from:start,to:end,segments:buckets});
        }
        frozen=!follow && end<duration?data:null;
      }
      const status={stream:!!actions.stream,cutoff:lower,cleared:cutoff>floor,floor,session:!!live?.current(),recording:!!live && !finished,duration,total:trace.total,lost:trace.lost,gaps:trace.gaps,follow,finished,error:error||trace.error};
      if(owner())live.data.timeline=summary={interval,time:Date.now(),error:status.error,from_us:start,to_us:end,events_from_us:data.detailFrom??start,events_to_us:data.detailTo??end,total:status.total,lost:status.lost,
        gaps:status.gaps,channel:trace.channel,finished,lanes:data.lanes.filter(l=>l.us).map(({name,kind,us,maxReadyUs})=>({name,kind,us,maxReadyUs})),
        events:data.events.slice(-12).map(({timestampUs,contextName,apiName})=>({timestampUs,contextName,apiName}))};
      await panel.webview.postMessage({type:reuse?"progress":"trace",overview:trace.density?.()??trace.overview,...(reuse?{}:data),...status});
    }catch(e){
      if(!closed)await panel.webview.postMessage({type:"error",message:e.message});
    }finally{busy=false;if(dirty)schedule()}
  }
  const action=p=>Promise.resolve(p).catch(e=>!closed && panel.webview.postMessage({type:"error",message:e.message}));
  const listener=panel.webview.onDidReceiveMessage(m=>{
    if(m.type==="stopCapture" && live && !finished)return actions.stop?.();
    if(m.type==="exportCsv")return action(actions.exportCsv?.(index));
    if(m.type==="shareInterval" && interval)return action(actions.share?.(interval));
    if(m.type==="task" && live?.current())return action(actions.task?.(m.id,m.name));
    if(m.type==="measure"){
      interval=undefined;
      if(owner() && summary)delete summary.interval;
      measurement=m;
      if(!(m.from>=(trace.floor??0) && m.to<=trace.duration && m.to>m.from))return;
      const cancelled=()=>closed || measurement!==m;
      const reply=result=>!cancelled() && panel.webview.postMessage({type:"stats",id:m.id,...result});
      measure(trace,marks,m.from,m.to,cancelled).then(result=>{
        if(!result || cancelled())return;
        interval={fromUs:m.from,toUs:m.to,...result};
        if(owner() && summary)summary.interval=interval;
        return reply(result);
      },e=>reply({error:e.message}));
      return;
    }
    if(m.type==="ready")ready=true;
    else if(m.type==="range" && Number.isFinite(m.from) && Number.isFinite(m.span)){
      revision++;frozen=undefined;page=Number.isInteger(m.page)?m.page:undefined;
      if(m.clear && live && !finished)cutoff=trace.duration;
      else if(m.restore)cutoff=0;
      from=m.from;
      span=m.span>0?m.span:undefined;
      follow=!!m.follow;
    }else return;
    schedule();
  });
  panel.onDidDispose(()=>{
    closed=true;
    if(actions.stream && !finished)actions.stop?.();
    clearTimeout(timer);
    if(live?.timelineOwner===index){
      delete live.timelineOwner;
      if(live.data.timeline===summary)delete live.data.timeline;
    }
    listener.dispose();
    index.dispose();
  });
  return {
    trace,
    get closed(){return closed},
    feed(data,channel){
      if(closed || error)return;
      try{
        for(let i=0;i<data.length;i+=4096){
          trace.feed(data.subarray(i,i+4096),channel);
          if(trace.total-indexed>=2048 && trace.duration>marks.at(-1)){
            marks.push(trace.duration);
            indexed=trace.total;
          }
        }
        if(trace.floor>marks[0]){
          // RunIndex keys contain page numbers. Rebase them together.
          marks.splice(0,marks.length,trace.floor,...marks.filter(t=>t>trace.floor));
          runs=new RunIndex(trace,marks);
          page=undefined;
          revision++;
          if(measurement?.from<trace.floor)measurement=interval=undefined;
        }
        trace.flush();
        schedule(150);
      }catch(e){if(channel>=0){error=e.message;schedule()}}
    },
    finish(reason){
      if(closed)return;
      trace.finish();
      finished=true;
      error=reason||error;
      schedule();
    }
  };
}
module.exports={archive,windowData,timeline};
