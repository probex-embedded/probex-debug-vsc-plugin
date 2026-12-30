// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const fs=require("node:fs");
const {spawn}=require("node:child_process");
const path=require("node:path");
const {text:pxText}=require("../prototype/i18n.js");
const {TraceArchive,SwoItmStreamDecoder}=require("./insight-live.cjs");
const {binaryName}=require("./rtt.cjs");
const {savedScene}=require("./archive.cjs");
const {binary,discover}=require("./hardware.cjs");
const {setTimeout:delay}=require("node:timers/promises");

// Store independent periodic_dump windows, including their probe timestamps.
// A partial last write does not invalidate the preceding frames.
const magic=Buffer.from("PXSCOPE1");
async function append(file,frame){
  const body=Buffer.from(JSON.stringify(frame));
  const header=Buffer.alloc(16);
  header.writeUInt32LE(body.length);
  header.writeUInt32LE(frame.id??0,4);
  header.writeDoubleLE(frame.time??0,8);
  await file.writeFile(Buffer.concat([header,body]));
}
// Only page boundaries survive the scan. Re-read the selected page's
// headers on demand, never retaining one object per window for a long run.
async function* entries(file,size,offset=8){
  const header=Buffer.alloc(16);
  while(offset+16<=size){
    if((await file.read(header,0,16,offset)).bytesRead!==16)break;
    const length=header.readUInt32LE();
    offset+=16;
    if(offset+length>size)break;
    yield {offset,length,id:header.readUInt32LE(4),time:header.readDoubleLE(8)};
    offset+=length;
  }
}
async function read(file,{offset,length}){
  const body=Buffer.alloc(length);
  let at=0;
  while(at<length){
    const {bytesRead}=await file.read(body,at,length-at,offset+at);
    if(!bytesRead)throw Error(pxText("采样窗口不完整"));
    at+=bytesRead;
  }
  return JSON.parse(body.toString());
}
async function scopeHistory(win,views,uri){
  const file=await fs.promises.open(uri.fsPath,"r");
  try{
    const {size}=await file.stat();
    const signature=Buffer.alloc(magic.length);
    if((await file.read(signature,0,signature.length,0)).bytesRead!==signature.length ||
       !signature.equals(magic))throw Error("PXSCOPE1");
    const pages=[];
    let header,count=0;
    for await(const entry of entries(file,size)){
      if(!header){header=await read(file,entry);continue}
      if(count++%64===0)pages.push({start:entry.offset-16,first:entry.id,
        description:new Date(entry.time).toLocaleString()});
      const current=pages.at(-1);
      current.end=entry.offset+entry.length;
      current.last=entry.id;
    }
    if(!pages.length)throw Error(pxText("采样窗口不完整"));
    for(const p of pages)p.label="#"+p.first+" – #"+p.last;
    const page=pages.length===1?pages[0]:await win.showQuickPick(pages,{title:"ProbeX · "+path.basename(uri.fsPath)});
    if(!page)return;
    const windows=[];
    let data;
    for await(const entry of entries(file,page.end,page.start)){
      const capture=await read(file,entry);
      const scene=savedScene({...header,mode:"hardware",access:"snapshot_only",status:"attached",instruments:{capture}});
      if(!scene?.windows.length)throw Error(pxText("采样窗口不完整"));
      data??=scene;
      windows.push(scene.windows[0]);
    }
    views.showHistory({...data,windows,recording:true},uri);
  }finally{await file.close()}
}

function captureSwo(probe,baud,file,token){
  const exe=path.join(path.dirname(binary()),process.platform==="win32"?"probex-swo.exe":"probex-swo");
  if(process.platform!=="win32" && !(fs.statSync(exe).mode&0o100))fs.chmodSync(exe,0o755);
  return new Promise((resolve,reject)=>{
    const p=spawn(exe,[probe,String(baud),file],{windowsHide:true});
    let error="";
    p.stderr.on("data",b=>error+=b);
    p.stdin.on("error",()=>{});
    const sub=token.onCancellationRequested(()=>p.stdin.end());
    if(token.isCancellationRequested)p.stdin.end();
    p.once("error",reject);
    p.once("close",code=>{
      sub.dispose();
      if(code===0)resolve();
      else reject(Error(error||"SWO "+code));
    });
  });
}

async function replay(file,output,token,timeline){
  const sys=/\.svdat$/i.test(file),decoder=sys?(timeline?.trace??new TraceArchive()):new SwoItmStreamDecoder();
  output.clear();
  if(!timeline)output.show(true);
  let last=0,from=0;
  for await(const block of fs.createReadStream(file,{highWaterMark:8192})){
    if(token.isCancellationRequested || timeline?.closed)return;
    if(sys){
      if(timeline){timeline.feed(block,0);continue}
      else decoder.feed(block,0);
      const {events}=await decoder.range(from,decoder.duration);
      const lines=events.filter(e=>e.id>last).map(e=>[e.timestampUs.toFixed(2)+" µs",e.contextName,e.apiName,e.detail].join("\t"));
      last=decoder.total;
      from=decoder.duration;
      if(lines.length)output.appendLine(lines.join("\n"));
    }else{
      const packets=decoder.push(block);
      if(packets.length)output.append(packets.map(p=>"["+p.port+"] "+p.text).join(""));
    }
  }
  if(sys){
    decoder.finish();
    output.appendLine("SystemView · "+decoder.total+" · "+pxText("丢失事件")+" "+decoder.lost);
    if(decoder.error)output.appendLine(decoder.error);
  }
}

// Follow Insight RttChannel.readSystemView. The paired binary channel
// accepts STOP/START, a single up channel can only observe an existing stream.
async function recordSystemView(a,live,file,token,progress,timeline){
  const address=live.target.rttAddress;
  const generation=live.data?.generation;
  let stopped=false;
  const current=()=>!stopped && !token.isCancellationRequested && live.current() && live.data?.generation===generation;
  const active=()=>current() && ["attached","running"].includes(a.session.phase);
  const route=await a.enqueue(async()=>{
    if(!active() || live.mappedRtt || address==null)return;
    if(live.window?.producer){
      const error=await live.drainScope();
      if(error)throw error;
    }
    const list=await live.rttChannels();
    const up=list?.up?.filter(c=>binaryName(c.name) && Number.isInteger(c.index) && c.capacity>1)??[];
    const pair=up.find(c=>list.down?.some(d=>d.index===c.index && binaryName(d.name) && d.capacity>1));
    if(up.length)return {channel:pair??up[0],paired:!!pair};
  });
  if(!route)throw Error(pxText("当前目标没有可用的 SystemView 通道"));
  const {channel:{index,capacity},paired}=route;
  const request=args=>live.board.client.call("rtt",{...live.rttPort(),channel:index,...args});
  async function command(code){
    const r=await request({action:"write",data_base64:Buffer.from([code]).toString("base64")});
    if((r.accepted_bytes??r.confirmed_bytes)!==1 || r.channel!=null && r.channel!==index)
      throw pxText.error("RTT 下行返回通道或长度不匹配");
  }
  const queued=[];
  const take=()=>Buffer.concat(queued.splice(0));
  const receive=(stream=false)=>a.enqueue(async()=>{
    if(!active())return;
    if(stream && queued.length)return take();
    if(stream && live.traceRoute && live.streamingScope)return Buffer.alloc(0);
    const connection=live.target.connection;
    const push=stream && connection?.transport==="swd" && !connection.apv2;
    const res=await request({action:"read",control_addr:address,limit:Math.min(capacity,32768),format:"base64",
      ...(push && {live:true})});
    const data=Buffer.from(res.data_base64??"","base64");
    if(data.length!==res.bytes || res.channel!=null && res.channel!==index)throw pxText.error("RTT 上行返回通道或长度不匹配");
    return data;
  });
  // Keep the decoder and unread RTT bytes across a breakpoint. Never
  // occupy the adapter queue while stopped or restart a paired stream.
  async function waitForRun(){
    while(current() && a.session.phase==="paused")await delay(50);
    return active();
  }
  let bytes=0;
  live.traceActive=true;
  try{
    if(paired){
      await a.enqueue(()=>active() && command(2));
      await delay(80);
      let drained=0;
      while(await waitForRun()){
        const previous=await receive();
        if(!previous && a.session.phase==="paused")continue;
        if(!previous?.length)break;
        timeline?.feed(previous,-1);
        drained+=previous.length;
        if(drained>capacity)throw Error(pxText("SystemView 未停止"));
      }
      while(await waitForRun()){
        const started=await a.enqueue(async()=>{
          if(!active())return false;
          await command(1);
          live.stopTrace=async()=>{
            stopped=true;
            delete live.stopTrace;
            if(!live.board.client.closed)await command(2);
          };
          return true;
        });
        if(started)break;
      }
    }
    live.traceRoute={control_addr:address,channel:index,push:chunk=>queued.push(chunk)};
    while(await waitForRun()){
      const chunk=await receive(true);
      if(!chunk)continue;
      if(chunk.length){
        timeline?.feed(chunk,index);
        if(file)await file.writeFile(chunk);
        bytes+=chunk.length;
        progress?.report({message:bytes+" B"});
      }else await delay(4);
    }
  }finally{
    try{
      await a.enqueue(async()=>{
        if(live.window?.traceSink)await live.drainScope();
        delete live.traceRoute;
        if(live.stopTrace)await live.stopTrace();
      });
    }finally{
      delete live.traceRoute;
      live.traceActive=false;
      const tail=take();
      if(tail.length){
        timeline?.feed(tail,index);
        if(file)await file.writeFile(tail);
      }
    }
  }
}

async function recordScope(a,live,file,token,progress){
  const t=live.target;
  if(!live.data.stream || !live.window)throw Error(pxText("请先在示波器中启动连续采样"));
  await file.writeFile(magic);
  await append(file,{board:t.board,core_id:t.coreId,core:t.core,elf:t.image.name,elf_machine:t.image.machine,
    isa:t.isa,ap:t.connection?.ap,hart:t.connection?.hart,core_access:t.access});
  let count=0,sub;
  await new Promise((resolve,reject)=>{
    live.recorder={
      async frame(frame){
        try{
          await append(file,frame);
          progress.report({message:"#"+frame.id+" · "+(++count)});
        }catch(error){reject(error)}
      },
      stop:resolve
    };
    sub=token.onCancellationRequested(resolve);
    if(token.isCancellationRequested || !live.current() || !live.window || !live.data.stream)resolve();
  }).finally(async()=>{
    sub?.dispose();
    delete live.recorder;
    await a.queue;
  });
}

function register(vscode,context,command,current,views){
  const {window:win,ProgressLocation,Uri}=vscode;
  let output,busy=false,cancel;
  context.subscriptions.push({dispose:()=>cancel?.cancel()});
  const progress=(title,task)=>win.withProgress({title,location:ProgressLocation.Notification,cancellable:true},task);
  command("timeline",()=>views.revealTimeline());
  command("openTimeline",async()=>{
    const uri=(await win.showOpenDialog({canSelectMany:false,filters:{SystemView:["svdat"]}}))?.[0];
    if(uri)return vscode.commands.executeCommand("probex.openRecording",uri);
  });
  command("openRecording",async uri=>{
    uri=uri?.fsPath?uri:(await win.showOpenDialog({canSelectMany:false,filters:{ProbeX:["pxscope","swo","itm","svdat"]}}))?.[0];
    if(!uri)return;
    if(/\.pxscope$/i.test(uri.fsPath))return scopeHistory(win,views,uri);
    if(!output)context.subscriptions.push(output=win.createOutputChannel("ProbeX · Trace"));
    return progress(path.basename(uri.fsPath),async(_,token)=>{
      const timeline=/\.svdat$/i.test(uri.fsPath)?views.showTimeline(uri):undefined;
      try{await replay(uri.fsPath,output,token,timeline)}
      catch(e){timeline?.finish(e.message);throw e}
      timeline?.finish(token.isCancellationRequested?pxText("已取消"):undefined);
    });
  });
  command("record",async format=>{
    if(busy)return;
    const a=current(),live=a?.ready && a.live;
    const stream=format==="live";
    if(stream)format="svdat";
    if(format==="svdat" && !live)throw Error(pxText("处理器运行后可连续接收"));
    const options=[{label:"SWO / ITM",ext:"swo"}];
    if(live)options.unshift({label:pxText("示波器"),ext:"pxscope"},{label:"SystemView · RTT",ext:"svdat"});
    const choice=format==="svdat"?options.find(o=>o.ext===format):await win.showQuickPick(options,{title:pxText("开始记录")});
    if(!choice || busy)return;
    const {ext,label}=choice;
    if(ext==="pxscope" && !live.data.stream)throw Error(pxText("请先在示波器中启动连续采样"));
    if(ext==="svdat" && !["attached","running"].includes(a.session.phase))throw Error(pxText("处理器运行后可连续接收"));
    let probe,baud;
    if(ext==="swo"){
      const probes=(await discover()).filter(p=>!live || p.address!==live.target.probe.address);
      if(!probes.length)throw Error(pxText("没有空闲的 SWO 探针"));
      const selected=await win.showQuickPick(probes.map(p=>({label:p.name,description:p.address})),{title:pxText("选择空闲探针")});
      if(!selected)return;
      probe=selected.description;
      const rate=await win.showInputBox({title:"SWO · Baud",value:"2000000",validateInput:s=>/^[1-9]\d*$/.test(s) && +s<=0xffffffff?null:"Baud"});
      if(!rate)return;
      baud=Number(rate);
    }
    if(stream){
      busy=true;
      const source=cancel=new vscode.CancellationTokenSource();
      try{
        const timeline=views.showTimeline(undefined,live,()=>source.cancel());
        try{await recordSystemView(a,live,null,source.token,null,timeline)}
        catch(e){timeline.finish(e.message);throw e}
        timeline.finish();
      }finally{source.dispose();cancel=undefined;busy=false}
      return;
    }
    const uri=await win.showSaveDialog({title:label,filters:{ProbeX:[ext]},defaultUri:Uri.file(path.join(require("node:os").homedir(),"probex-"+Date.now()+"."+ext))});
    if(!uri || busy)return;
    if(uri.scheme!=="file" || !uri.fsPath.toLowerCase().endsWith("."+ext))throw Error(pxText("请新建本地记录文件 · {0}","."+ext));
    busy=true;
    try{
      await progress(label+" · "+pxText("取消可停止并保存"),async(p,parent)=>{
        cancel=new vscode.CancellationTokenSource();
        const token=cancel.token;
        const listener=parent.onCancellationRequested(()=>cancel?.cancel());
        try{
          if(parent.isCancellationRequested)return;
          if(ext==="swo")return captureSwo(probe,baud,uri.fsPath,token);
          if(!live.current() || current()!==a)throw Error(pxText("调试会话已改变"));
          const file=await fs.promises.open(uri.fsPath,"wx");
          try{
            if(ext==="pxscope")await recordScope(a,live,file,token,p);
            else{
              const recording=cancel;
              const timeline=views.showTimeline(uri,live,()=>recording.cancel());
              try{await recordSystemView(a,live,file,token,p,timeline)}
              catch(e){timeline.finish(e.message);throw e}
              timeline.finish();
            }
          }finally{
            const {size}=await file.stat();
            await file.close();
            if(size===0)await fs.promises.unlink(uri.fsPath);
          }
        }finally{listener.dispose();cancel.dispose();cancel=undefined}
      });
      win.setStatusBarMessage("ProbeX · "+uri.fsPath,6000);
    }finally{busy=false}
  });
}
module.exports={register,scopeHistory,replay,recordScope,recordSystemView};
