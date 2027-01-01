"use strict";
const assert=require("node:assert/strict");
const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
const {prepareHardwareTarget}=require("../native/targets.cjs");
const {bindCapture}=require("../native/chat-capture.cjs");
const [probe,elf,board="hpm6e00evk",query="buf_size",repeat="1"]=process.argv.slice(2);
const rounds=Number(repeat);
assert(Number.isInteger(rounds) && rounds>=1 && rounds<=1000);
assert(probe && elf,"Pass probe serial, ELF and board");
let adapter;
async function run(){
  const target=await prepareHardwareTarget({request:"attach",board,probe,elfPath:require("node:path").resolve(elf)},null,7);
  adapter=new HardwareAdapter({EventEmitter:class{fire(){}},window:{showErrorMessage:console.error}},target,()=>{});
  for(const cmd of ["initialize","attach","configurationDone"])await adapter.request(cmd,{},()=>{});
  assert.equal(adapter.session.phase,"attached");
  const code=[...target.byAddress.values()].filter(i=>i.file && i.bytesHex && i.line);
  let matched=0;
  for(let k=1;k<=4;k++){
    const i=code[Math.floor(code.length*k/5)];
    assert(i);
    const bytes=Buffer.from(i.bytesHex.replaceAll(" ",""),"hex");
    const read=await adapter.readMemory({memoryReference:i.address,count:bytes.length});
    if(Buffer.from(read.data,"base64").equals(bytes))matched++;
  }
  console.log({probe,elf,matched});
  assert.equal(matched,4,"ELF code spot check failed");
  const client=adapter.board.client;
  // Deterministic model double, real adapter, USB transport and MCP replies.
  const {createModelController}=require("../native/model.cjs");
  const {chatContext}=require("../native/chat.cjs");
  class Text{constructor(value){this.value=value}}
  class Call{constructor(name,input){Object.assign(this,{name,input,callId:String(step)})}}
  class Result{constructor(callId,content){Object.assign(this,{callId,content})}}
  let step=0,names,first,second;
  const events=[];
  const model={name:"HIL",vendor:"local",id:"test",async sendRequest(input,{tools}){
    assert.equal(adapter.board.client,client);
    assert.equal(adapter.session.phase,"attached");
    const call=(name,args)=>{
      assert(tools.some(t=>t.name===name));
      return {stream:[new Call(name,args)]};
    };
    const result=step?JSON.parse(input.at(-1)[0].content[0].value):null;
    if(result?.error)throw Error(result.error);
    switch(++step){
      case 1:return call("probex_search",{query});
      case 2:
        names=result.variables.filter(v=>!v.haltOnly).map(v=>v.name).slice(0,2);
        assert(names.length);
        if(rounds===1)console.log({names});
        return call("probex_read",{names});
      case 3:
        assert(result.valid && result.rows.every(row=>row.value!=null));
        if(rounds===1)console.log(result.rows.map(({name,value,access})=>({name,value,access})));
        return call("probex_capture",{names,count:64});
      case 4:
        first=result;
        assert.equal(first.count,64);
        if(rounds===1)console.log(first.id,first.hz,first.first,first.last);
        return call("probex_capture",{names:names.slice(0,1),count:first.count*2,rate:first.rate});
      case 5:
        second=result;
        assert.equal(second.count,128);
        assert(second.id>first.id);
        assert.equal(second.columns.length,2);
        if(rounds===1)console.log(second.id,second.hz,second.first,second.last);
        return call("probex_rows",{id:first.id,offset:62});
      case 6:
        assert.deepEqual(result.rows.at(-1),first.last);
        return call("probex_ram",{address:Number(second.addresses[0]),length:4});
      case 7:
        assert.equal(result.bytes.length,4);
        return {stream:[new Text("Verified two windows")]};
    }
  }};
  const vscode={LanguageModelChatMessage:{User:v=>v,Assistant:v=>v},LanguageModelTextPart:Text,
    LanguageModelToolCallPart:Call,LanguageModelToolResultPart:Result,
    CancellationTokenSource:class{token={};dispose(){}},lm:{selectChatModels:async()=>[model]}};
  const host=createModelController({vscode,read:()=>chatContext(adapter),capture:()=>bindCapture(()=>adapter),send:m=>events.push(m)});
  try{
    const start=Date.now();
    let lastId=0;
    for(let id=1;id<=rounds;id++){
      step=0;
      events.length=0;
      await host.handle({type:"askModel",id,question:"Measure "+query});
      assert.equal(events.at(-1).error,undefined,"Failed at round "+id+" step "+step);
      assert.equal(events.at(-2).text,"Verified two windows");
      assert(first.id>lastId && second.id===first.id+1);
      assert.equal(events.filter(e=>e.done && e.ok).length,6);
      assert(adapter.live.recent.length<=32);
      lastId=second.id;
    }
    console.log("PASS",{rounds,windows:lastId,samples:adapter.live.data.protocol.samples,
      tools:rounds*6,retained:adapter.live.recent.length,elapsedMs:Date.now()-start});
  }finally{host.dispose()}
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>adapter?.end());
