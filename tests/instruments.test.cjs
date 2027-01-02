const test=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path");
const {Instruments,waveform,requestWindow}=require("../native/instruments.cjs");
const {chatContext,snapshot}=require("../native/chat.cjs");
const {buildHardwareTarget,hardwareImage}=require("../native/targets.cjs");
const {hex}=require("../prototype/session.js");
const assistant=require("../native/assistant.js");
const {ramPolicy,regionsFor}=require("../native/insight-plan.cjs");

const options={rate:10000,count:64};
const ramSignals=["ram_triangle","ram_gate"];
function raw(values=i=>[[(i%8)*512,i%8<4?0:4095]]) {
  return {strict:true,achieved_hz:10000,probe_cpu_hz:360000000,captured_sets:64,late_frames:0,
    samples:Array.from({length:64},(_,index)=>({index,cycles:77+index*36000,t_us:index*100+(index===2?0.01:0),
      values:values(index)}))};
}

function fixture(call,{mode="ram",samples,rtt=true}={}) {
  const elfPath=path.resolve(__dirname,"../hpm5151-project",mode+".elf");
  const target=buildHardwareTarget({profile:"hpm5151",board:"hpm5100evk",probe:"PXOB-TEST",request:"launch",
      elfPath,samples,imageFingerprint:hardwareImage(elfPath,"hpm5100evk").fingerprint},null,7);
  if(!rtt) target.rttAddress=target.rttSize=undefined;
  const pc=target.stopAddress;
  const adapter={ready:true,target,board:{target,protocol:{captures:0,samples:0,lateFrames:0,rttReads:0,rttWrites:0},client:{call}},
    onChange(){},async advance(){this.session.phase="running"},
    session:{phase:"paused",generation:7,stop:3,identity:"session/3",breaks:new Map(),instructionBreaks:new Map(),
      scene:{phase:"paused",generation:7,pc,registers:{pc,x15:9},variables:{[target.variables[0].name]:41}}}};
  adapter.live=new Instruments(adapter);
  return adapter;
}

test("0x2D 保留探针实测微秒时间并拒绝截断、逆序或错误采样请求",()=>{
  const vars=fixture(undefined,{samples:ramSignals}).target.sampleVariables;
  const win=waveform(raw(),options,23,vars);
  assert.equal(win.id,23);
  assert.equal(win.rows[2][0],200.01);
  const stream={...raw(),strict:false,timing:"probe_ticks",late_frames:1};
  for(const sample of stream.samples.slice(2))sample.t_us+=300;
  const timed=waveform(stream,options,24,vars);
  assert.equal(timed.rows[2][0],500.01);
  assert.equal(timed.late,1);
  assert.equal(win.stats.ram_triangle.peak_to_peak,3584);
  assert.equal(win.stats.ram_gate.frequency_hz,1250);
  const bad=raw();
  bad.samples[3].t_us=200;
  for(const r of [bad,{...raw(),preview_truncated:true},{...raw(),strict:false},{...raw(),captured_sets:63},
      {...raw(),probe_cpu_hz:-1},{...raw(),achieved_hz:Infinity},{...raw(),late_frames:undefined},
      raw(()=>[[1],[2]]),raw(()=>[[1]]),raw(()=>[[2,-1]])])
    assert.throws(()=>waveform(r,options,1,vars));
  assert.throws(()=>requestWindow({rate:200000,count:256},{rates:[1000,10000]}));
  assert.equal(requestWindow({rate:200000,count:256},{rates:[200000]}).rate,200000);
  assert.throws(()=>requestWindow({...options,count:100000}));
});

function attachedFixture(call,{variables=[],hart=1,board="hpm6750evk"}={}) {
  const ramRanges=regionsFor(board).map(({start,end})=>({start,end,bus:ramPolicy(board,start,end-start,hart).bus}));
  const target={request:"attach",generation:7,connection:{hart},sampleVariables:variables,plan:{ramRanges}};
  const boardCalls=[];
  const adapter={target,ready:true,session:{phase:"attached",generation:7},onChange(){},
    board:{protocol:{captures:0,samples:0,lateFrames:0,rttReads:0,rttWrites:0},client:{call},
      async completeAttach(){boardCalls.push("complete_attach")}}};
  adapter.live=new Instruments(adapter);
  return {live:adapter.live,board:adapter.board,boardCalls};
}

test("HPM6750 两核按物理 SBA 采集 DLM，同字标量只读一次，AI 与 UI 保留 ELF 地址和用户顺序",async()=>{
  const variables=[{name:"hi",address:0x80003,size:1},{name:"lo",address:0x80000,size:2}];
  for(const hart of [0,1]) {
    const bus=hart?0x11c0000:0x1040000;
    let sent;
    const {live,boardCalls}=attachedFixture(async(name,args)=>{
      assert.equal(name,"periodic_dump");
      sent=args.regions;
      return raw(i=>[[0xfe001200+i]]);
    },{hart,variables});
    await live.handle({type:"sample",generation:7,...options});
    assert.deepEqual(boardCalls,["complete_attach"]);
    assert.equal(await live.poll(),true);
    assert.deepEqual(sent,[{address:bus,length:4,access_size:4}]);
    assert.deepEqual(live.data.capture.rows[2],[200.01,0xfe,0x1202]);
    assert.deepEqual(live.data.capture.addresses,variables.map(v=>hex(v.address)));
    assert.equal(live.data.capture.stats.lo.peak_to_peak,63);
  }
});

test("不同宽度相邻变量合并读取，高地址和无符号最高位不丢失",async()=>{
  const variables=[{name:"h",address:0xf0300002,size:2},{name:"v",address:0xf0300004,size:4}];
  let sent;
  const {live}=attachedFixture(async(_,args)=>{
    sent=args.regions;
    return raw(()=>[[0xcafe1234,0xffffffff]]);
  },{variables});
  await live.handle({type:"sample",generation:7,...options});
  await live.poll();
  assert.deepEqual(sent,[{address:0xf0300000,length:8,access_size:4}]);
  assert.deepEqual(live.data.capture.rows[0],[0,0xcafe,0xffffffff]);
});

test("缺少采样变量、选中跨字或 RAM 以外的变量、无 RTT 时均不触发延迟附加",async()=>{
  for(const v of [null,[0x80003,2],[0x80002,4],[0x80000,8],[0xc0000,4],[0x100000000,1]]) {
    const variables=v?[{name:"bad",address:v[0],size:v[1]}]:[];
    const {live,boardCalls}=attachedFixture(assert.fail,{variables});
    await assert.rejects(live.handle({type:"sample",generation:7,...options}),v ? /采样变量/ : /选择通道/);
    await live.handle({type:"readRtt",generation:7});
    await assert.rejects(live.handle({type:"peekRtt",generation:7}),/RTT/);
    assert.deepEqual(boardCalls,[]);
  }
});

test("运行态单次采样发生取消、更换或分离时丢弃在途窗口与旧错误，重入轮询不重复发送",async()=>{
  const action={type:"sample",generation:7,...options,continuous:true};
  for(const end of ["cancel","replace","detach","generation","pause"]) {
    let resolve,reject,calls=0;
    const first=new Promise((yes,no)=>{resolve=yes;reject=no});
    const adapter=fixture(async()=>++calls===1?first:raw(),{rtt:false,samples:ramSignals});
    const {live}=adapter;
    await live.handle(action);
    const poll=live.poll();
    assert.equal(await live.poll(),false);
    assert.equal(calls,1);
    if(end==="cancel") await live.handle({type:"stopSample",generation:7});
    if(end==="replace") await live.handle({...action,rate:5000});
    if(end==="detach") adapter.ready=false;
    if(end==="generation") adapter.target.generation++;
    if(end==="pause") live.stop();
    if(end==="replace") reject(Error("old transfer failed"));
    else resolve(raw());
    assert.equal(await poll,false);
    assert.equal(live.data.capture,null);
    assert.equal(live.data.error,"");
    assert.equal(live.data.protocol.samples,0);
    if(end==="replace") {
      assert.equal(await live.poll(),true);
      assert.equal(live.data.capture.rate,5000);
      assert.equal(live.data.capture.id,1);
    } else {
      await live.poll();
      assert.equal(calls,1);
    }
  }
});

test("等待首次附加期间停止采集，附加完成后不再开启采样",async()=>{
  const {live,board}=attachedFixture(assert.fail,{variables:[{name:"d",address:0x80000,size:4}]});
  let finish;
  board.completeAttach=()=>new Promise(resolve=>{finish=resolve});
  const start=live.handle({type:"sample",generation:7,...options,continuous:true});
  await live.handle({type:"stopSample",generation:7});
  finish();
  await start;
  assert.equal(await live.poll(),false);
  assert.equal(live.data.stream,false);
  assert.equal(live.data.busy,false);
});

test("RAM 窗口不接受负地址、32 位溢出、错误地址或短包，分离后不发布迟到数据",async()=>{
  const adapter=fixture(assert.fail);
  const {live}=adapter;
  let result={address:"0xffffffff",data:"/w=="},calls=0;
  adapter.readMemory=async()=>{calls++;return result};
  for(const [addr,size] of [[-1,2],[0xffffffff,2],[0x100000000,1],[0,0],[1.5,1]])
    await assert.rejects(live.memory(addr,size));
  assert.equal(calls,0);
  await live.memory(0xffffffff,1);
  assert.deepEqual(live.data.memory.bytes,[255]);
  assert.equal(live.data.memory.valid,true);
  const last=live.data.memory.time;
  await assert.rejects(live.memory(0x10,1),/不匹配/);
  result={address:"0x10",data:"AQ=="};
  await assert.rejects(live.memory(0x10,2),/不匹配/);
  assert.equal(live.data.memory.valid,false);
  assert.equal(live.data.memory.time,last);
  assert.deepEqual(live.data.memory.bytes,[255]);
  const pending=live.memory(0x10,1);
  adapter.ready=false;
  await pending;
  assert.equal(live.data.memory.address,0xffffffff);
});

test("RTT 按 ELF 地址扫描，未初始化后可重试，上下行使用各自的索引和容量",async()=>{
  const calls=[],bytes=Buffer.from("板端\n"),chunks=[bytes.subarray(0,2),bytes.subarray(2)];
  let initialized=false;
  const {live,target}=fixture(async(name,args)=>{
    calls.push([name,args]);
    if(args.action==="scan")return {control_addr:initialized?hex(target.rttAddress):null};
    if(args.action==="channels")return {channels:{control_block:target.rttAddress,
      up:[{index:1,capacity:2048,name:"Terminal"}],down:[{index:2,capacity:32}]}};
    if(args.action==="write")return {accepted_bytes:Buffer.from(args.data_base64,"base64").length};
    const chunk=chunks.shift();
    return {bytes:chunk.length,data_base64:chunk.toString("base64")};
  },{mode:"flash_xip"});
  assert.equal(await live.bind(),false);
  assert.match(live.data.rtt.status,/初始化/);
  await assert.rejects(live.writeRtt("测试"),/初始化/);
  assert.deepEqual(calls,[["rtt",{action:"scan",start:target.rttAddress,length:target.rttSize}]]);
  initialized=true;
  live.nextRtt=0;
  assert.equal(await live.poll(),true);
  await live.writeRtt("测试");
  await live.readRtt();
  assert.equal(calls[2][1].action,"channels");
  assert.equal(calls[3][1].control_addr,target.rttAddress);
  assert.equal(calls[3][1].channel,1);
  assert.equal(calls[3][1].limit,2048);
  assert.equal(calls[4][1].channel,2);
  assert.equal(live.data.rtt.entries.at(-1).text,"板端\n");
  assert.equal(live.data.rtt.tx,6);
  assert.equal(live.data.rtt.rx,7);
  await assert.rejects(live.writeRtt("过".repeat(11)),/31/);
});

test("RTT 拒绝旧镜像的扫描结果、控制块或无效容量，只有上行时不能写入",async()=>{
  let scan,channels;
  const calls=[];
  const {live,target}=fixture(async(_,args)=>{
    calls.push(args.action);
    return args.action==="scan"?{control_addr:scan}:{channels};
  });
  const stale=hardwareImage(path.resolve(__dirname,"../hpm5151-project/flash_xip.elf"),"hpm5100evk").bindingInfo.rttAddress;
  assert.equal(await live.bind({pc:target.entry}),false);
  assert.deepEqual(calls,[],"尚未执行启动代码，不能把残留的 .data 当成本次 RTT");
  scan=stale;
  assert.equal(await live.bind(),false);
  assert.deepEqual(calls,["scan"]);
  scan=target.rttAddress;
  channels={control_block:stale,up:[{capacity:512}],down:[{capacity:32}]};
  assert.equal(await live.bind(),false);
  await assert.rejects(live.writeRtt("no"),/不一致/);
  channels={control_block:scan,up:[{capacity:1}],down:[]};
  assert.equal(await live.bind(),false);
  channels.up[0].capacity=100;
  assert.equal(await live.bind(),true);
  assert.equal(live.data.rtt.down,0);
  await assert.rejects(live.writeRtt("no"),/下行/);
  assert(!calls.includes("write"));
});

test("专用 RTT 协议绑定所选 Hart，跳过 SysView 和损坏的游标，不把错误回执计入终端",async()=>{
  const calls=[];
  const {live,target,session,board}=fixture(async(_,args)=>{
    calls.push(args.action);
    if(args.action==="scan") return {control_addr:target.rttAddress};
    if(args.action==="channels")return {channels:{control_block:target.rttAddress,extent:120,
      up:[{index:0,name:"SysView",capacity:1024},{index:1,capacity:32,read_offset:32},{index:2,capacity:256}],
      down:[{index:0,capacity:64}]}};
    assert.equal(args.hart,1);
    if(args.action==="read") {
      assert.equal(args.channel,2);
      return {channel:0,bytes:1,data_base64:"YQ=="};
    }
    return {accepted_bytes:999};
  });
  target.connection={hart:1};
  target.request="attach";
  target.rttSize=120;
  session.phase="attached";
  board.completeAttach=async()=>calls.push("complete_attach");
  await assert.rejects(live.readRtt(),/通道/);
  await assert.rejects(live.writeRtt("x"),/长度/);
  assert.deepEqual(calls,["complete_attach","scan","channels","read","write"]);
  assert.equal(live.data.rtt.tx,0);
  assert.equal(live.data.rtt.rx,0);
});

test("省略 RTT 和采样时不发 USB 请求，也不会误启动暂停的目标",async()=>{
  let calls=0;
  const {live,session}=fixture(async()=>{calls++},{rtt:false});
  assert.deepEqual(live.data.sampleVariables,[]);
  assert.equal(await live.bind(),false);
  assert.equal(await live.poll(),false);
  await assert.rejects(live.handle({type:"sample",...options,generation:7}),/选择通道/);
  assert.equal(session.phase,"paused");
  assert.equal(calls,0);
});

test("单通道及非连续变量按用户选择顺序采集，窗口与 AI 具有相同列和地址",async()=>{
  for(const samples of [["xip_gate"],["xip_gate","xip_count"]]) {
    let regions;
    const adapter=fixture(async(_,args)=>{
      regions=args.regions;
      return raw(i=>samples.map((_,n)=>[100000+n*10+(i%8)]));
    },{mode:"flash_xip",samples,rtt:false});
    await adapter.live.handle({type:"sample",generation:7,...options});
    await adapter.live.poll();
    const {capture}=chatContext(adapter).instruments;
    const addresses=adapter.target.sampleVariables.map(v=>v.address);
    assert.deepEqual(regions,addresses.map(address=>({address,length:4,access_size:4})));
    assert.deepEqual(capture.columns,["t_us",...samples]);
    assert.deepEqual(capture.addresses,addresses.map(hex));
    assert.deepEqual(capture.rows[1],[100,...samples.map((_,n)=>100001+n*10)]);
    assert.equal(capture.stats.xip_gate.frequency_hz,1250);
    assert.equal(capture.stats.xip_gate.threshold,100004);
  }
});

test("运行时 Chat 快照区分历史寄存器与实时双通道采样，停止采集后保留最后一窗",async()=>{
  const adapter=fixture(async(name,args)=>{
    assert.equal(name,"periodic_dump");assert.equal(args.strict,true);
    assert.equal(args.period_us,100);assert.equal(args.sample_count,64);
    assert.deepEqual(args.regions,[{address:adapter.target.sampleVariables[0].address,length:8,access_size:4}]);
    return raw();
  },{rtt:false,samples:ramSignals});
  const live=adapter.live;
  live.stop({ramBytes:[41,0,0,0],time:12345});
  const action={type:"sample",continuous:true,...options};
  await live.handle({...action,generation:6});
  assert.equal(adapter.session.phase,"paused");
  await live.handle({...action,generation:7});
  await live.poll();await live.poll();
  await live.handle({type:"stopSample",generation:7});
  await live.poll();
  const snap=chatContext(adapter);
  assert.equal(snap.status,"running");
  assert.equal(snap.pc,undefined);
  assert.equal(snap.last_stop.pc,hex(adapter.target.stopAddress));
  assert.equal(snap.instruments.capture.id,2);
  assert.deepEqual(snap.instruments.capture.rows,live.data.capture.rows);
  assert.equal(snap.instruments.protocol.samples,128);
  const c=assistant.context({target:adapter.target.summary,scene:{phase:"running",generation:7},snapshot:snapshot(adapter)});
  assert.match(assistant.answer("采样频率和波形",[],c),/10000 Hz.*ram_triangle.*ram_gate.*1250 Hz/);
  assert.ok(assistant.answer("内存",[],c).includes(hex(adapter.target.ram)+" = 41"));
  assert.match(assistant.answer("读取 a5 寄存器",[],c),/上次停机.*x15.*0x00000009/);
  assert.equal(live.data.stream,false);
  await assert.rejects(live.memory(0,1025));
});

test("RTT 通道各自保留 UTF-8 分片，切换下行、部分发送和停止轮询均不串流",async()=>{
  const calls=[];
  const up=[{index:0,capacity:64},{index:1,capacity:128,name:"shell"}];
  const down=[{index:0,capacity:16},{index:3,capacity:32}];
  const a=Buffer.from("传"),b=Buffer.from("感");
  const reads=[[0,a.subarray(0,1)],[1,b.subarray(0,2)],[0,a.subarray(1)],[1,b.subarray(2)]];
  const {live,session,target}=fixture(async(name,ops)=>{
    assert.equal(name,"rtt");calls.push(ops.action);
    if(ops.action==="scan")return {control_addr:target.rttAddress};
    if(ops.action==="channels")return {channels:{control_block:target.rttAddress,up,down}};
    if(ops.action==="write"){
      assert.equal(ops.channel,3);
      assert.equal(Buffer.from(ops.data_base64,"base64").toString(),"run now");
      return {channel:3,accepted_bytes:3};
    }
    const [ch,part]=reads.shift();
    assert.equal(ops.channel,ch);
    return {bytes:part.length,data_base64:part.toString("base64"),channel:ch};
  });
  session.phase="running";
  const send=(type,args)=>live.handle({type,generation:7,...args});
  await send("startRtt");
  for(const index of [1,0,1]){
    await send("selectRtt",{direction:"up",index});
    await send("readRtt");
  }
  await send("stopRtt");live.nextRtt=0;
  assert.equal(live.observing,false);
  await live.poll();
  const {rtt}=live.data;
  assert.deepEqual(rtt.entries.map(e=>[e.channel,e.text]),[[0,"传"],[1,"感"]]);
  assert.equal(rtt.rx,6);
  await send("selectRtt",{direction:"down",index:3});
  assert.equal(rtt.maxWrite,31);
  await assert.rejects(send("sendRtt",{text:"run now",id:17}),/3\/7/);
  assert.deepEqual(rtt.ack,{id:17,accepted:3});
  assert.equal(rtt.tx,3);
  assert.equal(rtt.entries.at(-1).text,"run");
  assert.deepEqual(calls,["scan","channels","read","read","read","read","write"]);
});

test("RTT 下行分段接收不会重复 CRLF 或破坏 UTF-8，切换通道后不能误发",async()=>{
  const text="测试\r\n",expected=Buffer.from(text);
  const calls=[],accepted=[2,5,1,1],received=[];
  const adapter=fixture(async(name,ops)=>{
    assert.equal(name,"rtt");assert.equal(ops.action,"write");
    const bytes=Buffer.from(ops.data_base64,"base64");
    const n=accepted.shift();
    calls.push([ops.channel,bytes]);
    received.push(bytes.subarray(0,n));
    return {channel:ops.channel,accepted_bytes:n};
  });
  const {live}=adapter;
  const send=(extra={})=>live.handle({generation:7,type:"sendRtt",channel:1,...extra});
  const view=()=>JSON.parse(snapshot(adapter)).instruments.rtt;
  const channels={up:[{index:0,capacity:32},{index:2,capacity:32}],down:[{index:1,capacity:32},{index:3,capacity:32}]};
  Object.assign(live.data.rtt,{ready:true,channels,up:32,down:32,upChannel:0,downChannel:1,maxWrite:31});
  live.add("rx",6,"隐藏");
  live.selectRtt("up",2);
  live.add("rx",3,"原");
  await assert.rejects(send({text,id:10}),/2\/8/);
  assert.equal(view().remaining.length,6);
  assert.equal(view().rx,3);
  assert.equal(view().tx,2);
  const first=view().remaining.id;
  live.selectRtt("down",3);
  assert.equal(view().remaining,undefined);
  assert.equal(view().tx,0);
  await assert.rejects(send({continuation:first}),/切换/);
  assert.equal(calls.length,1);
  live.selectRtt("down",1);
  await assert.rejects(send({text:"repeat"}),/剩余数据/);
  await assert.rejects(send({continuation:first}),/5\/6/);
  assert.equal(view().remaining.length,1);
  await assert.rejects(send({continuation:first}),/剩余数据/);
  await send({continuation:view().remaining.id});
  assert.equal(view().remaining,undefined);
  assert.equal(view().tx,8);
  assert.deepEqual(Buffer.concat(received),expected);
  assert.deepEqual(calls,[[1,expected],[1,expected.subarray(2)],[1,expected.subarray(7)]]);
  assert.deepEqual(view().entries.map(e=>e.channel),[2,1,1]);
  assert.equal(view().entries.filter(e=>e.dir==="tx").map(e=>e.text).join(""),text);
  await assert.rejects(send({text:"quit",id:11}),/1\/4/);
  await send({discard:true,continuation:view().remaining.id});
  assert.equal(view().remaining,undefined);
  assert.equal(calls.length,4);
});


test("多份波形摘录可跨通道、跨滚动窗口访问，清除记录释放选定的原始数据",async()=>{
  const {live}=fixture(assert.fail);
  const pin=(id,release)=>live.handle({type:"citeWindow",id,release,generation:7});
  for(let i=1;i<=20;i++){
    live.recent=[{id:i,rows:[[0,i]]}];
    await pin(i);
  }
  live.recent=[];
  assert.equal(live.pinned.size,16);
  assert.equal(live.frameFor(1),undefined);
  assert.equal(live.frameFor(6).rows[0][1],6);
  await pin(6);
  await pin(null,7);
  assert.equal(live.frameFor(7),undefined);
  assert.equal(live.data.cited.id,6);
  await assert.rejects(pin(1),/过期/);
  await pin(null,"all");
  assert.equal(live.frameFor(6),undefined);
  assert.equal(live.data.cited,undefined);
});


test("采样失败保留上一窗及时间，不能拿旧窗更新实时变量",async()=>{
  let fail=false;
  const adapter=fixture(async()=>fail?{...raw(),captured_sets:0}:raw(),{rtt:false,samples:ramSignals});
  const {live}=adapter;
  await live.handle({type:"sample",generation:7,...options,continuous:true});
  await live.poll();
  const first=live.data.capture;
  assert(first.valid);
  fail=true;
  await live.poll();
  assert.equal(live.data.capture.valid,false);
  assert.equal(live.data.capture.time,first.time);
  assert.equal(live.data.capture.rows,first.rows);
  assert.equal(live.frameFor(first.id).valid,true);
});


test("Memory polling keeps editor pages independent and stops after a failed read or pause",async()=>{
  const a=fixture(assert.fail,{rtt:false}), live=a.live, editor={};
  a.session.phase="attached";
  let reads=0;
  a.readMemory=async({memoryReference:address,count})=>({address,data:Buffer.alloc(count,++reads).toString("base64")});
  const request={type:"readRam",generation:7,address:0x200000,length:64,interval:250};
  await live.handle(request);
  await live.readPage({...request,address:0x200100},editor,()=>{});
  assert.equal(live.pages.size,2);
  assert.equal(live.data.memory.bytes[0],1);
  for(const page of live.pages.values())page.next=0;
  await live.poll();
  assert.equal(live.data.memory.bytes[0],3);
  assert.equal(editor.memory.bytes[0],4);
  live.stopPage(editor);
  live.pages.get(live.data).next=0;
  a.readMemory=async()=>{throw Error("offline")};
  await live.poll();
  assert.equal(live.observing,false);
  assert.equal(live.data.memory.valid,false);
  assert.equal(live.data.memory.bytes[0],3);
  assert.equal(editor.memory.valid,true);
  a.session.phase="paused";
  await assert.rejects(live.handle(request));
  assert.equal(live.pages.size,0);
});

test("Address watches use RAM bounds without an ELF and retain signed and floating widths",()=>{
  const t=buildHardwareTarget({request:"attach",board:"hpm5100evk",probe:"PXOB-TEST"},null,7);
  const {configureWatch}=require("../native/live-watch.cjs");
  const w=configureWatch(t,["0x00200001:i16","0x00200008:f32","0x00200000"]);
  assert.deepEqual(w.variables.map(v=>[v.type,v.size]),[["i16",2],["f32",4],["u32",4]]);
  assert.throws(()=>configureWatch(t,["0xFFFFFFFF:u32"]));
  assert.throws(()=>configureWatch(t,["0x00200000:f16"]));
});

test("采集窗口跨传输帧，重新启动不拼接旧数据",()=>{
  const {streamWindows}=require("../native/acquisition.cjs");
  const window={bytes:4,count:256};
  function feed(start,n,started=false){
    const raw=Buffer.alloc(n*12);
    for(let i=0;i<n;i++){
      raw.writeBigUInt64LE(BigInt((start+i)*1800),12*i);
      raw.writeUInt32LE(start+i,12*i+8);
    }
    return [...streamWindows({scope_data:raw.toString("base64"),started,
      captured_sets:n,probe_cpu_hz:360000000},window)];
  }
  const [first]=feed(0,341,true);
  assert.equal(first.achieved_hz,200000);
  const [second]=feed(341,341);
  assert.equal(second.samples[0].values[0][0],256);
  assert.equal(second.samples.at(-1).values[0][0],511);
  assert.equal(feed(0,128,true).length,0);
  assert.equal(feed(128,128)[0].samples[0].cycles,0);
});

test("跨区采样在总线交接时独立交付短窗口，保留区域边界",()=>{
  const {streamWindows}=require("../native/acquisition.cjs");
  const window={bytes:12,count:128,rate:50000,regions:[{length:4},{length:8}]};
  const raw=Buffer.alloc(80);
  for(let i=0;i<4;i++){
    raw.writeBigUInt64LE(BigInt(i*20+(i>=2?100:0)),20*i);
    for(let j=0;j<3;j++)raw.writeUInt32LE(i*10+j,20*i+8+j*4);
  }
  const windows=[...streamWindows({started:true,scope_data:raw.toString("base64"),
    captured_sets:4,probe_cpu_hz:1e6,frame_sets:[2,2],service_breaks:[[1,100],[2,200]],origin:200},window)];
  assert.deepEqual(windows.map(w=>w.samples.map(s=>s.t_us)),[[0,20],[0,20]]);
  assert.deepEqual(windows[1].samples[0].values,[[20],[21,22]]);
  assert.equal(window.received,4);
});

const ethSwdMHz=[.1,.2,.3,.4,.5,1,2,3,4,5,6,8,10,15,20,25,30,40,50];

test("APv2 监控 RTT 在 ETH 所有 SWD 档位和 1–4 字采样上按能力启用",async()=>{
  const {live}=fixture(async(tool,args)=>{
    assert.equal(tool,"periodic_dump");
    assert.equal(args.scope_stream,true);
    assert.deepEqual(args.scope_rtt,{control_addr:0x20001000,channel:0,monitor:true});
    assert.equal(args.period_us,Math.round(1e6/live.window.rate));
    return {captured_sets:0,probe_cpu_hz:0,scope_data:"",scope_halted:true};
  });
  Object.assign(live.target,{connection:{transport:"swd",apv2:true},
    apv2Paced:true,apv2PacedRtt:true,apv2FrameService:true});
  Object.assign(live.data.rtt,{address:0x20001000,streaming:true,ready:true,up:1,upChannel:0});
  live.adapter.session.phase="running";
  for(const clock of ethSwdMHz){
    live.target.clock=clock;
    for(let words=1;words<=4;words++){
      const period=20+Math.ceil(130*(words+3)/clock);
      live.window={bytes:4*words,count:16,rate:1e6/period,continuous:true,
        regions:[{address:0x20000000,length:4*words}]};
      await live.acquire(live.window);
      assert.equal(live.window.nextStatus,0,"RTT status without samples must signal halt");
    }
  }
  live.target.apv2FrameService=false;
  live.target.clock=15;
  assert.equal(live.pacedRtt,undefined);
  live.target.clock=30;
  live.window={...live.window,bytes:4,rate:1e4};
  assert.deepEqual(live.pacedRtt,{control_addr:0x20001000,channel:0});
  live.target.apv2FrameService=true;
  live.target.apv2MinTick=6;
  live.target.clock=20;
  assert.deepEqual(live.pacedRtt,{control_addr:0x20001000,channel:0,monitor:true,reads:[]});
});

test("RTT 缺口跨轮询保留单组窗口、独立原点和采样顺序",()=>{
  const {streamWindows}=require("../native/acquisition.cjs");
  const window={bytes:8,count:8,rate:25000,regions:[{length:8}]};
  function read(ticks,first_set,frame_sets,service_breaks,first_origin,origin,started=false){
    const raw=Buffer.alloc(ticks.length*16);
    ticks.forEach((tick,i)=>{
      raw.writeBigUInt64LE(BigInt(tick),16*i);
      raw.writeUInt32LE(first_set+i,16*i+8);
    });
    return [...streamWindows({scope_data:raw.toString("base64"),started,
      captured_sets:ticks.length,probe_cpu_hz:1e6,first_set,frame_sets,
      service_breaks,first_origin,origin},window)];
  }
  const [single]=read([100,260,300],0,[1,2],[[1,"220"]],"100","220",true);
  assert.equal(single.achieved_hz,null);
  assert.equal(single.deadline_origin_cycles,100);
  const [pair]=read([420],3,[1],[[0,"300"]],"300","300");
  assert.equal(pair.deadline_origin_cycles,260);
  assert.equal(pair.achieved_hz,25000);
  assert.deepEqual(pair.samples.map(s=>s.values[0][0]),[1,2]);
  assert.equal(window.received,4);
  assert.throws(()=>read([90,260],0,[1,1],[[1,"220"]],"100","220",true),/deadline/);
});

test("Chat serializes a fresh MCP window on the active adapter without resuming or replacing a scope",async()=>{
  const {bindCapture}=require("../native/chat-capture.cjs");
  const calls=[];
  const a=fixture(async(method,args)=>{calls.push({method,args});return raw()},{samples:ramSignals});
  let queued=0;
  a.enqueue=fn=>{queued++;return fn()};
  let current=a;
  await assert.rejects(bindCapture(()=>current).run(options,{}),/Unavailable/);
  a.session.phase="running";
  const tool=bindCapture(()=>current);
  const frame=await tool.run(options,{});
  assert.equal(queued,2);
  assert.equal(calls[0].method,"periodic_dump");
  assert.equal(calls[0].args.period_us,100);
  assert.equal(frame,a.live.data.capture);
  assert.equal(frame.stats.ram_gate.frequency_hz,1250);
  await assert.rejects(tool.run(options,{isCancellationRequested:true}));
  await assert.rejects(tool.run({...options,count:99},{}));
  await a.live.handle({type:"sample",generation:7,...options,continuous:true});
  await assert.rejects(tool.run(options,{}),/busy/);
  assert.equal(a.live.data.stream,true);
  current=null;
  await assert.rejects(tool.run(options,{}),/Session changed/);
  assert.equal(calls.length,1);
});

test("Chat discovers ELF signals without preselection, changes channels and revisits a raw window",async()=>{
  const {bindCapture}=require("../native/chat-capture.cjs");
  const a=fixture(async(name,args)=>{
    assert.equal(name,"periodic_dump");
    return args.regions[0].length===4?raw(i=>[[i]]):raw();
  },{samples:[]});
  a.session.phase="attached";
  a.enqueue=fn=>fn();
  const tool=bindCapture(()=>a);
  const run=(name,input)=>tool.run(input,{},"probex_"+name);
  const found=await run("search",{query:"TRIANGLE"});
  assert.equal(found.variables[0].name,"ram_triangle");
  const watch=a.live.data.watch;
  a.board.captureWindows=async regions=>regions.map(r=>({address:r.start,data:Buffer.alloc(r.end-r.start,0)}));
  const read=await run("read",{names:ramSignals});
  assert.equal(read.rows[0].value,0);
  assert.equal(a.live.data.watch,watch);
  await assert.rejects(run("ram",{address:0xffffffff,length:4}));
  await assert.rejects(run("capture",{names:["missing"]}));
  assert.deepEqual(a.live.data.sampleVariables,[]);
  const first=await run("capture",{names:ramSignals,...options});
  const second=await run("capture",{names:[ramSignals[0]],...options});
  assert.equal(second.columns.length,2);
  assert.deepEqual((await run("rows",{id:first.id,offset:60})).rows,first.rows.slice(60));
  assert.equal(a.session.phase,"attached");
  a.session.stop++;
  await assert.rejects(run("search",{}),/Session changed/);
});

test("Chat discards in-flight captures after cancellation, session switch or USB loss",async()=>{
  const {bindCapture}=require("../native/chat-capture.cjs");
  for(const reason of ["cancel","switch","disconnect","timeout"]){
    let finish,started;
    const entered=new Promise(resolve=>started=resolve);
    const adapter=fixture(()=>new Promise((resolve,reject)=>{
      finish=()=>reason==="timeout"?reject(Error("MCP timeout")):resolve(raw());
      started();
    }),{samples:ramSignals});
    adapter.session.phase="running";
    adapter.enqueue=fn=>fn();
    let current=adapter;
    const token={},tool=bindCapture(()=>current);
    const job=tool.run(options,token);
    await entered;
    if(reason==="cancel")token.isCancellationRequested=true;
    if(reason==="switch")current={};
    if(reason==="disconnect")adapter.ready=false;
    finish();
    await assert.rejects(job,/Session changed|interrupted|timeout/);
    assert.equal(adapter.live.data.capture,null);
    assert.equal(adapter.live.data.busy,false);
    assert.equal(adapter.live.data.protocol.samples,0);
    assert.equal(adapter.live.window,null);
    current=adapter;
    adapter.ready=true;
    adapter.board.client.call=async()=>raw();
    assert.equal((await bindCapture(()=>current).run(options,{})).id,1);
  }
});

test("Chat retains bounded history through 256 consecutive measurements",async()=>{
  const {bindCapture}=require("../native/chat-capture.cjs");
  const adapter=fixture(async()=>raw(),{samples:ramSignals});
  adapter.session.phase="running";
  adapter.enqueue=fn=>fn();
  for(let i=1;i<=256;i++){
    const tool=bindCapture(()=>adapter);
    assert.equal((await tool.run(options,{})).id,i);
    assert.equal(adapter.live.data.busy,false);
  }
  assert.equal(adapter.live.recent.length,32);
  assert.equal(adapter.live.data.protocol.samples,256*64);
  const tool=bindCapture(()=>adapter);
  await assert.rejects(tool.run({id:224},{},"probex_rows"),/unavailable/);
  assert.equal((await tool.run({id:225},{},"probex_rows")).rows.length,32);
});

test("Chat backs off a late single shot on the same adapter and publishes only the fresh window",async()=>{
  const {bindCapture}=require("../native/chat-capture.cjs");
  const calls=[];
  const a=fixture(async(method,args)=>{
    assert.equal(method,"periodic_dump");
    calls.push(args);
    if(calls.length===1)throw Error("invalid or late RISC-V capture frame at sample 1");
    const result=raw();
    result.achieved_hz=1e6/args.period_us;
    for(const row of result.samples){
      row.t_us=row.index*args.period_us;
      row.cycles=77+row.t_us*360;
    }
    return result;
  },{samples:ramSignals});
  a.session.phase="running";
  a.enqueue=fn=>fn();
  const frame=await bindCapture(()=>a).run(options,{});
  assert.equal(calls.length,2);
  assert(calls[1].period_us>calls[0].period_us);
  assert.deepEqual(calls[1].regions,calls[0].regions);
  assert.equal(frame.count,options.count);
  assert.equal(frame.hz,1e6/calls[1].period_us);
  assert.deepEqual(frame.attempts.map(v=>[v.rate,v.ok]),[[options.rate,false],[frame.rate,true]]);
  assert.equal(a.live.data.protocol.captures,1);
  assert.equal(a.live.data.protocol.lateFrames,1);
  assert.equal(a.live.data.busy,false);
});

test("Chat bounds timing retries and stops immediately on transport failure or cancellation",async()=>{
  const {bindCapture}=require("../native/chat-capture.cjs");
  for(const reason of ["deadline","transport","cancel"]){
    const calls=[],token={};
    const a=fixture(async(method,args)=>{
      calls.push(args.period_us);
      if(reason==="cancel")token.isCancellationRequested=true;
      throw Error(reason==="transport"?"USB disconnected":"invalid or late RISC-V capture frame at sample 1");
    },{samples:ramSignals});
    a.session.phase="running";
    a.enqueue=fn=>fn();
    await assert.rejects(bindCapture(()=>a).run(options,token),e=>{
      if(reason==="deadline")assert.equal(e.attempts.length,4);
      return true;
    });
    assert.equal(calls.length,reason==="deadline"?4:1);
    assert(calls.every((n,i)=>!i || n>calls[i-1]));
    assert.equal(a.live.data.protocol.captures,0);
    assert.equal(a.live.data.busy,false);
  }
});

test("Chat point reads use watch capacity without expanding synchronous capture capacity",async()=>{
  const {bindCapture}=require("../native/chat-capture.cjs");
  const a=fixture(assert.fail,{samples:ramSignals});
  a.session.phase="running";
  a.enqueue=fn=>fn();
  const info=a.target.image.bindingInfo;
  const base=a.target.sampleVariables[0];
  const names=Array.from({length:32},(_,i)=>"word_"+i);
  a.target={...a.target,image:{...a.target.image,bindingInfo:{...info,resolve:name=>names.includes(name)?{...base,name}:undefined}}};
  a.board.target=a.target;
  a.live=new Instruments(a);
  let count=0;
  a.board.captureWindows=async ranges=>{
    count++;
    return ranges.map(r=>({address:r.start,data:Buffer.alloc(r.end-r.start)}));
  };
  const tool=bindCapture(()=>a);
  const rates=Object.fromEntries(tool.specs.map(s=>[s.name,s.inputSchema.properties.names?.maxItems]));
  assert.equal(rates.probex_read,32);
  assert.equal(rates.probex_capture,8);
  const result=await tool.run({names},{},"probex_read");
  assert.equal(result.rows.length,32);
  assert.deepEqual(result.rates,[]);
  await assert.rejects(tool.run({names:names.slice(0,9)},{},"probex_capture"),/1–8/);
  await assert.rejects(tool.run({names:[...names,"extra"]},{},"probex_read"),/1–32/);
  assert.equal(count,1);
});

test("Chat plans the nine rejected model requests without changing count or channels",()=>{
  const {planCapture}=require("../native/chat-capture.cjs");
  const plan={rates:[100,500,1000,2000,4000,5000,10000,20000]};
  for(const [rate,count,hz] of [[256,256,500],[1024,1024,2000],[1000,1024,2000],[2500,1024,2000],[512,512,1000]]){
    const p=planCapture({rate,count},plan,ramSignals);
    assert.equal(p.rate,hz);
    assert.equal(p.count,count);
    assert.equal(p.adjustment.requestedHz,rate);
    assert.equal(p.adjustment.plannedHz,hz);
    assert.throws(()=>requestWindow({rate,count},plan,ramSignals));
  }
  assert.equal(planCapture({},plan).rate,10000);
  assert.equal(planCapture({rate:500,count:256},plan).adjustment,undefined);
  for(const rate of [0,-1,null,"1000",Infinity,1.1])assert.throws(()=>planCapture({rate},plan));
  assert.throws(()=>planCapture({count:1024},{rates:[500,1000]}));
});

test("Chat returns an auditable rate adjustment and rejects unknown fields before I/O",async()=>{
  let calls=0;
  const a=fixture(async(method,args)=>{
    calls++;
    assert.equal(args.period_us,100);
    return raw();
  },{samples:ramSignals});
  a.session.phase="running";
  a.enqueue=fn=>fn();
  const tool=require("../native/chat-capture.cjs").bindCapture(()=>a);
  await assert.rejects(tool.run({freq:1000},{}),/parameters/);
  const frame=await tool.run({rate:9999,count:64},{});
  assert.equal(frame.hz,10000);
  assert.equal(frame.adjustment.requestedHz,9999);
  assert.equal(calls,1);
});

test("explicit RTT handoff releases the last physical samples, without padding or joining epochs",()=>{
  const {streamWindows}=require("../native/acquisition.cjs");
  const win={bytes:4,count:4,rate:5000};
  const feed=(first,n,origin,final=false)=>{
    const bytes=Buffer.alloc(12*n);
    for(let i=0;i<n;i++)bytes.writeBigUInt64LE(BigInt(origin+(first+i)*200),i*12);
    return [...streamWindows({started:first===0,scope_data:bytes.toString("base64"),captured_sets:n,
      probe_cpu_hz:1e6,first_set:first,origin,frame_sets:[n]},win,final)];
  };
  assert.deepEqual(feed(0,2,180),[]);
  const last=feed(2,5,180,true);
  assert.deepEqual(last.map(w=>w.captured_sets),[4,3]);
  assert.equal(last[1].samples.at(-1).cycles,1380);
  assert.equal(feed(0,4,5500)[0].samples[0].cycles,5500);
});

test("timed RTT writes stay on the producer and a lost receipt never repeats a write", async()=>{
  const calls=[];
  const a=fixture(async(tool,args)=>{
    calls.push([tool,args]);
    throw Error("unconfirmed");
  },{samples:ramSignals});
  const {live}=a;
  a.session.phase="running";
  a.target.rvSampling={periodic:true,slots:true};
  Object.assign(live.data.rtt,{ready:true,down:64,maxWrite:63,downChannel:0});
  live.window={producer:true,slots:true,continuous:true};
  await assert.rejects(live.handle({type:"sendRtt",generation:7,text:"2\n",id:4}),/unconfirmed/);
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],"rtt");
  assert.equal(calls[0][1].scope_write,true);
  assert.equal(live.window.producer,true);
  assert.deepEqual(live.data.rtt.ack,{id:4,accepted:0});
  await assert.rejects(live.handle({type:"sendRtt",generation:7,text:"",id:5}));
  assert.equal(calls.length,1);
});

test("slot selection requires a supported live route and writes without a second transaction",async()=>{
  const calls=[];
  const a=fixture(async(name,args)=>{
    calls.push({name,args});
    return {confirmed_bytes:3,channel:0};
  },{samples:ramSignals});
  const {live,target}=a;
  a.session.phase="running";
  target.clock=20;
  target.rvSampling={periodic:true,slots:true};
  Object.assign(live.data.rtt,{ready:true,streaming:true,up:256,down:64,maxWrite:63,upChannel:0,downChannel:0,
    channels:{up:[{index:0}],down:[{index:0}]}});
  live.window={producer:true,continuous:true,rate:5000,bytes:4,regions:[{address:0x200020}]};
  assert.equal(live.timedSlots,true);
  target.rvSampling.slots=false;
  assert.equal(live.timedSlots,false);
  target.rvSampling.slots=true;
  live.window.rate=10000;
  assert.equal(live.timedSlots,false);
  live.window.rate=5000;
  live.window.slots=live.timedSlots;
  await live.handle({type:"sendRtt",generation:7,text:"2\r\n",id:8});
  assert.deepEqual(calls.map(c=>[c.name,c.args.scope_write]),[["rtt",true]]);
  assert.deepEqual(live.data.rtt.ack,{id:8,accepted:3});
  assert.equal(live.window.producer,true);
});

test("cross-window metrics count physical gaps even with no late frame",async()=>{
  const {live}=fixture(undefined,{samples:ramSignals});
  const w=live.window={...options,continuous:true};
  live.data.stream=true;
  for(const offset of [0,6400,12800+56000]){
    const data=raw();
    for(const sample of data.samples)sample.cycles+=360*offset;
    await live.publishWindow(w,data);
  }
  assert.deepEqual(live.data.protocol.boundaries,{count:2,maxUs:56100,gaps:1});
});

test("wide timed slots require the new capability, cover every RAM span and count UTF-8 bytes",async()=>{
  const writes=[];
  const a=fixture(async(name,args)=>{
    assert.equal(name,"rtt");
    assert.equal(args.scope_write,true);
    const payload=Buffer.from(args.data_base64,"base64");
    writes.push(payload);
    return {accepted_bytes:writes.length===1?0:payload.length,channel:0};
  },{samples:ramSignals});
  const {live,target}=a;
  a.session.phase="running";
  target.clock=20;
  target.rvSampling={periodic:true,slots:true};
  Object.assign(live.data.rtt,{ready:true,streaming:true,up:256,down:64,maxWrite:63,upChannel:0,downChannel:0,
    channels:{up:[{index:0}],down:[{index:0}]}});
  const first={address:0x20006c,length:32};
  const w=live.window={producer:true,continuous:true,rate:5000,bytes:32,regions:[first]};
  assert.equal(live.timedSlots,false);
  target.rvSampling.wideSlots=true;
  assert.equal(live.timedSlots,true);
  w.bytes=36;
  assert.equal(live.timedSlots,false);
  w.bytes=32;
  w.regions=[{...first,length:16},{address:0x21fff4,length:16}];
  assert.equal(live.timedSlots,false);
  w.regions[1].address=0x21fff0;
  assert.equal(live.timedSlots,false);
  w.rate=2000;
  assert.equal(live.timedSlots,true);
  w.regions.push({address:0x200100,length:4},{address:0x200200,length:4});
  assert.equal(live.timedSlots,false);
  w.rate=5000;
  w.regions=[first];
  w.slots=live.timedSlots;
  const text="电".repeat(20)+"2\r\n";
  const send=(text,id)=>live.handle({type:"sendRtt",generation:7,channel:0,text,id});
  await assert.rejects(send(text+"!",1),/63/);
  assert.equal(writes.length,0);
  await assert.rejects(send(text,2),/0\/63/);
  assert.deepEqual(live.data.rtt.ack,{id:2,accepted:0});
  assert.equal(writes.length,1);
  await send(text,3);
  assert.deepEqual(live.data.rtt.ack,{id:3,accepted:63});
  assert.deepEqual(writes,[Buffer.from(text),Buffer.from(text)]);
  assert.equal(w.producer,true);
});

test("8-channel capture preserves all words across frame boundaries and rejects a delayed set",()=>{
  const {streamWindows}=require("../native/acquisition.cjs");
  const record=Buffer.alloc(40*6);
  for(let row=0;row<6;row++){
    record.writeBigUInt64LE(BigInt(10+row*200),row*40);
    for(let col=0;col<8;col++)record.writeUInt32LE(row*8+col,row*40+8+col*4);
  }
  const config=()=>({rate:5000,count:3,bytes:32,regions:[{length:12},{length:20}]});
  const frames=(w,first,n)=>[...streamWindows({started:first===0,origin:10,first_set:first,
    scope_data:record.subarray(first*40,(first+n)*40).toString("base64"),
    captured_sets:n,probe_cpu_hz:1e6,frame_sets:[n]},w)];
  const w=config();
  assert.deepEqual(frames(w,0,2),[]);
  const data=frames(w,2,4);
  assert.equal(data.length,2);
  assert.deepEqual(data[0].samples[2].values,[[16,17,18],[19,20,21,22,23]]);
  assert.deepEqual(data[1].samples[2].values,[[40,41,42],[43,44,45,46,47]]);
  record.writeBigUInt64LE(1021n,5*40);
  assert.throws(()=>frames(config(),0,6),/deadline/);
});

test("a slow renderer cannot drain a running timed stream, a real halt still yields the port",async()=>{
  let halted=false,stops=0;
  const {live}=fixture(async(name,args)=>{
    assert.equal(name,"periodic_dump");
    if(args.scope_stop){stops++;return {}}
    assert.equal(args.scope_slots,true);
    return {captured_sets:0,probe_cpu_hz:0,scope_data:"",scope_halted:halted};
  });
  Object.assign(live.target,{clock:20,rvSampling:{periodic:true,slots:true,wideSlots:true}});
  Object.assign(live.data.rtt,{address:0x200020,ready:true,streaming:true,up:256,down:64,maxWrite:63,
    upChannel:0,downChannel:0,channels:{up:[{index:0}],down:[{index:0}]}});
  live.adapter.session.phase="running";
  live.window={bytes:32,count:250,rate:5000,continuous:true,regions:[{address:0x20006c,length:32}]};
  const consume=live.consumeStream.bind(live);
  live.consumeStream=async(...args)=>{
    const changed=await consume(...args);
    live.window.nextStatus=Date.now()-500;
    return changed;
  };
  await live.poll();
  assert.equal(live.stopPollDue,false);
  assert.equal(stops,0);
  assert.equal(live.window.producer,true);
  halted=true;
  await live.poll();
  assert.equal(stops,1);
  assert.equal(live.stopPollDue,true);
});
