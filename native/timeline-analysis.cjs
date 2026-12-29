// SPDX-License-Identifier: BSD-3-Clause
"use strict";

// Nodes cover powers of two complete archive windows. Only the aggregate
// run times survive eviction. Boundary windows always use the original data.
class RunIndex {
  constructor(trace,marks){
    this.trace=trace;
    this.marks=marks;
    this.cache=new Map();
    this.tiles=new Map();
    this.tileEntries=0;
  }
  async node(i,size,cancel){
    const key=i+"/"+size;
    if(this.cache.has(key))return this.cache.get(key);
    const times=new Map();
    const add=(id,n)=>{if(n>0)times.set(id,(times.get(id)||0)+n)};
    if(size===1){
      const a=this.marks[i],b=this.marks[i+1];
      const {segments}=await this.trace.range(a,b);
      for(const s of segments)add(s.laneId,Math.min(s.endUs,b)-Math.max(s.startUs,a));
      await new Promise(resolve=>setImmediate(resolve));
    }else{
      for(const j of [i,i+size/2]){
        if(cancel())return;
        const child=await this.node(j,size/2,cancel);
        if(!child)return;
        for(const [id,us] of child)add(id,us);
      }
    }
    this.cache.set(key,times);
    return times;
  }
  async range(from,to,follow,cancel,page){
    const bounds=this.marks;
    let lo=0,hi=bounds.length;
    while(lo+1<hi){
      const mid=(lo+hi)>>1;
      if(bounds[mid]<=from)lo=mid;else hi=mid;
    }
    let last=lo;
    while(last+1<bounds.length && bounds[last+1]<to)last++;
    if(last-lo<5)return;
    const buckets=[],width=(to-from)/1024;
    // The detail list is paged separately from the entire time scale.
    const detail=follow?last:Math.min(last,Math.max(lo,page??lo));
    for(let i=lo;i<=last;){
      if(cancel())return;
      const a=Math.max(from,bounds[i]);
      let size=1;
      if(a===bounds[i]){
        while(i%(size*2)===0 && i+2*size<=last && bounds[i+2*size]-a<=width)size*=2;
        if(i+size<=last && bounds[i+size]-a<=width){
          const times=await this.node(i,size,cancel);
          if(!times)return;
          for(const [laneId,us] of times)buckets.push({laneId,startUs:a,endUs:bounds[i+size],us});
          i+=size;
          continue;
        }
      }
      const b=Math.min(to,bounds[i+1]??to);
      // Cache fine summaries for repeated live refreshes. Partial edges
      // and zoom levels finer than a tile query the archive directly.
      const resolution=2**Math.ceil(Math.log2(Math.max(1,(b-a)/width)));
      const reusable=a===bounds[i] && b===bounds[i+1];
      const key=i+"/"+resolution;
      let tile=reusable && this.tiles.get(key);
      if(!tile){
        const {segments}=await this.trace.range(a,b);
        if(cancel())return;
        tile=aggregate(segments,a,b,resolution);
        if(reusable && tile.length){
          this.tiles.set(key,tile);
          this.tileEntries+=tile.length;
          while(this.tileEntries>this.trace.capacity){
            const key=this.tiles.keys().next().value;
            this.tileEntries-=this.tiles.get(key).length;
            this.tiles.delete(key);
          }
        }
        await new Promise(resolve=>setImmediate(resolve));
      }
      for(const bucket of tile)buckets.push(bucket);
      i++;
    }
    return {buckets:aggregate(buckets,from,to,1024),page:detail,pageFirst:lo,pageLast:last,detailFrom:Math.max(from,bounds[detail]),detailTo:Math.min(to,bounds[detail+1]??to)};
  }
}

function aggregate(segments,from,to,count){
  const width=(to-from)/count,sums=new Map();
  for(const s of segments){
    const a=Math.max(from,s.startUs),b=Math.min(to,s.endUs);
    if(b<=a)continue;
    const fraction=s.us==null?1:s.us/(s.endUs-s.startUs);
    let bins=sums.get(s.laneId);
    if(!bins)sums.set(s.laneId,bins=new Map());
    for(let k=Math.max(0,Math.floor((a-from)/width));k<count;k++){
      const x=from+width*k;
      if(x>=b)break;
      const overlap=Math.min(b,k+1===count?to:from+width*(k+1))-Math.max(a,x);
      if(overlap>0)bins.set(k,(bins.get(k)||0)+overlap*fraction);
    }
  }
  const buckets=[];
  for(const [laneId,bins] of sums)
    for(const [k,us] of bins)buckets.push({laneId,startUs:from+k*width,endUs:from+(k+1)*width,us});
  return buckets;
}

function metric(row,key,value){
  const m=row[key]??={min:value,max:value,sum:0,count:0};
  m.min=Math.min(m.min,value);m.max=Math.max(m.max,value);m.sum+=value;m.count++;
}

// Count complete dispatches and ISR calls only. Nested interrupts consume
// their own execution time, not the interrupted context's CPU time.
class Scheduling {
  constructor(){
    this.rows=new Map();
    this.gaps=this.count=this.depth=this.switches=0;
    this.reset();
  }
  reset(){
    this.stack=[];this.task=null;this.previous=null;this.starts=new Map();
  }
  row(id,name){
    if(!this.rows.has(id))this.rows.set(id,{id,name,us:0,preemptions:0});
    return this.rows.get(id);
  }
  add(page){
    for(const l of page.lanes){
      if(!l.us && l.maxReadyUs==null)continue;
      const row=this.row(l.id,l.name);
      row.us+=l.us;
      if(l.maxReadyUs!=null)row.delay=Math.max(row.delay??0,l.maxReadyUs);
    }
    for(const e of page.events){
      this.count++;
      if(["Overflow","Trace start","Trace stop","Init"].includes(e.apiName)){
        if(e.apiName==="Overflow")this.gaps++;
        this.reset();continue;
      }
      const time=e.timestampUs,id=e.laneId;
      const active=this.stack.at(-1)??this.task;
      if(active)active.us+=time-active.at;
      if(e.type==="ISR_ENTER"){
        if(active)active.row.preemptions++;
        this.stack.push({row:this.row(id,e.contextName),us:0,at:time});
        this.depth=Math.max(this.depth,this.stack.length);
      }else if(e.type==="ISR_EXIT"){
        const irq=this.stack.pop();
        if(irq && irq.row.id===id)metric(irq.row,"execution",irq.us);
        if(e.apiName==="ISR to scheduler")this.task=null;
      }else if(e.type==="TASK_START"){
        if(this.previous && this.previous!==id)this.switches++;
        this.previous=id;
        const row=this.row(id,e.contextName);
        if(this.starts.has(id))metric(row,"period",time-this.starts.get(id));
        this.starts.set(id,time);
        this.task={row,us:0,at:time};
      }else if(e.apiName==="Task stop"){
        if(this.task)metric(this.task.row,"execution",this.task.us);
        this.task=null;
      }else if(e.apiName==="Task terminate" || e.apiName==="Task create")this.starts.delete(id);
      const next=this.stack.at(-1)??this.task;
      if(next)next.at=time;
    }
  }
}
module.exports={RunIndex,Scheduling};
