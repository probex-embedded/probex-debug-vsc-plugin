// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");
const {ramBus,typeOf}=require("./signals.cjs");
const {writeCpuRam}=require("./hardware.cjs");
const {peripheralReadIssue}=require("./memory-map.cjs");

const unsupported=()=>text.error("该位置不支持写入");
const invalid=()=>text.error("数值或数据长度无效");
function encode(input,symbol){
  const {size}=symbol,type=typeOf(symbol),s=String(input).trim();
  if(!s || ![1,2,4,8].includes(size))throw invalid();
  const bytes=Buffer.alloc(size);
  if(type==="f32" || type==="f64"){
    if(type!==("f"+size*8))throw invalid();
    const n=Number(s);
    if(!Number.isFinite(size===4?Math.fround(n):n))throw invalid();
    if(size===4)bytes.writeFloatLE(n);else bytes.writeDoubleLE(n);
  }else{
    if(!/^(?:[+-]?\d+|0x[\da-f]+|0b[01]+)$/i.test(s))throw invalid();
    const n=BigInt(s),bits=size*8;
    const signed=/^[is]/.test(type) && !/^0[xb]/i.test(s);
    if((signed?BigInt.asIntN:BigInt.asUintN)(bits,n)!==n)throw invalid();
    for(let i=0;i<size;i++)bytes[i]=Number(n>>BigInt(i*8)&255n);
  }
  return bytes;
}

async function write(adapter,address,data,io=false){
  const {target,board}=adapter;
  if(!io && target.plan.machine!==40)return writeCpuRam(board.client,target.plan,address,data);
  if(!io){
    const bus=ramBus(target.plan,address,data.length);
    if(bus==null)throw unsupported();
    address=bus;
  }
  if(target.plan.machine===40)return board.writeBytes(address,data);
  const width=[4,2,1].find(w=>address%w===0 && data.length%w===0);
  const result=await board.client.call("memory_write",{path:"exact",width,address:hex(address),data_base64:data.toString("base64")});
  if(result.written_bytes!==data.length || Number(result.address)!==address)
    throw text.error("目标内存写入不完整 {0}",hex(address));
}

async function peripheral(adapter,name,input){
  const entries=adapter.live.peripherals.entries.filter(e=>e.name===name || name.startsWith(e.name+"."));
  if(entries.length!==1)throw unsupported();
  const {r,name:base}=entries[0],size=(r.sizeBits??32)/8;
  if(peripheralReadIssue(r.address,size) || !["RW","WO"].includes(r.access))throw unsupported();
  let data;
  if(base===name)data=encode(input,{size});
  else{
    const field=r.fields?.find(f=>f.name===name.slice(base.length+1));
    if(!field || field.access!=="RW" || r.access!=="RW" ||
       [r,...r.fields].some(f=>f.readAction || f.modifiedWriteValues || f.access==="WO"))throw unsupported();
    const {lsb,bitWidth}=field,n=encode(input,{size:4}).readUInt32LE();
    if(!(lsb>=0 && bitWidth>0 && lsb+bitWidth<=size*8 && n<2**bitWidth))throw invalid();
    const prior=await adapter.board.readPeripheral(r.address,size);
    const mask=(2**bitWidth-1)<<lsb;
    data=encode(((prior&~mask)|(n<<lsb))>>>0,{size});
  }
  await write(adapter,r.address,data,true);
  return hex(data.readUIntLE(0,size));
}

function destination(adapter,cmd,a){
  const info=adapter.debugInfo,scope=cmd==="setVariable"?a.variablesReference:null;
  if(scope===1 || scope===2)return {name:a.name,scope,frame:info.frame()};
  if(cmd!=="setVariable"){
    const scene=adapter.session.scene;
    const frame=info.frame(a.frameId??scene.selectedFrameId??info.frames[scene.selectedFrame??0]?.id);
    return {frame,name:a.expression.trim()};
  }
  const node=info.nodes.get(scope);
  if(!node)throw text.error("变量已过期，请重新选择栈帧");
  if(node.lazyGlobal===a.name)return {name:a.name,scope:1,frame:info.frame()};
  const {v,frame}=node;
  if(!frame)throw unsupported();
  if(!v){
    if(!frame.items.some(item=>item.name===a.name))throw unsupported();
    return {frame,name:a.name};
  }
  if(v.global && frame.items.some(item=>item.name===v.name.split(".")[0]))throw unsupported();
  if(v.array && /^\[\d+\]$/.test(a.name))return {frame,name:v.name+a.name};
  if(v.localFields?.some(f=>f.name===a.name))return {frame,name:v.name+(v.indirect?"->":".")+a.name};
  throw unsupported();
}

async function inputValue(adapter,frame,input){
  const raw=String(input).trim();
  if(!raw)throw invalid();
  if(Number.isFinite(Number(raw)))return raw;
  return (await adapter.evaluate(raw,frame.id)).result;
}

async function assign(adapter,cmd,a){
  const {frame,name,scope}=destination(adapter,cmd,a);
  const {arch,debugInfo:info,session:s}=adapter;
  if(frame.task!=null)throw text.error("保存的任务现场只读，请选择当前执行线程");
  const value=await inputValue(adapter,frame,a.value);
  const root=/^[a-z_]\w*/i.exec(name)?.[0];
  const local=scope?undefined:frame.items.find(v=>v.name===root);
  const symbol=scope===2 || local?undefined:adapter.globalSymbol(name);
  const key=arch.register(name.replace(/^\$/,""));
  if(scope===2 || !scope && !local && !symbol && Object.hasOwn(s.scene.registers,key)){
    if(frame.level)throw unsupported();
    if(!Object.hasOwn(s.scene.registers,key))throw unsupported();
    const single=arch.isSingle?.(key) && !/^0[xb]/i.test(value);
    const data=encode(value,{size:4,type:single?"f32":value.startsWith("-")?"i32":"u32"});
    await adapter.board.writeRegister(key,data.readUInt32LE());
    return ()=>({value:hex(s.scene.registers[key]),type:"uint32_t"});
  }
  if(cmd==="console" && /^\*0x[0-9a-f]+$/i.test(name)){
    const data=encode(value,{size:4});
    await write(adapter,Number(name.slice(1)),data);
    return ()=>({value:hex(data.readUInt32LE())});
  }
  if(cmd==="console" && name.startsWith("@")){
    const written=await peripheral(adapter,name.slice(1),value);
    return ()=>({value:written});
  }
  if(symbol){
    await write(adapter,symbol.address,encode(value,symbol));
    return async()=>{const {value,type}=await adapter.readGlobal(name,a.format);return {value,type}};
  }
  if(scope===1 || frame.locationOnly || local?.reason)throw unsupported();
  if(local && local.name===name){
    if(local.readOnly || local.array || local.localFields)throw unsupported();
    const size=local.byteSize;
    const type=local.scalarKind==="float"?"f"+size*8:local.scalarKind==="int"?"i"+size*8:"u"+size*8;
    const data=encode(value,{size,type});
    if(local.registerIndex!=null){
      const reg=arch.registers[local.registerIndex];
      if(frame.level || size>4 || !reg || local.registerIndex>=arch.registers.indexOf("pc"))throw unsupported();
      const raw=type.startsWith("i")?data.readIntLE(0,size)>>>0:data.readUIntLE(0,size);
      await adapter.board.writeRegister(reg,raw);
    }else if(Number.isInteger(local.address))await write(adapter,local.address,data);
    else throw unsupported();
  }else{
    const result=await info.expression(frame,name);
    if(!Number.isInteger(result.address) || !result.storageSize)throw unsupported();
    const data=encode(value,{size:result.storageSize,type:result.watchType});
    await write(adapter,result.address,data);
  }
  // Recapture replaces DAP handles. Never re-evaluate a caller's local in frame zero.
  return async()=>{
    const current=info.frames[frame.level??0];
    if(!current || current.address!==frame.address)throw text.error("调用栈已更新，请重新选择栈帧");
    const {result,type}=await info.evaluate(current,name,a.format);
    return {value:result,type};
  };
}

async function edit(adapter,cmd,a){
  const {board,session:s}=adapter;
  let response,readBack;
  if(cmd==="writeMemory"){
    const data=Buffer.from(a.data,"base64"),offset=a.offset??0;
    if(!data.length || data.toString("base64")!==a.data || !Number.isSafeInteger(offset))throw invalid();
    await write(adapter,Number(a.memoryReference)+offset,data);
    response={bytesWritten:data.length,offset};
  }else readBack=await assign(adapter,cmd,a);
  // Invalidating stacks makes VS Code select frame zero. Keep the native
  // selection when Insight confirms the same call chain after this edit.
  const frames=adapter.debugInfo.frames;
  board.stopRegisters=undefined;
  const memory=adapter.live.data.memory;
  s.identity=adapter.id+"/"+s.stop+"/edit/"+(adapter.revision=(adapter.revision??0)+1);
  adapter.live.stop();
  adapter.savedThreads.clear();
  try{
    const snapshot=await board.capture({stop_id:s.scene.deviceStop});
    await adapter.land(snapshot,s.stopReason,{edit:true});
    if(memory?.bytes && !adapter.live.data.memory?.valid){
      try{await adapter.live.memory(memory.address,memory.bytes.length)}
      catch(error){adapter.event("output",{category:"stderr",output:error.message+"\n"})}
    }
    if(readBack)response=await readBack();
  }catch(error){
    s.scene.refreshError=error.message;
    throw text.error("写入已完成，但刷新调试现场失败 · {0}",error.message);
  }finally{
    adapter.onChange(adapter);
    if(adapter.supportsInvalidatedEvent){
      const refreshed=adapter.debugInfo.frames;
      const sameStack=!s.scene.refreshError && frames?.length && frames.length===refreshed?.length &&
        frames.every((frame,i)=>frame.id===refreshed[i].id);
      adapter.event("invalidated",{areas:[sameStack?"variables":"all"]});
    }
  }
  return cmd==="console"?{result:response.value,variablesReference:0}:response;
}
module.exports={edit,write};
