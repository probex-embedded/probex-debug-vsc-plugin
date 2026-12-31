"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {createModelController}=require("../native/model.cjs");

function fixture(t,extras={}) {
  const events=[],requests=[];
  let reads=0,queries=0;
  const model={id:"x",vendor:"test",name:"Test model",
    async sendRequest(messages,options,token){
      requests.push({messages,options,token});
      return {text:(async function*(){yield "第一";yield "段"})()};
    }};
  const vscode={
    lm:{async selectChatModels(){queries++;return [model]}},
    LanguageModelChatMessage:{User:text=>({role:"user",text}),Assistant:text=>({role:"assistant",text})},
    CancellationTokenSource:class {
      token={isCancellationRequested:false};
      cancel(){this.token.isCancellationRequested=true}
      dispose(){this.token.disposed=true}
    }
  };
  const snapshot={mode:"hardware",status:"attached",chip:"HPM5151"};
  const host=createModelController({vscode,read:()=>{reads++;return snapshot},send:m=>events.push(m),...extras});
  t.after(()=>host.dispose());
  return {...host,events,requests,get reads(){return reads},get queries(){return queries},model,vscode,snapshot};
}
const ask={type:"askModel",id:7,question:"分析采样"};

test("仅用户主动触发模型选择或提问时调用 VS Code，流式返回文本且不向模型提供执行工具",async t=>{
  const f=fixture(t);
  assert.equal(f.queries,0);
  await f.handle({type:"models"});
  assert.equal(f.reads,0);
  const {models}=f.events.shift();
  assert.deepEqual(models,[{id:"vscode:test:x",name:"Test model",provider:"test"}]);
  await f.handle({...ask,model:models[0].id,history:[{question:"上次的问题",reply:"上次的回复"}]});
  assert.equal(f.reads,1);
  assert.equal(f.requests.length,1);
  const {messages,options,token}=f.requests[0];
  assert.deepEqual(options,{});
  assert.equal(token.disposed,true);
  assert.deepEqual(messages.map(m=>m.role),["user","assistant","user"]);
  assert.match(messages.at(-1).text,/分析采样/);
  assert.deepEqual(f.events.map(m=>[m.id,m.type,m.text??m.model]),[
    [7,"modelDelta","第一"],[7,"modelDelta","段"],[7,"modelEnd","Test model"]]);
});

test("快照按提交时刻截取，限制源码、RTT 和内存，保留已引用波形并去除本地路径",async t=>{
  const f=fixture(t);
  const rows=Array.from({length:512},(_,i)=>[i*1000,i,i<250?300:400]);
  Object.assign(f.snapshot,{
    elf_path:"/private/home/Demo.elf",elf:"Demo.elf",
    browsing:{file:"/private/home/firmware/main.c",address:"0x800099DE",line:115},
    sourcePreview:{file:"C:\\Private\\App\\main.c",line:115,text:"vTaskDelay(100);"+"z".repeat(5000)},
    instruments:{
      memory:{bytes:[1,2,3,4,...Array(1000).fill(255)],address:1024,time:211},
      rtt:{peek:true,readOffset:0,entries:[{time:201,text:"x".repeat(5000)+"SEGGER_SYSVIEW"}]},
      capture:{id:41,rows:[[0,99999]]},
      cited:{id:10,time:212,channels:["tick","deadline"],rows,stats:{tick:{min:0,max:511}}}
    }
  });
  const result=f.handle({...ask,items:[{text:"/private/home/firmware/main.c:115",windowId:10}]});
  f.snapshot.instruments.cited.id=30;
  await result;
  const body=f.requests[0].messages[0].text;
  assert(body.length<5500);
  assert.match(body,/vTaskDelay\(100\)/);assert.match(body,/SEGGER_SYSVIEW/);
  assert.match(body,/main.c:115/);assert.doesNotMatch(body,/private|firmware|99999/i);
  const data=JSON.parse(body.split("\n").find(s=>s.startsWith("{")));
  assert.equal(data.browsing.line,115);assert.equal(data.current_stop,undefined);
  assert.equal(data.window.id,10);
  assert.deepEqual(data.window.edges[1].first_changes_us_value,[[250000,400]]);
  assert.deepEqual(data.window.last,[511000,511,400]);
  assert.equal(data.memory.first_bytes_hex.length,128);
  assert.equal(data.memory.first_u32_le,0x4030201);
  assert.equal(data.rtt.readOffset,0);
  assert.equal(data.window.rows,undefined);
  assert.equal(f.snapshot.instruments.cited.rows.length,512);
});

test("仅使用所选模型，覆盖无可用模型、权限拒绝、配额和模型下线",async t=>{
  const f=fixture(t);
  await f.handle({...ask,model:"vscode:test:missing"});
  assert.equal(f.requests.length,0);
  assert.match(f.events.pop().error,/不可用/);
  f.vscode.lm.selectChatModels=async()=>[];
  await f.handle({type:"models"});
  assert.match(f.events.pop().error,/尚无可用模型/);
  await f.handle(ask);
  assert.match(f.events.pop().error,/尚无可用模型/);
  for(const [code,pattern] of [["NoPermissions",/授权/],["Blocked",/配额/],["NotFound",/不可用/]]){
    f.vscode.lm.selectChatModels=async()=>{throw {code}};
    await f.handle(ask);
    assert.match(f.events.pop().error,pattern);
  }
});

test("模型上下文超限时按完整轮次丢弃旧对话，单条请求过大时不发送",async t=>{
  const f=fixture(t);
  f.model.maxInputTokens=3;
  f.model.countTokens=async()=>1;
  await f.handle({...ask,history:[{question:"A",reply:"B"},{question:"C",reply:"D"}]});
  assert.deepEqual(f.requests[0].messages.slice(0,-1).map(m=>m.text),["C","D"]);
  f.model.countTokens=async()=>4;
  await f.handle(ask);
  assert.equal(f.requests.length,1);
  assert.match(f.events.at(-1).error,/容量不足/);
});

test("取消和会话切换立刻结束输出，迟到的模型分片不污染新会话",async t=>{
  const f=fixture(t);
  let release;
  const wait=new Promise(r=>release=r);
  let token;
  f.model.sendRequest=async(_input,_options,source)=>{
    token=source;
    return {text:(async function*(){yield "ok";await wait;yield "late"})()};
  };
  const pending=f.handle(ask);
  await new Promise(r=>setImmediate(r));
  await f.handle({type:"cancelModel",id:8});
  assert.equal(token.isCancellationRequested,false);
  await f.handle({type:"cancelModel",id:7});
  assert.equal(token.isCancellationRequested,true);
  assert.equal(f.events.at(-1).cancelled,true);
  release();
  await pending;
  assert.equal(f.events.length,2);
  const other=f.handle({...ask,id:8});
  f.reset();
  await other;
  assert.equal(f.events.length,3);
  assert.equal(f.events.at(-1).id,8);
  assert.equal(f.events.at(-1).cancelled,true);
});

test("ACP 仅在宿主注入且用户选择后可用，与 VS Code 模型共用只读摘要",async t=>{
  let context;
  const f=fixture(t,{acp:{listModels:async()=>[{id:"agent",name:"External"}],
    async *stream(req){context=req;yield "external"}}});
  await f.handle({type:"models"});
  const selected=f.events[0].models.find(m=>m.provider==="ACP · host");
  await f.handle(ask);
  assert.equal(context,undefined);
  await f.handle({...ask,model:selected.id});
  assert.equal(context.model,"agent");
  assert.match(context.messages[0].text,/HPM5151/);
  assert.equal(f.events.at(-2).text,"external");
  assert.equal(f.requests.length,1);
});

test("模型接收寄存器别名与唯一读数，同名变量独立发送",async t=>{
  const f=fixture(t);
  Object.assign(f.snapshot,{status:"paused",pc:"0x200",elf_machine:40,register_abi:"AAPCS32",
    registers:{r0:41},register_aliases:{a1:"r0"},variables:{a1:42}});
  await f.handle({...ask,question:"$a1"});
  const summary=JSON.parse(f.requests[0].messages[0].text.split("\n").find(s=>s.startsWith("{")));
  assert.equal(summary.register_abi,"AAPCS32");
  assert.deepEqual(summary.current_stop.register_aliases,{a1:"r0"});
  assert.equal(summary.current_stop.registers.r0,41);
  assert.equal(summary.current_stop.variables.a1,42);
});

test("提问区分实际停机位置和选中帧，即使选中深层调用者也只发送该帧的局部变量",async t=>{
  const f=fixture(t);
  Object.assign(f.snapshot,{status:"paused",pc:"0x00001234",selected_frame:8,
    stack:Array.from({length:10},(_,level)=>({function:"recurse",pc:"0x00001230",
      file:"/private/project/main.c",locals:[{name:"level",value:String(level)}]}))});
  await f.handle(ask);
  const body=f.requests[0].messages[0].text;
  const {current_stop:s}=JSON.parse(body.split("\n").find(s=>s.startsWith("{")));
  assert.equal(s.pc,"0x00001234");
  assert.equal(s.selected_frame,8);
  assert.deepEqual(s.stack.filter(frame=>frame.locals).map(frame=>frame.level),[8]);
  assert.equal(s.stack.at(-1).locals[0].value,"8");
  assert.doesNotMatch(body,/private\/project/);
});

test("发给 VS Code 模型的现场包括命中证据、次数和最近六条日志",async t=>{
  const f=fixture(t);
  Object.assign(f.snapshot,{status:"paused",pc:"0x200",reason:"数据断点",
    trap_csr:{kind:"interrupt",code:7,source:"saved_csrs"},function_breakpoints:[{name:"tick",address:"0x304"}],
    hit_counts:[3],data_breakpoint:{name:"sensor_count",accessType:"readWrite",
      evidence:{access:{address:65536,write:true,read:false}}},
    logpoints:Array.from({length:7},(_,i)=>({text:"message_"+i}))});
  await f.handle({...ask,model:"vscode:test:x"});
  const text=f.requests[0].messages.at(-1).text;
  assert.match(text,/sensor_count/);
  assert.match(text,/"write":true/);
  assert.match(text,/"hit_counts":\[3\]/);
  assert.match(text,/"trap_csr":\{"kind":"interrupt"/);
  assert.match(text,/"reason":"数据断点"/);
  assert.match(text,/"function_breakpoints":\[\{"name":"tick"/);
  assert.doesNotMatch(text,/message_0/);
  assert.match(text,/message_1/);
  assert.match(text,/message_6/);
  assert.equal(f.reads,1);
});

test("任务、实时变量和外设同时打开时，摘要始终是完整 JSON 并保留提问指定的任务",async t=>{
  const f=fixture(t),n=32;
  const name=i=>"worker_"+String(i).padStart(2,"0");
  const tasks=Array.from({length:n},(_,i)=>({tcb:i*128,name:name(i),priority:i,state:"Blocked",blockReason:"x".repeat(500),
    frames:[{address:0x80001000+i,file:"/private/firmware/thread.c",name:"runTask"+i,line:59}]}));
  const variables=tasks.map(t=>({type:"i32",address:t.tcb}));
  Object.assign(f.snapshot,{load_ranges:[{type:"flash",region:"Nor",start:0,end:2048}],instruments:{
    memory:{address:16,bytes:[1,2,3,4],access:"bus"},
    watch:{variables,rows:tasks.map(t=>({name:t.name,value:t.priority}))},
    rtos:{tasks,label:"FreeRTOS",tickCount:42},
    peripherals:{device:"part",rows:tasks.map(t=>({name:t.name,address:t.tcb,fields:tasks}))},
    rtt:{upChannel:1,downChannel:0,rx:42,tx:0,entries:[{dir:"rx",channel:1,text:"调试日志"}]},
    cited:{id:31,channels:["a"],rows:[[0,-2],[50,0]]}
  }});
  await f.handle({...ask,question:"worker_31 为什么阻塞",items:[{windowId:31,text:"负数"}]});
  const json=f.requests[0].messages.at(-1).text.split("\n").find(s=>s.startsWith("{"));
  const info=JSON.parse(json);
  assert(json.length<=14000);
  assert.equal(info.truncated,true);
  assert(info.rtos.tasks.some(t=>t.name===name(31)));
  assert.equal(info.rtos.count,32);
  assert.equal(info.window.id,31);
  assert.equal(info.memory.access,"bus");
  assert.equal(info.rtt.entries[0].text,"调试日志");
  assert.equal(info.load_ranges[0].type,"flash");
  assert.equal(tasks.length,n);
  assert.equal(tasks[0].name,name(0));
});


test("附加时模型收到板级内存映射和每一段的两个地址，地址 0 保留",async t=>{
  const f=fixture(t);
  Object.assign(f.snapshot,{
    request:"attach",status:"attached",
    memory_map:[{name:"main",type:"ram",start:0,end:1024},{name:"storage",type:"flash",start:4096,end:8192}],
    segment_map:[{index:1,load:4096,run:0,bytes:128},{index:1,run:128,bytes:256}],
    load_ranges:[{type:"flash",region:"storage",start:4096,end:4224}]
  });
  await f.handle({...ask,question:"为什么 RAM 变量在 Flash 里有初值？"});
  const d=JSON.parse(f.requests[0].messages[0].text.split("\n").find(line=>line.startsWith("{")));
  for(const k of ["memory_map","segment_map","load_ranges"])assert.deepEqual(d[k],f.snapshot[k]);
  assert.equal(d.download,undefined);
  assert.equal(d.current_stop,undefined);
});


test("多方 ACP 只有明确选择的一方可以接收快照，重注册不重用旧选择",async t=>{
  const f=fixture(t),asked=[];
  const adapter=name=>({listModels(){return [{id:"default",name:"同名模型"}]},
    async *stream({model}){asked.push(name);yield model}});
  assert.throws(()=>f.registerAcpProvider("bad:provider",adapter("bad")));
  const a=f.registerAcpProvider("bridge.A",adapter("A"));
  assert.throws(()=>f.registerAcpProvider("bridge.A",adapter("B")),/已注册/);
  f.registerAcpProvider("bridge.B",adapter("B"));
  f.registerAcpProvider("offline",{listModels(){throw Error("internal")},stream(){}});
  await f.handle({type:"models"});
  const {models,error}=f.events.at(-1);
  assert.equal(models.length,3);
  assert.match(error,/offline/);
  assert.equal(f.reads,0);
  const model=models.find(m=>m.provider==="ACP · bridge.A").id;
  await f.handle(ask);
  assert.deepEqual(asked,[]);
  await f.handle({...ask,model});
  assert.deepEqual(asked,["A"]);
  a.dispose();
  f.registerAcpProvider("bridge.A",adapter("new"));
  a.dispose();
  await f.handle({...ask,model});
  assert.match(f.events.at(-1).error,/不可用/);
  assert.deepEqual(asked,["A"]);
  assert.equal(f.requests.length,1);
});

test("ACP 取消注册中断输出，迟到的文本不会替换下一次提问",async t=>{
  const f=fixture(t);
  let release,started;
  const wait=new Promise(resolve=>release=resolve);
  const began=new Promise(resolve=>started=resolve);
  const sub=f.registerAcpProvider("bridge",{listModels:()=>[{id:"a",name:"A"}],
    async *stream({token}){started(token);await wait;yield "late"}});
  await f.handle({type:"models"});
  const job=f.handle({...ask,model:f.events.at(-1).models.at(-1).id});
  const token=await began;
  sub.dispose();
  assert.equal(token.isCancellationRequested,true);
  assert.equal(f.events.at(-2).cancelled,true);
  assert.equal(f.events.at(-1).type,"providerRemoved");
  await f.handle({...ask,id:8});
  release();
  await job;
  assert.equal(f.events.at(-1).id,8);
  assert.ok(!f.events.find(m=>m.text==="late"));
});

test("受限模式允许扩展先注册，信任前不发现或调用模型，外部故障不阻塞 VS Code",async t=>{
  const f=fixture(t);
  f.vscode.workspace={isTrusted:false};
  let lists=0;
  f.registerAcpProvider("bridge",{listModels(){lists++;throw Error("offline")},stream(){}});
  await f.handle({type:"models"});
  assert.equal(lists,0);
  await f.handle(ask);
  assert.equal(f.reads,0);
  assert.equal(f.requests.length,0);
  f.vscode.workspace.isTrusted=true;
  await f.handle(ask);
  assert.equal(f.requests.length,1);
  assert.equal(lists,0);
  await f.handle({type:"models"});
  assert.equal(lists,1);
});
