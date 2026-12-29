// SPDX-License-Identifier: BSD-3-Clause
"use strict";

// Kernel ports describe member names. The selected ELF supplies offsets,
// widths and structure sizes. Never share a layout between sessions.
function member(types,record,path){
  let offset=0,field;
  const parts=path.split(".");
  for(let i=0;i<parts.length;i++){
    if(!Array.isArray(record?.fields))return;
    const matches=record.fields.filter(f=>f.name===parts[i]);
    if(matches.length!==1)return;
    field=matches[0];
    if(!Number.isInteger(field.offset) || field.offset<0 || !Number.isInteger(field.byteSize) ||
        field.byteSize<1 || field.offset+field.byteSize>record.byteSize)return;
    offset+=field.offset;
    if(i+1<parts.length){
      record=types[field.typeName];
      if(!record || record.byteSize!==field.byteSize)return;
    }
  }
  return {...field,offset};
}

function recordLayout(types,record,fields){
  if(!Number.isInteger(record?.byteSize) || record.byteSize<4 || record.byteSize>4096)return;
  const layout={size:record.byteSize};
  for(const [key,[path,width=4]] of Object.entries(fields)){
    const field=member(types,record,path);
    if(field?.byteSize!==width || field.offset%Math.min(4,width)!==0)return;
    layout[key]=field.offset;
  }
  return layout;
}

// Some uniprocessor ports put the current thread in a CPU structure.
// Require that variable's exact type as well as its unique ELF object.
// Never select the first element of a per-CPU array for another core.
function currentMember(elf,symbols,{symbol,type,path}){
  const owner=symbols.get(symbol),record=elf?.dwarfTypes?.[type];
  if(owner?.type!=="OBJECT" || !record || owner.size!==record.byteSize)return;
  const variables=elf.dwarfVariables?.filter(v=>v.name===symbol && v.address===owner.address);
  if(!variables?.length || variables.some(v=>v.typeName!==type || v.byteSize!==owner.size || v.scalarKind!=="struct"))return;
  const field=member(elf.dwarfTypes,record,path);
  if(field?.kind!=="pointer" || field.byteSize!==4 || (owner.address+field.offset)%4)return;
  return {address:owner.address+field.offset,expression:symbol+"."+path};
}

function rtThread(types,t){
  const parent=member(types,t,"parent.name")?"parent.":"";
  const name=member(types,t,parent+"name");
  if(name?.kind!=="array" || name.byteSize>256)return;
  const sched=member(types,t,"sched_thread_ctx")?"sched_thread_ctx.":"";
  const priorities=sched?sched+"sched_thread_priv.":"";
  const record=recordLayout(types,t,{
    next:[parent+"list.next"],stack:["stack_addr"],length:["stack_size"],sp:["sp"],
    priority:[priorities+"current_priority",1],status:[sched+"stat",1]
  });
  const container=recordLayout(types,types.rt_object_information,{
    list:["object_list.next"],objectSize:["object_size"]
  });
  if(!record || !record.next || !container)return;
  const base=member(types,t,priorities+"init_priority");
  return {...record,container,name:name.offset,nameBytes:name.byteSize,unit:1,
    base:base?.byteSize===1?base.offset:record.priority,
    // RT_THREAD_READY in the embedded scheduler context uses a different
    // state code from the original flat rt_thread ABI (rtdef.h).
    mask:7,ready:sched?2:1};
}

function threadX(types,t){
  const layout=recordLayout(types,t,{
    id:["tx_thread_id"],next:["tx_thread_created_next"],name:["tx_thread_name"],
    stack:["tx_thread_stack_start"],length:["tx_thread_stack_size"],sp:["tx_thread_stack_ptr"],
    priority:["tx_thread_priority"],base:["tx_thread_user_priority"],status:["tx_thread_state"]
  });
  if(!layout || !layout.next || layout.id!==0)return;
  return {...layout,unit:1,mask:255,ready:0};
}

// Reject contradictory typedefs even when the total size happens to match.
function threadLayout(elf,profile){
  const types=elf?.dwarfTypes??{};
  const records=profile.types.map(name=>types[name]).filter(t=>t?.byteSize);
  if(!records.length)return;
  const layouts=records.map(t=>profile.describe(types,t));
  if(layouts.some(t=>!t || JSON.stringify(t)!==JSON.stringify(layouts[0])))return null;
  return layouts[0];
}
module.exports={member,currentMember,recordLayout,rtThread,threadX,threadLayout};

