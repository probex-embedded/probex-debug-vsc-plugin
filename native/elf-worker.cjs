// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {Worker,isMainThread,parentPort,workerData}=require("node:worker_threads");
const locale=require("../prototype/i18n.js");

// One immutable image and one private Insight index per debug session.
// One-shot directory previews never retain the engine or own a probe.
async function load(job,signal){
  if(signal?.aborted)throw signal.reason;
  const pack=job.board?.startsWith("pack:")?require("./providers/pack.cjs").describe(job.board):undefined;
  const worker=new Worker(__filename,{workerData:{...job,pack,language:locale.language},execArgv:[]});
  let serial=0,closed;
  const pending=new Map();
  function close(error=locale.text.error("ELF 解析已结束")){
    if(closed)return;
    closed=error;
    for(const p of pending.values())p.reject(error);
    pending.clear();
    worker.terminate();
  }
  const abort=()=>close(signal.reason);
  signal?.addEventListener("abort",abort,{once:true});
  function request(id,name,data){
    return new Promise((resolve,reject)=>{
      if(closed)return reject(closed);
      pending.set(id,{resolve,reject});
      worker.ref();
      if(id)worker.postMessage({id,name,data});
    });
  }
  worker.on("message",({id,value,error,diagnostic})=>{
    const p=pending.get(id);
    if(!p)return;
    pending.delete(id);
    if(!pending.size)worker.unref();
    if(error)p.reject(Object.assign(Error(error),{diagnostic}));
    else p.resolve(value);
  });
  worker.on("error",close);
  worker.on("exit",code=>close(locale.text.error("ELF 解析进程已退出 · {0}",code)));
  try{
    const result=await request(0);
    const {image,hidden}=result;
    if(hidden){
      const b=hidden.debugBytes;
      hidden.debugBytes=Buffer.from(b.buffer,b.byteOffset,b.byteLength);
      for(const segment of hidden.loadSegments)segment.data=Buffer.from(segment.data.buffer,segment.data.byteOffset,segment.data.byteLength);
      for(const [key,value] of Object.entries(hidden))Object.defineProperty(image,key,{value});
    }
    if(result.indexed)result.engine={call:(name,data)=>request(++serial,name,data),dispose:()=>close()};
    else close();
    return result;
  }catch(e){close(e);throw e}
  finally{signal?.removeEventListener("abort",abort)}
}
// Both Insight's line decoder and its WASM unwinder need the same section
// contents. Expand only non-loadable DWARF in a private ELF32 copy. All
// original program headers and payload offsets remain intact.
async function debugImage(original){
  require("../prototype/elf.js").validate(original);
  const sections=await require("./insight-live.cjs").decompressElfDebugSections(original);
  if(!Object.keys(sections).length)return original;
  const table=original.readUInt32LE(32),count=original.readUInt16LE(48);
  const strings=original.readUInt32LE(table+40*original.readUInt16LE(50)+16);
  const updates=[],parts=[original];
  let offset=original.length;
  for(let i=0;i<count;i++){
    const h=table+40*i,flags=original.readUInt32LE(h+8);
    if(flags&2)continue;
    const at=strings+original.readUInt32LE(h);
    const name=original.toString("ascii",at,original.indexOf(0,at));
    const gnu=name.startsWith(".zdebug_");
    if(!gnu && !(flags&0x800))continue;
    const key=gnu?".debug_"+name.slice(8):name;
    const data=sections[key];
    if(!(data instanceof Uint8Array))continue;
    const pad=(4-offset%4)%4;
    parts.push(Buffer.alloc(pad),data);
    updates.push({h,flags,gnu,at,offset:offset+pad,size:data.length});
    offset+=pad+data.length;
  }
  const expanded=Buffer.concat(parts);
  for(const {h,flags,gnu,at,offset,size} of updates){
    if(gnu){
      expanded[at+1]=46;
      expanded.writeUInt32LE(at+1-strings,h);
    }
    expanded.writeUInt32LE((flags&~0x800)>>>0,h+8);
    expanded.writeUInt32LE(offset,h+16);
    expanded.writeUInt32LE(size,h+20);
    expanded.writeUInt32LE(1,h+32);
  }
  return expanded;
}
async function start(){
  const {file,board,core,request,mode,language,bytes}=workerData;
  if(workerData.pack)require("./providers/pack.cjs").register(workerData.pack);
  locale.apply(language);
  const {hardwareImage,readImage}=require("./targets.cjs");
  const fs=require("node:fs/promises");
  if(!bytes && !(await fs.stat(file)).isFile())throw locale.text.error("请选择本地 ELF 文件");
  const original=bytes?Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength):await fs.readFile(file);
  const expanded=await debugImage(original);
  const image=board?hardwareImage(file,board,core,request,{original,expanded}):readImage(file,expanded,original);
  if(mode==="preview"){
    const {elfPath,fingerprint,bindingInfo,plan}=image;
    return {image:{elfPath,fingerprint,plan,bindingInfo:{stopAt:bindingInfo.stopAt,stops:bindingInfo.stops},
      preview:require("./setup.cjs").describe(image)}};
  }
  const result={image};
  if(!board)return result;
  const {monitor,addressSymbols,debugBytes}=image;
  result.hidden={monitor,addressSymbols,debugBytes,loadSegments:image.loadSegments};
  if(mode==="debug"){
    const {Insight}=require("./debug-info.cjs");
    try{
      const index=await Insight.load(debugBytes,image.instructions);
      result.meta=index.call("monitor",{});
      result.indexed=true;
      parentPort.on("message",({id,name,data})=>{
        try{parentPort.postMessage({id,value:index.call(name,data)})}
        catch(e){parentPort.postMessage({id,error:e.message})}
      });
    }catch(e){result.warning=e.message}
  }
  return result;
}
if(!isMainThread && workerData?.mode){
  start().then(value=>{
    const buffer=value.hidden?.debugBytes.buffer;
    parentPort.postMessage({id:0,value},buffer && buffer.byteLength===value.hidden.debugBytes.length?[buffer]:[]);
  }).catch(e=>parentPort.postMessage({id:0,error:e.message,diagnostic:e.diagnostic}));
}
module.exports={load};
