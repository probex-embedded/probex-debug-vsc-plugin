const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises"),path=require("node:path"),os=require("node:os");
const {scopeHistory,recordScope,recordSystemView,replay}=require("../native/recordings.cjs");
const token={onCancellationRequested(){return {dispose(){}}}};
const progress={report(){}};
async function temp(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"px-record-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}

test("Scope archive preserves separate time bases, ignoring an interrupted tail",async t=>{
  const file=path.join(await temp(t),"wave.pxscope");
  const handle=await fs.open(file,"wx");
  const live={window:{},current:()=>true,data:{stream:true},target:{image:{machine:40,name:"a.elf"}}};
  const recording=recordScope({queue:Promise.resolve()},live,handle,token,progress);
  while(!live.recorder)await new Promise(r=>setImmediate(r));
  for(let id of [1,2])await live.recorder.frame({id,channels:["x"],types:["u32"],addresses:[8192],
    rows:[[0,id],[5,id+1]],count:2,rate:200000,time:id*100});
  live.recorder.stop();
  await recording;
  await handle.writeFile(Buffer.from([1,2]));
  await handle.close();
  let scene;
  await scopeHistory({}, {showHistory:data=>scene=data},{fsPath:file});
  assert.deepEqual(scene.windows.map(w=>w.rows[0]),[[0,1],[0,2]]);
});

test("ITM and SystemView use separate decoders and preserve the binary RTT index",async t=>{
  const dir=await temp(t),itm=path.join(dir,"in.swo"),sys=path.join(dir,"in.svdat");
  const lines=[];
  const out={show(){},clear(){},append:s=>lines.push(s),appendLine:s=>lines.push(s)};
  await fs.writeFile(itm,Buffer.from([9,65]));
  await replay(itm,out,token);
  assert.match(lines.join(""),/\[1\] A/);
  const raw=Buffer.from([...Array(10).fill(0),24,4,100,100,0,0,0,4,7,1]);
  const state={...token},commands=[];
  const live={current:()=>true,target:{rttAddress:4096},rttPort:()=>({hart:1}),
    rttChannels:async()=>({up:[{name:"SysView",index:2,capacity:1024}],down:[{name:"SysView",index:2,capacity:16}]}),
    board:{client:{call:async(_,args)=>{
      assert.equal(args.channel,2);assert.equal(args.hart,1);
      if(args.action==="write"){
        commands.push(Buffer.from(args.data_base64,"base64")[0]);
        return {confirmed_bytes:1,channel:2};
      }
      if(commands.length===1)return {bytes:0};
      state.isCancellationRequested=true;
      return {bytes:raw.length,data_base64:raw.toString("base64")};
    }}}};
  const handle=await fs.open(sys,"wx");
  try{await recordSystemView({enqueue:f=>f(),session:{phase:"running"}},live,handle,state,progress)}
  finally{await handle.close()}
  assert.deepEqual(commands,[2,1,2]);
  await replay(sys,out,token);
  assert.match(lines.join(""),/Task start/);
});

test("ACP stdio initializes, creates a session and streams text for the selected prompt",async()=>{
  const script=`
    const send=obj=>console.log(JSON.stringify({jsonrpc:"2.0",...obj}));
    require("node:readline").createInterface({input:process.stdin}).on("line",s=>{
      const {id,method,params}=JSON.parse(s);
      if(method==="initialize")send({id,result:{protocolVersion:1}});
      else if(method==="session/new")send({id,result:{sessionId:"s"}});
      else if(method==="session/prompt" && params.sessionId==="s"){
        send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:params.prompt[0].text}}}});
        send({id,result:{stopReason:"end_turn"}});
      }
    });`;
  const acp=require("../native/acp.cjs").provider([process.execPath,"-e",script],process.cwd());
  let text="";
  for await(const block of acp.stream({token,messages:[{role:"user",text:"PC"}]}))text+=block;
  assert.equal(text.trim(),"user\nPC");
});

test("Flash auto points are removed by the same owner and transient points stay in hardware",async()=>{
  const {TargetBoard}=require("../native/hardware.cjs");
  const calls=[];
  const target={request:"launch",flashBreakpoints:true,plan:{machine:243,ranges:[{type:"flash",start:0,end:20}]},
    flashRecovery:{arm:async pcs=>{await Promise.resolve();calls.push(["persist",...pcs])}},
    byAddress:new Map([[4,{}],[8,{}]])};
  const b=new TargetBoard(target,{call:async(_,args)=>{
    calls.push([args.action,args.kind]);
    return {address:args.address,kind:"software",set:true,cleared:true};
  }});
  await b.point(4,true,true);
  assert.ok(b.flashPoints.has(4));
  await b.point(4,false);
  await b.point(8,true);
  assert.deepEqual(calls,[["persist",4],["set_bp","auto"],["clear_bp","auto"],["set_bp","hardware"]]);
  assert.equal(b.flashPoints.size,0);
});

test("TrustZone EXC_RETURN selects the banked PSP and restores the AP view",async()=>{
  const {CortexBoard}=require("../native/cortex-swd.cjs");
  const {exceptionContext}=require("../native/arm-stop.cjs");
  const board=Object.create(CortexBoard.prototype);
  board.protocol={apView:"secure"};
  board.exact=async addresses=>addresses.length===1?[3]:[0,0,0,0,0];
  board.coreBatch=async([{name}])=>{assert.equal(name,"psp_ns");return {psp_ns:0x20000000}};
  let csw=0;
  board.dap=async ops=>{
    if(ops[0][0]===0xfc)return [0x10001,csw];
    csw=ops[0][1];
    return [0,csw];
  };
  board.cpuBytes=async()=>{
    assert.equal(csw,1<<30);
    const data=Buffer.alloc(32);data.writeUInt32LE(0x01000000,28);data.writeUInt32LE(0x1234,24);return data;
  };
  const t={plan:{isa:"Armv8-M Mainline",ramRanges:[{start:0x20000000,end:0x20000100}]},byAddress:new Map()};
  const result=await exceptionContext(t,board,{xpsr:3,lr:0xffffffbd});
  assert.equal(csw,0);
  assert.equal(result.stacked?.domain,"non-secure",result.unavailable);
  assert.equal(Number(result.stacked.pc),0x1234);
});

test("Cortex runtime retains ownership across FPB and Flash moves",async()=>{
  const {CortexBoard}=require("../native/cortex-swd.cjs");
  const board=Object.create(CortexBoard.prototype);
  const target={request:"launch",flashBreakpoints:true,plan:{machine:40,flashBanks:[{start:0,end:32,loader:"test.FLM"}],ranges:[{type:"flash",start:0,end:32}]},
    byAddress:new Map([[4,{}],[8,{}],[12,{}]])};
  const calls=[];
  const client={async call(_,a){
    calls.push([a.action,a.kind]);
    if(a.kind==="auto" && Number(a.address)===12)throw Object.assign(Error("no loader"),{code:"flash_binding"});
    return {address:a.address,point_id:1,set:true,cleared:true,kind:Number(a.address)===4?"hardware":"software"};
  }};
  Object.assign(board,{target,ap:0,points:new Set(),autoPoints:new Set(),owned:new Map(),client,link:{client},connection:{ap:0}});
  await board.point(4,true,true);
  await board.point(8,true,true);
  await board.point(4,false);
  board.control=async()=>({observation:{pc:10}});
  await board.step(8);
  await board.point(8,false);
  await board.point(12,true,true);
  assert.equal(board.autoPoints.size,0);
  assert.deepEqual(calls,[["set_bp","auto"],["set_bp","auto"],["clear_bp","auto"],["clear_bp","auto"],
    ["set_bp","auto"],["set_bp","hardware"]]);
});

test("RV Auto waits for a necessary same-sector edit before promotion",async()=>{
  const {Board}=require("../native/hardware.cjs");
  const bank={type:"flash",start:0,end:1024,sectorSize:256};
  const target={request:"launch",flashBreakpoints:true,plan:{machine:243,isa:"RV32IMAC",ranges:[bank],memoryMap:[bank]},
    byAddress:new Map([4,8,12,260].map(pc=>[pc,{bytesHex:"9c 43",size:2}]))};
  const edits=[];
  const b=new Board(target,{async call(_,a){
    if(a.action==="edit_flash_bp"){
      edits.push(a.remove_addrs);
      return {removed:a.remove_addrs.length,added:0};
    }
    return {address:a.address,set:true,cleared:true};
  }});
  b.points=new Set([4,8,12,260]);
  b.rvAuto=new Set(b.points);
  b.flashPoints=new Set([8,12,260]);
  await b.point(4,false,true);
  await b.installPoints([],[],true);
  assert.deepEqual(edits,[]);
  await b.installPoints([],[260],true);
  assert.deepEqual([...b.flashPoints],[8,12]);
  await b.installPoints([],[12],true);
  assert.deepEqual(edits,[[260],[12,8]]);
  assert.deepEqual([...b.points],[8]);
  assert.equal(b.flashPoints.size,0);
});

test("RV placement uses original mixed-width ELF instructions and rolls back a failed exchange",async()=>{
  const {placement,exchange}=require("../native/rv-placement.cjs");
  const bank={type:"flash",start:0x1000,end:0x4000,sectorSize:512};
  const board={target:{plan:{machine:243,isa:"RV32IMAC",memoryMap:[bank]},byAddress:new Map([
    [0x1402,{bytesHex:"9c 43",size:2}],[0x1440,{bytesHex:"83 a2 07 00",size:4}]])},
    rvAuto:new Set([0x1402,0x1440]),points:new Set([0x1402,0x1440,0x1500]),flashPoints:new Set([0x1402])};
  const {sites}=placement(board,0x1402);
  assert.deepEqual(sites.map(p=>[p.pc,p.base,p.code.length,p.flash]),[[0x1402,0x1400,2,true],[0x1440,0x1400,4,false]]);
  const edits=[];
  board.client={async call(_,args){
    if(args.action==="edit_flash_bp"){
      edits.push([args.add_addrs,args.remove_addrs]);
      return {added:1,removed:1};
    }
    if(Number(args.address)===0x1402)throw Error("install failed");
    return {set:true,cleared:true,address:args.address};
  }};
  await assert.rejects(exchange(board,0x1402,0x1440),/install failed/);
  assert.deepEqual(edits,[[[0x1440],[0x1402]],[[0x1402],[0x1440]]]);
  assert.deepEqual([...board.flashPoints],[0x1402]);
});

test("RV Flash edits batch confirmed overflows and publish only committed locations",async()=>{
  const {Board}=require("../native/hardware.cjs");
  const bank={type:"flash",start:0x1000,end:0x2000,sectorSize:512};
  const pcs=[0x1400,0x1404,0x1408];
  const target={request:"launch",flashBreakpoints:true,
    plan:{machine:243,isa:"RV32IMAC",ranges:[bank],memoryMap:[bank]},
    byAddress:new Map(pcs.map(pc=>[pc,{bytesHex:pc===0x1404?"f3 22 00 30":"83 a2 07 00",size:4}]))};
  const edits=[];
  let reject=false;
  const b=new Board(target,{async call(_,a){
    if(a.action==="rv_order")return {order:[pcs[1],pcs[0],pcs[2]].filter(pc=>a.sites.some(s=>s.pc===pc))};
    if(a.action==="set_bp"){
      if(!b.points.size)return {set:true,address:a.address,kind:"hardware"};
      assert.ok(a.defer_flash);
      return {deferred:Number(a.address)};
    }
    assert.equal(a.action,"edit_flash_bp");
    edits.push([a.add_addrs,a.remove_addrs]);
    if(reject)throw Error("edit failed");
    return {added:a.add_addrs.length,removed:a.remove_addrs.length};
  }});
  assert.equal((await b.installPoints([pcs])).size,0);
  assert.deepEqual([...b.flashPoints],[pcs[0],pcs[2]]);
  await b.removeFlashPoints();
  assert.deepEqual(edits,[[[pcs[0],pcs[2]],[]],[[],[pcs[0],pcs[2]]]]);
  reject=true;
  assert.equal((await b.installPoints([[pcs[0]]])).get(pcs[0]),"edit failed");
  assert.deepEqual([...b.points],[pcs[1]]);
  assert.equal(b.flashPoints.size,0);
});

test("Filtered RV Flash hit counts one crossing and keeps an adjacent stop",async()=>{
  const {Board}=require("../native/hardware.cjs");
  const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
  const bank={type:"flash",start:0x1000,end:0x2000,sectorSize:512};
  const b=new Board({plan:{machine:243,isa:"RV32IMAC",memoryMap:[bank]},
    byAddress:new Map([[0x1402,{bytesHex:"9c 43",size:2}]])},{});
  b.points.add(0x1402);b.flashPoints.add(0x1402);b.rvAuto.add(0x1402);
  const calls=[];
  b.client.call=async(_,a)=>{
    calls.push(a.action);
    if(a.action==="rv_hit")return {};
    assert.equal(a.if_stop_id,7);
    return {result:{observation:{pc:0x1404,stop_id:8,reason:"single_step"}}};
  };
  const adapter=Object.assign(Object.create(HardwareAdapter.prototype),{board:b,
    userPoint:pc=>pc===0x1404,decide:async()=>({halt:true}),finishRun:obs=>obs.pc});
  assert.equal(await adapter.resumeHit({pc:0x1402,stop_id:7}),0x1404);
  assert.deepEqual(calls,["step","rv_hit"]);
});

test("Paused DAP edits share a Flash commit across source, function and instruction points",async()=>{
  const {Board}=require("../native/hardware.cjs");
  const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
  const file="loop.c",source={path:"/src/loop.c"};
  const bank={type:"flash",start:0x4000,end:0x5000,sectorSize:1024};
  const pcs=[0x4100,0x4104,0x4108,0x410c];
  const target={request:"launch",flashBreakpoints:true,paths:{[file]:source.path},
    plan:{machine:243,isa:"RV32IMAC",ranges:[bank],memoryMap:[bank]},
    lines:new Map([[file,new Map([[1,pcs[0]],[2,pcs[1]]])]]),
    byAddress:new Map(pcs.map((pc,i)=>[pc,{file,line:i+1,bytesHex:i===2?"f3 22 00 30":"83 a2 07 00",size:4}]))};
  const calls=[],edits=[];
  const board=new Board(target,{async call(_,a){
    calls.push(a.action);
    if(a.action==="rv_order")return {order:a.sites.map(s=>s.pc).sort((x,y)=>(y===pcs[2])-(x===pcs[2]))};
    if(a.action==="set_bp")return board.points.size?{deferred:Number(a.address)}:{set:true,address:a.address,kind:"hardware"};
    if(a.action==="edit_flash_bp"){
      edits.push([a.add_addrs,a.remove_addrs]);
      return {added:a.add_addrs.length,removed:a.remove_addrs.length};
    }
    assert.equal(a.action,"resume");
    return {result:{resumed:true}};
  }});
  const session={phase:"paused",scene:{pc:0x4000},breaks:new Map(),functionBreaks:new Map(),instructionBreaks:new Map()};
  const a=Object.assign(Object.create(HardwareAdapter.prototype),{target,board,session,ready:true,
    native:new Map(),insight:new Set(),pointSpecs:new Map(),functions:[{name:"priority",address:pcs[2]}],
    event(){},onChange(){},schedule(){},recover(e){throw e}});
  const line=(...lines)=>a.setPoints(lines.map(line=>({line})),source);
  await line(1,2);
  await line();
  await a.flushPoints();
  assert.deepEqual(calls,[]);
  await line(1);
  await line(1,2);
  await a.setPoints([{name:"priority"}],undefined,"function");
  assert.deepEqual(calls,[]);
  await a.request("continue",{},()=>{});
  assert.deepEqual(edits,[[pcs.slice(0,2),[]]]);
  assert.equal(calls.at(-1),"resume");
  assert.equal(board.flashPoints.has(pcs[2]),false);
  session.phase="paused";
  calls.length=0;
  await a.setPoints([{line:1,condition:"x"},{line:2,logMessage:"ok"}],source);
  await a.flushPoints();
  assert.deepEqual(calls,[]);
  await line(2);
  await a.setPoints([{instructionReference:"0x410c"}]);
  assert.deepEqual(calls,[]);
  await a.flushPoints();
  assert.deepEqual(edits[1],[[pcs[3]],[pcs[0]]]);
  assert.equal(edits.length,2);
});

test("Halted priority transfer and removal use the same NOR edit, including failure rollback",async()=>{
  const {Board}=require("../native/hardware.cjs");
  const bank={type:"flash",start:0x4000,end:0x5000,sectorSize:1024};
  const [cold,old,hot]=[0x4100,0x4104,0x4108];
  const target={request:"launch",flashBreakpoints:true,plan:{machine:243,ranges:[bank]},
    byAddress:new Map([cold,old,hot].map(pc=>[pc,{}]))};
  let fail=true;
  const edits=[];
  const b=new Board(target,{async call(_,a){
    if(a.action==="edit_flash_bp"){
      edits.push([a.add_addrs,a.remove_addrs]);
      if(fail)throw Error("NOR edit failed");
      return {added:1,removed:1};
    }
    if(a.kind==="auto")return {exchange:cold};
    return {set:true,cleared:true,address:a.address};
  }});
  b.points=new Set([cold,old]);
  b.rvAuto=new Set(b.points);
  b.flashPoints.add(old);
  await assert.rejects(b.installPoints([[hot,cold]],[old],true),/NOR edit failed/);
  assert.deepEqual(b.points,new Set([cold,old]));
  assert.deepEqual([...b.flashPoints],[old]);
  fail=false;
  await b.installPoints([[hot,cold]],[old],true);
  assert.deepEqual(edits,[[[cold],[old]],[[cold],[old]]]);
  assert.deepEqual([...b.flashPoints],[cold]);
  assert.deepEqual(b.points,new Set([cold,hot]));
});

test("长记录末页仅回放完整窗口，保留每个窗口的独立时间轴",async t=>{
  const file=path.join(await temp(t),"long.pxscope");
  const handle=await fs.open(file,"wx");
  const live={window:{},current:()=>true,data:{stream:true},target:{image:{machine:243,name:"app.elf"}}};
  const recording=recordScope({queue:Promise.resolve()},live,handle,token,progress);
  while(!live.recorder)await new Promise(r=>setImmediate(r));
  try{
    for(let id=1;id<=130;id++)await live.recorder.frame({id,channels:["x"],types:["u32"],addresses:[8192],
      rows:[[0,id],[5,id+1]],count:2,rate:200000,time:id*100});
  }finally{
    live.recorder.stop();
    await recording;
    await handle.close();
  }
  await fs.truncate(file,(await fs.stat(file)).size-1);
  let result;
  await scopeHistory({showQuickPick(pages){
    assert.deepEqual(pages.map(p=>p.label),["#1 – #64","#65 – #128","#129 – #129"]);
    return pages.at(-1);
  }},{showHistory:s=>result=s},{fsPath:file});
  assert.deepEqual(result.windows.map(w=>w.rows[0]),[[0,129]]);
});

test("SystemView timeline counts nested IRQ time once and never pairs across overflow",async t=>{
  const {timeline}=require("../native/timeline.cjs");
  let receive,dispose;
  const live={data:{},current:()=>true};
  const {promise,resolve}=Promise.withResolvers(),measured=Promise.withResolvers();
  const panel={onDidDispose:f=>dispose=f,webview:{
    onDidReceiveMessage(f){receive=f;return {dispose(){}}},
    postMessage(m){if(m.type==="stats")measured.resolve(m);else resolve(m)}
  }};
  const view=timeline(panel,live);
  t.after(()=>dispose());
  const wire=Buffer.from([...Array(10).fill(0),10,1,24,8,192,132,61,192,132,61,0,0,0,
    9,128,1,1,1,65,0,6,128,1,0,4,128,1,6,2,7,50,2,8,5,3,10,3,5,
    6,128,1,0,1,3,10,4,128,1,20,5,10,11,1]);
  view.feed(wire.subarray(0,15),2);
  view.feed(wire.subarray(15),2);
  view.finish();
  receive({type:"ready"});
  const data=await promise;
  assert.equal(data.error,"");
  assert.deepEqual(data.lanes.map(l=>[l.name,l.us]),[["A",60],["IRQ 7",10],["IRQ 8",10]]);
  assert.deepEqual(data.events.filter(e=>e.apiName==="Task start").map(e=>e.readyUs),[6,undefined]);
  assert.equal(live.data.timeline.lost,3);
  assert.equal(live.data.timeline.channel,2);
  receive({type:"measure",id:1,from:0,to:data.duration});
  const stats=await measured.promise;
  assert.equal(stats.depth,2);
  assert.equal(stats.gaps,1);
  assert.equal(stats.tracks.find(l=>l.name==="IRQ 7").execution.max,10);
  assert.equal(stats.tracks.find(l=>l.name==="A").execution.max,10);
  assert.equal(live.data.timeline.interval.count,stats.count);
  receive({type:"measure",id:2,from:0,to:0});
  assert.equal(live.data.timeline.interval,undefined);
});

test("Live SystemView follows incoming RTT events before stop without a recording file",{timeout:3000},async t=>{
  const {timeline}=require("../native/timeline.cjs");
  const state={isCancellationRequested:false},frames=[];
  let receive,dispose;
  const chunks=[
    Buffer.from([...Array(10).fill(0),10,1,24,8,192,132,61,192,132,61,0,0,0,9,128,1,1,1,65,0,4,128,1,6,2,7,50]),
    Buffer.from([3,192,132,61,4,128,1,20])
  ];
  const live={data:{},current:()=>true,target:{rttAddress:4096},rttPort:()=>({}),
    rttChannels:async()=>({up:[{name:"SysView",index:2,capacity:1024}]}),
    board:{client:{call:async()=>{
      const block=chunks[frames.length];
      if(!block)return {bytes:0};
      chunks[frames.length]=null;
      return {bytes:block.length,data_base64:block.toString("base64")};
    }}}};
  const panel={onDidDispose:f=>dispose=f,webview:{
    onDidReceiveMessage(f){receive=f;return {dispose(){}}},
    postMessage(m){
      if(m.error || m.type==="error")state.isCancellationRequested=true;
      if(m.total)frames.push(m);
      if(frames.length===2)dispose();
    }
  }};
  const view=timeline(panel,live,{stream:true,stop(){state.isCancellationRequested=true}});
  t.after(()=>{if(!view.closed)dispose()});
  receive({type:"ready"});
  await recordSystemView({enqueue:f=>f(),session:{phase:"running"}},live,null,state,null,view);
  assert.equal(frames.length,2);
  assert.ok(frames.every(m=>m.stream && m.follow && !m.finished));
  assert.ok(frames[1].total>frames[0].total && frames[1].from>frames[0].from);
  assert.equal(frames[1].to-frames[1].from,1_000_000);
  assert.equal(live.data.timeline,undefined);
});

test("ACP negotiates reasoning, falls back once before first text and leaves other options alone",async()=>{
  const script=`
    let currentValue="default";
    const options=()=>[{type:"select",id:process.argv[1],currentValue,options:[{value:"low"},{value:"high"}]}];
    const send=obj=>console.log(JSON.stringify({jsonrpc:"2.0",...obj}));
    require("node:readline").createInterface({input:process.stdin}).on("line",s=>{
      const {id,method,params}=JSON.parse(s);
      if(method==="initialize")send({id,result:{protocolVersion:1}});
      if(method==="session/new")send({id,result:{sessionId:"s",configOptions:options()}});
      if(method==="session/set_config_option"){
        currentValue=params.value;
        send({id,result:{configOptions:options()}});
      }
      if(method==="session/prompt"){
        if(currentValue==="high" && params.prompt[0].text.includes("slow"))return;
        send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:currentValue}}}});
        send({id,result:{stopReason:"end_turn"}});
      }
    });`;
  for(const [key,text,expected] of [["reasoning_effort","fast","high"],["reasoning_effort","slow","low"],["unrelated","fast","default"]]){
    const acp=require("../native/acp.cjs").provider([process.execPath,"-e",script,key],process.cwd(),150);
    let received="";
    for await(const block of acp.stream({token,effort:"high",messages:[{role:"user",text}]}))received+=block;
    assert.equal(received,expected);
  }
});
