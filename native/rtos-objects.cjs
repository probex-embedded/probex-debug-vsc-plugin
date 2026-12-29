// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Feed kernel objects into Insight's existing task/owner/waiter model. The
// class IDs are ABI constants, but array indices, members and sizes are not.
const {member,recordLayout}=require("./thread-layout.cjs");
const rtClasses=new Map([
  [2,["rt_semaphore","Semaphore",{count:["value",2]}]],
  [3,["rt_mutex","Mutex",{count:["hold",1],owner:["owner"]}]],
  [4,["rt_event","EventGroup",{count:["set"]}]],
  [5,["rt_mailbox","Queue",{count:["entry",2],max:["size",2],senders:["suspend_sender_thread.next"]}]],
  [6,["rt_messagequeue","Queue",{count:["entry",2],max:["max_msgs",2],senders:["suspend_sender_thread.next"]}]],
  [10,["rt_timer","Timer",{callback:["timeout_func"],period:["init_tick"],due:["timeout_tick"],flags:["parent.flag",1]}]]
]);

function objectLayout(types,id){
  const def=rtClasses.get(id);
  if(!def)return;
  const [type,kind,fields]=def,record=types[type];
  const parent=kind==="Timer"?"parent.":"parent.parent.";
  const name=member(types,record,parent+"name");
  if(name?.kind!=="array" || name.byteSize>256)return;
  const layout=recordLayout(types,record,{
    type:[parent+"type",1],next:[parent+"list.next"],...fields,
    ...(kind!=="Timer" && {waiting:["parent.suspend_thread.next"]})
  });
  if(!layout)return;
  if(kind==="Semaphore" && member(types,record,"max_value")?.byteSize===2)
    layout.max=member(types,record,"max_value").offset;
  return {...layout,kind,name:name.offset,nameBytes:name.byteSize,width:fields.count?.[1]??4};
}

function timerCallback(elf,raw,label){
  const address=elf.header.architecture==="ARM_CORTEX_M"?(raw&~1)>>>0:raw;
  const callbackName=label(address);
  return {callbackAddress:address,callbackName:raw!==address && callbackName.startsWith("0x")?label(raw):callbackName};
}

function describeTimer(elf,bytes,layout,rtos,label){
  const {flags,period,due,callback}=layout;
  const active=!!(bytes[flags]&1);
  return {
    active,autoReload:!!(bytes[flags]&2),periodTicks:bytes.readUInt32LE(period),
    remainingTicks:active?Math.max(0,(bytes.readUInt32LE(due)-rtos.tickCount)|0):0,
    ...timerCallback(elf,bytes.readUInt32LE(callback),label)
  };
}

async function rtObjects({client,elf,rtos,add,waiters,valid,label,task}){
  const table=elf.symbols.find(s=>s.name==="_object_container" && s.type==="OBJECT");
  const {dwarfTypes:types,threadAbi:{container:header}}=elf;
  const type=member(types,types.rt_object_information,"type");
  if(!table || ![1,2,4].includes(type?.byteSize) || !table.size || table.size%header.size ||
      table.size>header.size*32 || !valid(table.value,table.size))return;
  const list=member(types,types.rt_thread,"tlist.next") ??
    member(types,types.rt_thread,"sched_thread_ctx.thread_list_node.next");
  const info=Buffer.from(await client.readMemory(table.value,table.size));
  for(let i=0;i<table.size;i+=header.size){
    const id=info.readUIntLE(i+type.offset,type.byteSize);
    const layout=objectLayout(types,id);
    if(!layout || info.readUInt32LE(i+header.objectSize)!==layout.size)continue;
    const end=table.value+i+header.list,seen=new Set();
    let link=info.readUInt32LE(i+header.list);
    while(link && link!==end && !seen.has(link) && seen.size<64){
      seen.add(link);
      const address=link-layout.next;
      if(!valid(address,layout.size))break;
      const buf=Buffer.from(await client.readMemory(address,layout.size));
      if(buf.length!==layout.size || (buf[layout.type]&0x7f)!==id)break;
      const name=buf.toString("utf8",layout.name,layout.name+layout.nameBytes).split("\0",1)[0] ||
        "0x"+address.toString(16);
      link=buf.readUInt32LE(layout.next);
      if(layout.kind==="Timer"){
        rtos.timers.push({id:String(address),address,name,...describeTimer(elf,buf,layout,rtos,label)});
        continue;
      }
      if(list?.byteSize!==4)continue;
      const waiting=await waiters(buf.readUInt32LE(layout.waiting),list.offset,list.offset);
      if(layout.senders!=null)waiting.push(...await waiters(buf.readUInt32LE(layout.senders),list.offset,list.offset));
      add(address,name,layout.kind,buf.readUIntLE(layout.count,layout.width),
        layout.max==null?0:buf.readUInt16LE(layout.max),[...new Set(waiting)],
        layout.owner==null?undefined:task(buf.readUInt32LE(layout.owner))?.tcbAddr);
    }
  }
}

// ThreadX uses a circular created list per object kind. These signatures
// and member names are public kernel ABI, not offsets into a sample image.
const threadXClasses=[
  ["queue","Queue",0x51554555,{count:"enqueued",max:"capacity"}],
  ["mutex","Mutex",0x4d555445,{count:"ownership_count",owner:"owner"}],
  ["semaphore","Semaphore",0x53454d41,{count:"count"}],
  ["event_flags","EventGroup",0x4456444e,{count:"current"}],
  ["timer","Timer",0x4154494d,{
    period:"internal.tx_timer_internal_re_initialize_ticks",callback:"internal.tx_timer_internal_timeout_function",
    left:"internal.tx_timer_internal_remaining_ticks",slot:"internal.tx_timer_internal_list_head"
  }]
];

// The counter in a timer is only updated on a turn of the timer wheel.
// Derive the remaining partial turn from the cursor and the active slot.
function wheelTicks({start,end,cursor},slot,left){
  if(!start || end<=start || cursor<start || cursor>=end || slot<start || slot>=end ||
      [start,end,cursor,slot,left].some(a=>!Number.isSafeInteger(a)) || [start,end,cursor,slot].some(a=>a%4))return;
  const entries=(end-start)/4;
  return Math.max(0,left-entries)+((slot-cursor)/4+entries)%entries+1;
}

async function threadXObjects({client,elf,rtos,add,waiters,valid,label,task}){
  const types=elf.dwarfTypes,t=types.TX_THREAD_STRUCT??types.TX_THREAD;
  const suspended=member(types,t,"tx_thread_suspended_next");
  async function root(name){
    const matches=elf.symbols.filter(s=>s.name===name && s.type==="OBJECT");
    const a=matches[0]?.value;
    if(!a || matches.some(s=>s.value!==a || s.size!==4) || !valid(a,4))return;
    return Buffer.from(await client.readMemory(a,4)).readUInt32LE(0);
  }
  let wheel;
  for(const [key,kind,signature,fields] of threadXClasses){
    const prefix="tx_"+key+(key==="event_flags"?"_group":"");
    const name=prefix.toUpperCase();
    const paths={id:"id",name:"name",next:"created_next",...fields};
    if(kind!=="Timer")paths.waiting="suspension_list";
    const layout=recordLayout(types,types[name+"_STRUCT"]??types[name],
      Object.fromEntries(Object.entries(paths).map(([k,path])=>[k,[prefix+"_"+path]])));
    if(!layout || kind!=="Timer" && suspended?.byteSize!==4)continue;
    let address=await root("_tx_"+key+"_created_ptr");
    const seen=new Set();
    while(address && !seen.has(address) && seen.size<64 && valid(address,layout.size)){
      seen.add(address);
      const buf=Buffer.from(await client.readMemory(address,layout.size));
      const word=key=>buf.readUInt32LE(layout[key]);
      if(buf.length!==layout.size || word("id")!==signature)break;
      const name=await client.taskName(word("name")) || kind;
      if(kind==="Timer"){
        const slot=word("slot"),period=word("period");
        if(slot && !wheel)wheel={start:await root("_tx_timer_list_start"),end:await root("_tx_timer_list_end"),
          cursor:await root("_tx_timer_current_ptr")};
        rtos.timers.push({id:String(address),address,name,active:!!slot,autoReload:!!period,periodTicks:period||undefined,
          remainingTicks:slot?wheelTicks(wheel,slot,word("left")):0,...timerCallback(elf,word("callback"),label)});
      }else{
        add(address,name,kind,word("count"),layout.max==null?0:word("max"),
          await waiters(word("waiting"),suspended.offset,0),
          layout.owner==null?undefined:task(word("owner"))?.tcbAddr);
      }
      address=word("next");
    }
  }
}
module.exports={rtObjects,threadXObjects,wheelTicks};

