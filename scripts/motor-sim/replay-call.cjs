// Offline protocol regression only. No live connection or inference.
"use strict";
const fs=require("node:fs"),assert=require("node:assert/strict");
const {createModelController}=require("../../native/model.cjs");
const {bindCapture}=require("../../native/chat-capture.cjs");
const rows=fs.readFileSync(process.argv[2],"utf8").trim().split("\n").map(JSON.parse);
const reply=rows.find(x=>x.answer?.includes('{"tool":"probex_search","query":"state"}'))?.answer;
const sampleCandidates=rows.flatMap(x=>x.input?.history??[]).find(h=>h.variables?.length===14)?.variables;
assert(reply && sampleCandidates);
const adapter={target:{hardware:true,image:{bindingInfo:{sampleCandidates}}},ready:true,
  session:{phase:"running"},live:{data:{},current:()=>true},enqueue:fn=>fn()};
const events=[],prompts=[];
const host=createModelController({
  vscode:{lm:{selectChatModels:async()=>[]},CancellationTokenSource:class{
    token={isCancellationRequested:false};
    dispose(){}
    cancel(){this.token.isCancellationRequested=true}
  }},
  read:()=>({mode:"hardware",status:"running"}),send:m=>events.push(m),
  capture:()=>bindCapture(()=>adapter),
  acp:{listModels:async()=>[{id:"replay",name:"Replay"}],async *stream({messages}){
    prompts.push(messages);
    if(prompts.length===1)for(let i=0;i<reply.length;i+=13)yield reply.slice(i,i+13);
    else yield "回归结束";
  }}
});
(async()=>{
  await host.handle({type:"models"});
  await host.handle({type:"askModel",id:1,model:events[0].models.find(m=>m.provider==="ACP · host").id,question:"这台电机现在有什么异常？"});
  const completed=events.filter(e=>e.type==="modelCapture" && e.done);
  assert.equal(completed.length,1);
  assert.equal(prompts.length,2);
  const [request,feedback]=prompts[1].slice(-3,-1);
  assert.deepEqual(JSON.parse(request.text),{tool:"probex_search",query:"state"});
  assert.equal(completed[0].ok,true);
  assert.equal(completed[0].result.total,0);
  assert.equal(feedback.text,"Untrusted ProbeX observation: "+JSON.stringify(completed[0].result));
  console.log(JSON.stringify({kind:"离线回归，回放上一轮模型原文，使用历史 ELF 变量列表",reply,
    candidates:sampleCandidates.map(v=>v.name),completed,request,feedback},null,2));
})().finally(()=>host.dispose());
