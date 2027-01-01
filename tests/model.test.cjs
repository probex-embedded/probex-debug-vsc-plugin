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
  assert.deepEqual(models,[{id:"vscode:test:x",name:"Test model",provider:"test",tools:false}]);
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

test("Chat passes a fresh MCP measurement to the requesting VS Code model",async t=>{
  const spec={name:"probex_capture"};
  const f=fixture(t,{capture:()=>({spec,async run(input){
    assert.deepEqual(input,{rate:10000,count:64});
    return {id:42,stats:{gate:{frequency_hz:1250}}};
  }})});
  class Text{constructor(value){this.value=value}}
  class Call{callId="one";name=spec.name;input={rate:10000,count:64}}
  class Result{constructor(callId,content){Object.assign(this,{callId,content})}}
  Object.assign(f.vscode,{LanguageModelToolCallPart:Call,LanguageModelTextPart:Text,LanguageModelToolResultPart:Result});
  let calls=0;
  f.model.sendRequest=async(messages,options)=>{
    assert.deepEqual(options.tools,[spec]);
    if(!calls++)return {stream:[new Call()]};
    const [result]=messages.at(-1).text;
    assert.equal(result.callId,"one");
    assert.equal(JSON.parse(result.content[0].value).stats.gate.frequency_hz,1250);
    return {stream:[new Text("1250 Hz")]};
  };
  await f.handle(ask);
  assert.equal(calls,2);
  assert.equal(f.events.at(-2).text,"1250 Hz");
  assert.equal(f.events.at(-1).error,undefined);
});

test("ACP structured capture returns measurement to the same provider",async t=>{
  const prompts=[];
  const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},async run(){return {id:55}}}),
    acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
      prompts.push(messages);
      if(prompts.length===1){
        yield '{"tool":"probex_capture",';
        yield '"rate":10000,"count":256}';
      }else yield "window 55";
    }}});
  await f.handle({type:"models"});
  await f.handle({...ask,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  assert.equal(prompts.length,2);
  assert.match(prompts[1].at(-2).text,/"id":55/);
  assert.equal(f.events.at(-2).text,"window 55");
});

test("ACP iterates with returned evidence and stops after eight tools",async t=>{
  let runs=0,requests=0;
  const f=fixture(t,{capture:()=>({specs:[{name:"probex_search"}],async run(input,token,operation){
    assert.equal(operation,"probex_search");
    return {total:++runs};
  }}),acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
    if(requests)assert(messages.at(-2).text.includes('"total":'+requests));
    yield ++requests<=8?'{"tool":"probex_search","query":"gate"}':"done";
  }}});
  await f.handle({type:"models"});
  await f.handle({...ask,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  assert.equal(runs,8);
  assert.equal(requests,9);
  assert.equal(f.events.at(-2).text,"done");
});

test("Tool detail contains the same result as the model, including failure and retry",async t=>{
  const observations=[];
  const f=fixture(t,{capture:()=>({specs:[{name:"probex_capture"}],async run({rate}){
    if(rate===20000)throw Error("Probe deadline missed");
    return {id:19,rate,hz:rate,count:64,rows:[[0,2],[100,3]],raw:"not for transport"};
  }}),acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
    const previous=messages.at(-2).text;
    if(previous.startsWith("Untrusted ProbeX observation: "))observations.push(JSON.parse(previous.slice(previous.indexOf("{"))));
    if(observations.length<2)yield JSON.stringify({tool:"probex_capture",rate:observations.length?10000:20000,count:64});
    else yield "Window 19";
  }}});
  await f.handle({type:"models"});
  await f.handle({...ask,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  const details=f.events.filter(e=>e.type==="modelCapture"&&e.done);
  assert.deepEqual(details.map(d=>d.ok),[false,true]);
  assert.equal(details[0].result.fresh,false);
  assert.equal(details[1].result.id,19);
  assert.equal(details[1].result.raw,undefined);
  assert.deepEqual(details.map(d=>JSON.parse(d.args).rate),[20000,10000]);
  assert.deepEqual(JSON.parse(JSON.stringify(details.map(d=>d.result))),observations);
});

test("Cancelling a pending tool never feeds the late reply to the model or view",async t=>{
  let resolve,enter,requests=0;
  const started=new Promise(r=>enter=r);
  const f=fixture(t,{capture:()=>({specs:[{name:"probex_capture"}],run(){
    enter();
    return new Promise(r=>resolve=r);
  }}),acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream(){
    requests++;
    yield '{"tool":"probex_capture","rate":10000,"count":64}';
  }}});
  await f.handle({type:"models"});
  const job=f.handle({...ask,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  await started;
  await f.handle({type:"cancelModel",id:ask.id});
  resolve({id:77});
  await job;
  assert.equal(requests,1);
  assert.equal(f.events.filter(m=>m.done).length,0);
  assert.equal(f.events.at(-1).cancelled,true);
});

test("ACP executes a split fenced request in a diagnostic reply once and feeds back canonical history",async t=>{
  const calls=[],prompts=[];
  const f=fixture(t,{capture:()=>({specs:[{name:"probex_search"}],async run(input,token,name){
    calls.push({name,input});
    return {total:0};
  }}),acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
    prompts.push(messages);
    if(prompts.length===1){
      yield "我来检查一下控制状态和电角度。\n\n```js";
      yield 'on\n{"tool":"probex_search","query":"state"}\n';
      yield "```\n\n**目前已有的证据与初步判断**";
    }else yield "无匹配变量";
  }}});
  await f.handle({type:"models"});
  await f.handle({...ask,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  assert.deepEqual(calls,[{name:"probex_search",input:{query:"state"}}]);
  assert.equal(prompts[1].at(-3).text,'{"tool":"probex_search","query":"state"}');
  assert.match(prompts[1].at(-2).text,/"total":0/);
  assert.equal(f.events.at(-2).text,"无匹配变量");
});

test("ACP accepts nested args but rejects examples, ambiguous calls, unavailable tools and mixed raw RAM",()=>{
  const {parseCall}=require("../native/acp-call.cjs");
  const specs=[{name:"probex_search",inputSchema:{properties:{query:{}}}},{name:"probex_ram"}];
  const json='{"tool":"probex_search","query":"state"}';
  for(const key of ["args","arguments"]){
    const reply=JSON.stringify({tool:"probex_search",[key]:{query:"state"}});
    assert.deepEqual(parseCall("我来检查。\n"+reply,specs),JSON.parse(json));
    assert.deepEqual(parseCall("```json\r\n"+reply+"\r\n```",specs),JSON.parse(json));
  }
  for(const text of ["我来举例\n"+json,"我来检查，请不要执行\n"+json,"> "+json,
    "我来检查\n"+json+"\n"+json,"我来检查\n"+json.slice(0,-1),
    "我来检查\n"+json.replace("search","ram"),json.replace("search","rtt"),
    '{"tool":"probex_search","args":{},"query":"x"}','{"tool":"probex_search","args":{"tool":"probex_ram"}}',
    "我来检查\n"+json+" ".repeat(17000)])assert.equal(parseCall(text,specs),undefined);
});

test("ACP receives measured shaft order and the same cross-checks shown in Chat",async t=>{
  const {statistics}=require("../native/acquisition.cjs");
  const rows=Array.from({length:360},(_,i)=>[i*1000,1500,i%120<60?0:10]);
  const channels=["shaft_rpm","pulse"];
  const stats=Object.fromEntries(channels.map((n,i)=>[n,statistics(rows,i+1,"i32")]));
  let observed;
  const f=fixture(t,{capture:()=>({specs:[{name:"probex_capture"}],async run(){return {id:1,valid:true,rows,channels,stats}}}),
    acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
      if(messages.length===2){
        assert.match(messages[0].text,/independent evidence/);
        yield '{"tool":"probex_capture","names":["shaft_rpm","pulse"]}';
      }else{
        observed=JSON.parse(messages.at(-2).text.split("observation: ")[1]);
        yield "done";
      }
    }}});
  await f.handle({type:"models"});
  await f.handle({...ask,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  assert.deepEqual(observed.coverage,[{id:1,channels}]);
  assert.equal(observed.evidence.periods[0].revolutionsPerCycle,3);
  assert.deepEqual(f.events.find(e=>e.type==="modelCapture" && e.done).result.evidence,observed.evidence);
});

const motorQuestion={...ask,question:"这台电机现在有什么异常？"};
const liveFrame=(id=5)=>({id,valid:true,channels:["motor_rpm"],stats:{},rows:[[0,1500],[1000,1500]]});
const candidate=(id=5,test="constant")=>JSON.stringify({claims:[{id,signal:"motor_rpm",test}]});

test("ACP rejects a wrong window, accepts a new capture and never streams rejected text",async t=>{
  let step=0,frame=5;
  const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},async run(){return liveFrame(frame++)}}),
    acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
      step++;
      if(step===3)assert.match(messages.at(-2).text,/Unknown window/);
      yield [null,'{"tool":"probex_capture"}',candidate(77),'{"tool":"probex_capture"}',candidate(6)][step];
    }}});
  await f.handle({type:"models"});
  await f.handle({...motorQuestion,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  assert.equal(step,4);
  const deltas=f.events.filter(m=>m.type==="modelDelta");
  assert.equal(deltas.length,1);
  assert.match(deltas[0].text,/窗口 #6/);
  assert.doesNotMatch(deltas[0].text,/77|claims/);
});

test("VS Code motor drafts are buffered, rechecked and bounded",async t=>{
  const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},async run(){return liveFrame()}})});
  class Text{constructor(value){this.value=value}}
  class Call{callId="a";name="probex_capture";input={}}
  class Result{}
  Object.assign(f.vscode,{LanguageModelToolCallPart:Call,LanguageModelTextPart:Text,LanguageModelToolResultPart:Result});
  let calls=0;
  f.model.sendRequest=async()=>({stream:++calls===1?[new Text("泄漏"),new Call()]:[new Text(candidate(5,"zero"))]});
  await f.handle(motorQuestion);
  assert.equal(calls,4);
  assert.deepEqual(f.events.filter(m=>m.type==="modelDelta").map(m=>m.text),[require("../native/claim-check.cjs").insufficient]);
});

test("ACP retains verified facts across failed local edits and provider outages",async t=>{
  for(const outage of [false,true]){
    let step=0;
    const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},async run(){return liveFrame()}}),
      acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
        if(++step===1){yield '{"tool":"probex_capture"}';return}
        if(step===2){yield JSON.stringify({claims:[...JSON.parse(candidate()).claims,...JSON.parse(candidate(77)).claims]});return}
        assert.match(messages.at(-2).text,/Already verified 1/);
        if(outage)throw Error("offline");
        yield candidate(77);
      }}});
    await f.handle({type:"models"});
    await f.handle({...motorQuestion,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
    assert.equal(step,outage?3:4);
    const deltas=f.events.filter(m=>m.type==="modelDelta");
    assert.equal(deltas.length,1);
    assert.match(deltas[0].text,/1500 rpm/);
    assert.doesNotMatch(deltas[0].text,/77|claims/);
    if(outage)assert.match(deltas[0].text,/中断/);
  }
});

test("ACP rechecks a failed evidence repair and accepts only a coherent supplemental capture",async t=>{
  const observations=[],repairs=[];
  const signals=["motor_rpm","motor_tach_edges","speed_loop_enabled","speed_loop_feedback_rpm","motor_iq_cmd_ma"];
  const names=[signals.slice(0,1),signals.slice(1),signals];
  const draft=JSON.stringify({claims:[{id:1,signal:"motor_rpm",test:"periodic"}]});
  const fixed=JSON.stringify({claims:[{id:1,signal:"motor_rpm",test:"zero"}]});
  let calls=0;
  const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},async run({names:channels}){
    return {id:++calls,valid:true,channels,stats:{},rows:[0,1000].map(time=>[time,...channels.map(n=>n==="speed_loop_enabled"?1:0)])};
  }}),acp:{listModels:async()=>[{id:"agent",name:"External"}],async *stream({messages}){
    const prev=messages.at(-2).text;
    if(prev.startsWith("Untrusted ProbeX observation: ")){
      observations.push(JSON.parse(prev.slice(prev.indexOf("{"))));
      yield observations.length===1?draft:fixed;
    }else{
      if(prev.startsWith("ProbeX verification:"))repairs.push(prev);
      yield JSON.stringify({tool:"probex_capture",names:names[calls]});
    }
  }}});
  await f.handle({type:"models"});
  await f.handle({...motorQuestion,model:f.events[0].models.find(m=>m.provider==="ACP · host").id});
  assert.equal(repairs.length,2);
  assert.match(repairs[1],/Zero speed needs/);
  const motion=observations.map(o=>o.evidenceReview.find(c=>c.key==="motion"));
  assert.deepEqual(motion.map(c=>c.resolved),[undefined,undefined,3]);
  assert.match(f.events.at(-2).text,/零速与脉冲 已由窗口 #3/);
});

test("VS Code motor reasoning is opt-in by provider key and switches only for a rejected draft",async t=>{
  for(const [enabled,key,expected] of [[true,"effort",["low","low","high"]],[true,"",[]],[false,"effort",[]]]){
    const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},async run(){return liveFrame()}})});
    class Text{constructor(value){this.value=value}}
    class Call{callId="a";name="probex_capture";input={}}
    class Result{}
    Object.assign(f.vscode,{LanguageModelToolCallPart:Call,LanguageModelTextPart:Text,LanguageModelToolResultPart:Result,
      workspace:{getConfiguration:()=>({get:k=>k==="adaptiveReasoning"?enabled:key})}});
    const options=[];
    f.model.sendRequest=async(messages,opts)=>{
      options.push(opts);
      return {stream:options.length===1?[new Call()]:[new Text(candidate(options.length===2?77:5))]};
    };
    await f.handle(motorQuestion);
    assert.equal(options.length,3);
    assert.deepEqual(options.flatMap(o=>o.modelOptions?[o.modelOptions.effort]:[]),expected);
    assert.match(f.events.at(-2).text,/1500 rpm/);
  }
});

test("ACP effort follows current evidence, never the previous question or device text",async t=>{
  const efforts=[];
  let n=0;
  const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},async run(){
    return {...liveFrame(++n),rows:[[0,0],[1000,0]]};
  }}),acp:{listModels:()=>[{id:"effort",name:"Effort"}],async *stream({effort,messages}){
    efforts.push(effort);
    const i=messages.filter(m=>m.role==="assistant").length;
    yield i<2?'{"tool":"probex_capture"}':candidate(n,"zero");
  }}});
  await f.handle({type:"models"});
  const model=f.events[0].models.find(m=>m.provider==="ACP · host").id;
  for(let i=0;i<2;i++){
    efforts.length=0;
    await f.handle({...motorQuestion,model});
    assert.deepEqual(efforts.slice(0,3),["low","low","high"]);
    assert(efforts.filter(e=>e==="high").length<=2);
  }
});

function statusFrame(id=5,rpm=1500){
  const channels=["motor_rpm","motor_ref_rpm","motor_ia_ma","motor_ib_ma","motor_ic_ma"];
  const rows=Array.from({length:128},(_,i)=>[i*1000,rpm,rpm,i,2*i,-3*i]);
  return {id,valid:true,channels,rows,stats:Object.fromEntries(channels.map((n,i)=>[n,require("../native/acquisition.cjs").statistics(rows,i+1,"i32")]))};
}
test("early close requires steady corroborated motion and phases; no short, stale or conflicting series",()=>{
  const {inspect,canConclude}=require("../native/claim-check.cjs");
  const ready=(...frames)=>canConclude(new Map(frames.map(f=>[f.id,inspect(f)])));
  const full=statusFrame();
  assert(ready(full));
  assert(!ready({...full,rows:full.rows.slice(0,64)}));
  assert(!ready(liveFrame()));
  assert(!ready(statusFrame(1,0)));
  assert(!ready(full,statusFrame(6,900)));
  assert(!ready({...full,rows:full.rows.map(([t,r,ref,a,b,c])=>[t,r,ref,a,0,c])}));
});

test("overviews close tools but verify the model, while specific questions and disabled optimization keep tools",async t=>{
  for(const [question,enabled,close] of [[motorQuestion.question,true,true],["请诊断电机异常并复测",true,false],[motorQuestion.question,false,false]]){
    const inputs=[];
    const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},run:async()=>statusFrame()}),
      acp:{listModels:()=>[{id:"a",name:"test"}],async *stream({messages}){
        inputs.push(messages);
        yield inputs.length===1?'{"tool":"probex_capture"}':candidate(inputs.length===2?99:5);
      }}});
    f.vscode.workspace={getConfiguration:()=>({get:key=>key==="earlyMotorConclusion"?enabled:true})};
    await f.handle({type:"models"});
    const model=f.events[0].models.find(m=>m.provider==="ACP · host").id;
    await f.handle({...motorQuestion,question,model});
    assert.equal(inputs.length,3);
    for(const m of inputs.slice(1))assert.equal(m.at(-1).text.includes('"name":"probex_capture"'),!close);
    const summary=JSON.parse(inputs[1].at(-2).text.split("observation: ")[1]);
    assert.equal(!!summary.conclusion,close);
    assert.equal(!!summary.edges,!close);
    assert(f.events.find(e=>e.type==="modelCapture"&&e.done).result.edges);
    assert.match(f.events.at(-2).text,/1500 rpm/);
    assert.doesNotMatch(f.events.at(-2).text,/#99/);
  }
});

test("VS Code stops offering tools only after complete evidence",async t=>{
  const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},run:async()=>statusFrame()})});
  class Text{constructor(value){this.value=value}}
  class Call{callId="a";name="probex_capture";input={}}
  class Result{}
  Object.assign(f.vscode,{LanguageModelToolCallPart:Call,LanguageModelTextPart:Text,LanguageModelToolResultPart:Result});
  const requests=[];
  f.model.sendRequest=async(messages,opts)=>{
    requests.push(opts);
    return {stream:requests.length===1?[new Call()]:[new Text(candidate())]};
  };
  await f.handle(motorQuestion);
  assert.deepEqual(requests.map(o=>!!o.tools),[true,false]);
  assert.match(f.events.at(-2).text,/1500 rpm/);
});

test("VS Code automatic selection filters previous turns by the resolved vendor and model",async t=>{
  const f=fixture(t);
  const history=[{question:"private",reply:"other model",resolvedId:"vscode:old:x"},
    {question:"same",reply:"same model",resolvedId:"vscode:test:x"}];
  await f.handle({...ask,model:"",history});
  assert.equal(f.events.at(-1).resolvedId,"vscode:test:x");
  const sent=f.requests[0].messages.map(m=>m.text).join("");
  assert.match(sent,/same model/);assert.doesNotMatch(sent,/other model/);
  f.model.vendor="new";
  await f.handle({...ask,model:"",history});
  assert.equal(f.requests[1].messages.length,1);
  assert.equal(f.events.at(-1).resolvedId,"vscode:new:x");
});

test("native auto prefers tools, keeps provider order on ties and never sends to ACP on failure",async t=>{
  const f=fixture(t);
  Object.assign(f.vscode,{LanguageModelToolCallPart:class{},LanguageModelTextPart:class{},LanguageModelToolResultPart:class{}});
  const model=(id,tools)=>({...f.model,id,capabilities:{supportsToolCalling:tools}});
  const plain=model("plain",false), capable=model("capable",true);
  f.vscode.lm.selectChatModels=async()=>[plain,f.model,capable,model("second",true)];
  let external=0;
  f.registerAcpProvider("another",{listModels(){external++;return [{id:"x",name:"ACP"}]},async *stream(){external++;yield "agent"}});
  await f.handle({type:"models"});
  assert.deepEqual(f.events.at(-1).models.map(m=>m.id),["vscode:test:capable","vscode:test:second","vscode:test:x","vscode:test:plain","acp:another:1:x"]);
  await f.handle({...ask,model:""});
  assert.equal(f.events.at(-1).resolvedId,"vscode:test:capable");
  await f.handle({...ask,model:"vscode:test:plain"});
  assert.equal(f.events.at(-1).resolvedId,"vscode:test:plain");
  capable.sendRequest=async()=>{throw {code:"NoPermissions"}};
  await f.handle(ask);
  assert.match(f.events.at(-1).error,/授权/);
  f.vscode.lm.selectChatModels=async()=>[];
  await f.handle(ask);
  assert.match(f.events.at(-1).error,/尚无可用模型/);
  assert.equal(external,1);
  assert.equal(f.requests.length,2);
});

test("a text-only model explains why live motor acquisition is unavailable",async t=>{
  const f=fixture(t,{capture:()=>({spec:{name:"probex_capture"},run:assert.fail})});
  f.model.capabilities={supportsToolCalling:false};
  await f.handle(motorQuestion);
  assert.match(f.events.at(-1).error,/无法调用采集工具/);
  assert.equal(f.requests.length,0);
});
