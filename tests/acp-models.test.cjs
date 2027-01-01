"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {provider}=require("../native/acp.cjs");
const {createModelController}=require("../native/model.cjs");
function setup(t,mode){
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),"probex-acp-")),trace=path.join(folder,"trace");
  // On Windows the exiting agent can briefly retain its working directory.
  t.after(()=>fs.promises.rm(folder,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const adapter=provider([process.execPath,require.resolve("../scripts/lm-fixture/stdio.cjs"),mode,trace],folder);
  const messages=[],vscode={workspace:{isTrusted:true},CancellationTokenSource:class{
    token={onCancellationRequested:()=>({dispose(){}})};
    cancel(){this.token.isCancellationRequested=true}
    dispose(){}
  }};
  const c=createModelController({vscode,send:m=>messages.push(m),read:()=>({chip:"HPM5151"})});
  c.registerAcpProvider("stdio",adapter);
  t.after(()=>c.dispose());
  const history=[{question:"other",reply:"other reply",resolvedId:"fast"},{question:"same",reply:"same reply",resolvedId:"deep"}];
  return {adapter,vscode,messages,ask:model=>c.handle({type:"askModel",id:1,model,question:"test",history}),
    async list(queryStdio){await c.handle({type:"models",queryStdio});return messages.at(-1)?.models},
    calls:()=>fs.existsSync(trace)?fs.readFileSync(trace,"utf8").trim().split("\n").map(JSON.parse):[]};
}
test("stdio menu is passive, explicit query sends no prompt, chosen model is confirmed before history",async t=>{
  const f=setup(t,"ok");
  assert.equal((await f.list()).length,1);
  assert.equal(f.messages[0].canQuery,true);
  assert.deepEqual(f.calls(),[]);
  const models=await f.list(true);
  assert.deepEqual(f.calls().map(c=>c.method),["initialize","session/new"]);
  assert.deepEqual(models.slice(1).map(m=>m.name),["Fixture Fast","Fixture Deep"]);
  await f.ask(models[2].id);
  const sent=f.calls();
  assert.equal(sent.at(-2).params.value,"deep");
  const input=sent.at(-1).params.prompt.map(p=>p.text).join("");
  assert.match(input,/same reply/);assert.doesNotMatch(input,/other reply/);
  assert.equal(f.messages.at(-1).resolvedId,"deep");
  assert.equal(f.messages.at(-1).model,"Fixture Deep");
  assert.match(f.messages.at(-2).text,/fixture · deep/);
  await f.ask(models[0].id);
  assert.equal(f.messages.at(-1).resolvedId,"fast");
  assert.equal(f.messages.at(-1).model,"Fixture Fast");
});
test("unknown ACP model is labeled, history stays private, untrusted query never launches",async t=>{
  const f=setup(t,"opaque");
  f.vscode.workspace.isTrusted=false;
  await f.list(true);assert.deepEqual(f.calls(),[]);
  f.vscode.workspace.isTrusted=true;
  const models=await f.list(true);
  assert.equal(models.length,1);
  await f.ask(models[0].id);
  assert.equal(f.messages.at(-1).unreported,true);
  assert.equal(f.calls().at(-1).params.prompt.length,1);
});
test("refused ACP model and model drift after changing reasoning never receive the prompt",async t=>{
  for(const mode of ["refuse","drift"]){
    const f=setup(t,mode);
    const models=await f.list(true);
    if(mode==="refuse"){
      await f.ask(models[2].id);
      assert.match(f.messages.at(-1).error,/未确认/);
    }else{
      const request={model:"pick:deep",messages:[],effort:"high",token:new f.vscode.CancellationTokenSource().token};
      await assert.rejects(f.adapter.stream(request).next(),{code:"AcpModel"});
    }
    assert(!f.calls().some(c=>c.method==="session/prompt"));
  }
});
