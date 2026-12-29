// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {memoryAccess}=require("./memory-map.cjs");
const {ramBus}=require("./signals.cjs");
function controlBlock(plan,address,size) {
  if(address==null || address%4 || size!=null && size!==0 && (!Number.isInteger(size) || size<48) ||
      ramBus(plan,address,size||48)==null) throw pxText.error("当前 ELF 没有有效的 RAM RTT 控制块");
}
const binaryName=name=>/^sysview$/i.test(String(name??"").split("\0")[0].trim());
function terminalChannel(ch) {
  return ch && !binaryName(ch.name) && Number.isInteger(ch.capacity) && ch.capacity>=2 && ch.capacity<=0xffffffff &&
    Number.isInteger(ch.index??0) && (ch.index??0)>=0 && (ch.index??0)<16 &&
    [ch.read_offset,ch.write_offset].every(v=>v===undefined || Number.isInteger(v) && v>=0 && v<ch.capacity);
}
function terminals(list) {
  if(!Array.isArray(list) || list.length>16)return [];
  const valid=list.filter(terminalChannel);
  return valid.filter(ch=>valid.filter(c=>(c.index??0)===(ch.index??0)).length===1)
    .map(({index=0,name,capacity})=>({index,name,capacity}));
}
function choose(channels,index,saved){
  if(index!=null)return channels.find(c=>c.index===index);
  if(saved){
    const matching=channels.filter(c=>c.name===saved.name);
    const exact=matching.find(c=>c.index===saved.index);
    if(exact)return exact;
    if(saved.name && matching.length===1)return matching[0];
  }
  return channels[0];
}

// Passive preview mirrors Insight's RV32 descriptor and alias handling.
// Never use RTT read/ack here, even if the read-only path fails.
function reader(live) {
  const {plan}=live.target;
  return async(address,length,allowFlash=false)=>{
    const start=address-address%4,end=Math.ceil((address+length)/4)*4;
    const flash=allowFlash && plan.ranges?.some(r=>r.type==="flash" && start>=r.start && end<=r.end);
    const bus=flash?start:ramBus(plan,start,end-start);
    if(bus==null || bus%4) throw pxText.error("RTT 数据不在目标 RAM 范围");
    const cpu=!flash && memoryAccess(live.target,start,end-start,live.adapter?.session?.phase==="paused")==="progbuf";
    const chunks=[];
    for(let ptr=start;ptr<end;ptr+=4096) {
      if(!live.current()) throw pxText.error("RTT 会话已结束");
      const size=Math.min(4096,end-ptr);
      const chunk=cpu?await live.board.cpuBytes(ptr,size):await live.board.read(bus+ptr-start,size);
      if(!live.current()) throw pxText.error("RTT 会话已结束");
      if(chunk.length!==size) throw pxText.error("RTT 数据读取不完整");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).subarray(address-start,address-start+length);
  };
}
async function upChannels(live,read,cb){
  const {plan,rttSize}=live.target;
  const header=await read(cb,48);
  const up=header.readUInt32LE(16),down=header.readUInt32LE(20),extent=24+24*(up+down);
  const blockBus=ramBus(plan,cb,extent);
  if(header.toString("latin1",0,11)!=="SEGGER RTT\0" || !up || up>16 || down>16 ||
      blockBus==null || rttSize && extent>rttSize)
    throw pxText.error("目标尚未初始化 SEGGER RTT 上行通道");
  const bytes=up===1?header:Buffer.concat([header,await read(cb+48,24*(up-1))]);
  const list=[];
  let binary=0;
  for(let index=0;index<up;index++){
    const pos=24+24*index;
    const nameAddress=bytes.readUInt32LE(pos),buffer=bytes.readUInt32LE(pos+4);
    const capacity=bytes.readUInt32LE(pos+8);
    const writeOffset=bytes.readUInt32LE(pos+12),readOffset=bytes.readUInt32LE(pos+16);
    const bus=ramBus(plan,buffer,capacity);
    if(!buffer || capacity<2 || Math.max(writeOffset,readOffset)>=capacity ||
        bus==null || bus<blockBus+extent && bus+capacity>blockBus)continue;
    let name;
    if(nameAddress){
      const bank=plan.ramRanges.find(b=>nameAddress>=b.start && nameAddress<b.end)??
        plan.ranges?.find(b=>b.type==="flash" && nameAddress>=b.start && nameAddress<b.end);
      if(!bank)continue;
      const limit=Math.min(32,bank.end-nameAddress);
      const raw=await read(nameAddress,limit,true);
      name=raw.toString("utf8").split("\0")[0].trim();
      if(binaryName(name)){binary++;continue}
    }
    list.push({index,name,buffer,capacity,writeOffset,readOffset});
  }
  if(!list.length)throw Error(binary?pxText("仅发现 SysView 二进制通道，没有 RTT 文本终端"):pxText("RTT 上行缓冲区或游标无效"));
  return {list,binary};
}
async function peek(live,index){
  const {rttAddress:cb,rttSize,plan}=live.target;
  controlBlock(plan,cb,rttSize);
  if(!await live.connect())return false;
  const read=reader(live);
  const {list,binary}=await upChannels(live,read,cb);
  const ch=choose(list,index,live.target.rttPreferences?.up);
  if(!ch){
    // The application reconfigured RTT. Publish the new list but do not
    // read a different channel on behalf of a previous selection.
    live.data.rtt={address:cb,ready:false,peek:true,channels:{up:terminals(list),down:[]},binary,
      upChannel:list[0].index,up:list[0].capacity,down:0,maxWrite:0,rx:0,tx:0,entries:[],
      ...pxText.field("status",pxText.message("原上行通道已关闭，请确认新通道后再预览"))};
    return true;
  }
  const {name,buffer,capacity,writeOffset,readOffset}=ch;
  const available=(writeOffset-readOffset+capacity)%capacity;
  const length=Math.min(available,4096),first=Math.min(length,capacity-readOffset);
  const parts=[];
  if(first)parts.push(await read(buffer+readOffset,first));
  if(first<length)parts.push(await read(buffer,length-first));
  if(!live.current())return false;
  const text=Buffer.concat(parts).toString("utf8");
  live.data.protocol.rttReads++;
  live.data.rtt={address:cb,ready:true,peek:true,name,up:capacity,upChannel:ch.index,down:0,maxWrite:0,
    channels:{up:terminals(list),down:[]},binary,rx:length,tx:0,available,readOffset,writeOffset,buffer,
    ...pxText.field("status",pxText.message("只读预览 · 板端读指针保持不变")),
    entries:length?[{origin:live.stamp?.(),dir:"rx",channel:ch.index,bytes:length,time:Date.now(),text}]:[]};
  return true;
}

// Never attach another terminal's text or traffic counters to the channel
// shown in the UI. The adapter alone retains the other channel histories.
function instrumentView(data,adapter) {
  let annotate=entries=>entries;
  if(data && adapter){
    const s=adapter.session;
    const classify=row=>{
      if(!row?.session_id)return row;
      const same=row.session_id===adapter.id && row.generation===s.generation;
      const freshness=!same || row.valid===false?"historical":
        row.phase==="paused" && s.phase==="paused" && row.stop_identity===s.identity?"same_stop":
        row.phase===s.phase && row.phase!=="paused" && row.stop===s.stop?"observed":"historical";
      return {...row,freshness};
    };
    annotate=entries=>entries?.map(e=>e.origin?{...e,origin:classify(e.origin)}:e);
    data={...data,memory:classify(data.memory),rtos:classify(data.rtos),watch:classify(data.watch),
      capture:classify(data.capture),cited:classify(data.cited),
      peripherals:data.peripherals?.rows?{...data.peripherals,rows:data.peripherals.rows.map(classify)}:data.peripherals};
  }
  const r=data?.rtt;
  if(!r?.traffic || r.peek)return r?.entries?{...data,rtt:{...r,entries:annotate(r.entries)}}:data;
  const {traffic,remaining,entries,...rtt}=r;
  const selected=e=>e.channel===(e.dir==="rx"?r.upChannel:r.downChannel);
  return {...data,rtt:{...rtt,rx:traffic.rx[r.upChannel]??0,tx:traffic.tx[r.downChannel]??0,
    remaining:remaining?.[r.downChannel],entries:annotate(entries.filter(selected))}};
}
module.exports={controlBlock,terminals,choose,peek,binaryName,instrumentView};
