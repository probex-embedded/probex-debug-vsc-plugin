"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {registerChat}=require("../native/chat.cjs");
function fixture(){
  const calls=[],tools=new Map(),workspace={isTrusted:true};
  const vscode={workspace,lm:{registerTool:(name,impl)=>tools.set(name,impl)},
    LanguageModelToolResult:class{constructor(content){this.content=content}},
    LanguageModelTextPart:class{constructor(value){this.value=value}}};
  const bound={session:"board:1:running:0",async run(args,token,op){
    calls.push([op,args]);
    if(op==="probex_search")return {variables:[{name:"rpm"}]};
    if(op==="probex_read")return {rows:[{name:"rpm",value:123}]};
    return {id:31,rate:5000,valid:true,channels:["rpm"],rows:[[0,123],[200,124]],raw:"not for chat"};
  }};
  registerChat(vscode,{subscriptions:[]},()=>({cached:true}),()=>bound);
  assert.deepEqual([...tools.keys()],require("../package.json").contributes.languageModelTools.map(t=>t.name));
  return {calls,bound,workspace,async invoke(input,token={}){
    const result=await tools.get("probex_live").invoke({input},token);
    return result && JSON.parse(result.content[0].value);
  }};
}
test("main Chat can search, read and acquire a bounded live summary from one stop",async()=>{
  const {invoke,calls}=fixture();
  const {session,variables}=await invoke({action:"search",query:"rp"});
  const names=variables.map(v=>v.name);
  assert.equal((await invoke({action:"read",session,names})).rows[0].value,123);
  const frame=await invoke({action:"capture",session,names,count:64});
  assert.equal(frame.id,31);assert.equal(frame.rate,5000);
  assert.equal(frame.source,"periodic_dump");
  assert.deepEqual(frame.last,[200,124]);
  assert(!frame.rows&&!frame.raw);
  assert.deepEqual(calls,[["probex_search",{query:"rp"}],["probex_read",{names}],["probex_capture",{names,count:64}]]);
});
test("main Chat rejects stale sessions, unrestricted commands, untrusted workspaces and cancelled calls",async()=>{
  const {invoke,bound,workspace,calls}=fixture();
  const session=bound.session,names=["rpm"];
  for(const action of ["ram","rtt","write","reset","read","capture"])
    assert.equal((await invoke({action,names})).fresh,false);
  assert.equal((await invoke({action:"capture",session})).fresh,false);
  bound.session="board:1:paused:1";
  assert.equal((await invoke({action:"read",session,names})).fresh,false);
  assert.equal(await invoke({action:"search"},{isCancellationRequested:true}),undefined);
  workspace.isTrusted=false;
  assert.equal(await invoke({action:"search"}),undefined);
  assert.equal(calls.length,0);
});

test("main Chat retains verified items, rejects false observations and seals a corrected report",async()=>{
  const {invoke}=fixture();
  const {session}=await invoke({action:"search"});
  const capture={action:"capture",session,names:["rpm"]};
  const claim={id:31,signal:"rpm",test:"range"};
  const check=claims=>invoke({action:"verify",session,claims});
  assert.match((await check([claim])).error,/fresh waveform/);
  await invoke(capture);
  assert.match((await invoke(capture)).error,/new valid/);
  const first=await check([claim,{...claim,test:"constant"},{...claim,id:99}]);
  assert.deepEqual(first.accepted,[claim]);
  assert.deepEqual(first.rejected.map(r=>r.index),[2,3]);
  assert(!first.passed&&!first.closed);
  const corrected=await check([{...claim,test:"varying"}]);
  assert(corrected.passed&&corrected.closed);
  assert.equal(corrected.accepted.length,2);
  assert.match(corrected.report,/123 至 124/);
  assert.match((await invoke(capture)).error,/Report complete/);
  const again=await check([claim]);
  assert(again.passed);
  assert.deepEqual(again.accepted,corrected.accepted);
  assert.equal((await check([claim])).fresh,false);
});

test("main Chat never borrows windows across searches, cancellation or changed stops",async()=>{
  const {invoke,bound}=fixture();
  const a=await invoke({action:"search"}),b=await invoke({action:"search"});
  assert.notEqual(a.session,b.session);
  const capture=session=>invoke({action:"capture",session,names:["rpm"]});
  const verify=session=>invoke({action:"verify",session,claims:[{id:31,signal:"rpm",test:"range"}]});
  await capture(a.session);
  assert.match((await verify(b.session)).error,/fresh waveform/);
  assert.equal((await invoke({action:"search",session:a.session,offset:24})).session,a.session);
  const run=bound.run;
  bound.run=async(...args)=>{bound.session="board:1:paused:2";return run(...args)};
  assert.match((await capture(b.session)).error,/changed/);
  assert.equal((await verify(a.session)).fresh,false);
  assert.equal((await verify(b.session)).fresh,false);
});

test("main Chat separates parallel symbol searches from measurement and checks every capture",async()=>{
  const {invoke}=fixture();
  const {session}=await invoke({action:"search"});
  const queries=await Promise.all(Array.from({length:9},(_,offset)=>invoke({action:"search",session,offset})));
  assert(queries.every(q=>q.variables[0].name==="rpm"));
  const names=["rpm"];
  const read=await invoke({action:"read",session,names});
  assert.equal(read.verified,false);
  assert.match(read.next,/capture and verify/);
  assert.match((await invoke({action:"capture",session,names})).checkedObservations,/窗口 #31.*123 至 124/);
});

test("main Chat requires a fresh co-sampled window to resolve missing phase evidence",async()=>{
  const {invoke,bound}=fixture();
  const {session}=await invoke({action:"search"});
  let id=0;
  bound.run=async({names})=>({id:++id,valid:true,stats:{},channels:names,
    rows:[1,2,3,4].map(v=>[1000*v,...names.map((_,i)=>v*[1,2,-3][i])])});
  const names=["motor_ia_ma","motor_ib_ma","motor_ic_ma"];
  const acquire=names=>invoke({action:"capture",session,names});
  const check=id=>invoke({action:"verify",session,claims:[{id,signal:names[0],test:"range"}]});
  await acquire(names.slice(0,1));
  const first=await check(1);
  assert(!first.passed&&!first.closed);
  assert.deepEqual(first.gaps[0].requiredTogether,names);
  const split=await acquire(names.slice(1));
  assert(split.evidenceReview.some(c=>c.reason));
  const joint=await acquire(names);
  const final=await check(joint.id);
  assert(final.passed,JSON.stringify(final));
  assert.deepEqual(final.accepted.map(c=>c.id),[1,3]);
  assert.match(final.report,/三相电流同窗覆盖 已由窗口 #3/);
});

test("main Chat keeps a malformed request separate from evidence and evicts old runs",async()=>{
  const {invoke}=fixture();
  const {session}=await invoke({action:"search"});
  const names=["rpm"];
  await invoke({action:"capture",session,names});
  const claim={id:31,signal:"rpm",test:"range"};
  const verify=claims=>invoke({action:"verify",session,claims});
  assert.match((await verify(undefined)).error,/1 to 12/);
  assert.match((await verify(Array(13).fill(claim))).error,/1 to 12/);
  assert((await verify([claim])).passed);
  for(let i=0;i<8;i++)await invoke({action:"search"});
  assert.equal((await verify([claim])).fresh,false);
});

test("cancelled or invalid captures cannot enter the main Chat evidence set",async()=>{
  const {invoke,bound}=fixture();
  const {session}=await invoke({action:"search"});
  const capture={action:"capture",session,names:["rpm"]};
  const run=bound.run;
  bound.run=async(args,token,op)=>{
    const result=await run(args,token,op);
    if(token.cancel)token.isCancellationRequested=true;
    if(token.invalid)result.late=true;
    return result;
  };
  assert.equal(await invoke(capture,{cancel:true}),undefined);
  assert.equal((await invoke(capture,{invalid:true})).fresh,false);
  const check=()=>invoke({action:"verify",session,claims:[{id:31,signal:"rpm",test:"range"}]});
  assert.match((await check()).error,/No fresh/);
  await invoke(capture);
  assert((await check()).passed);
});

test("closed Chat report keeps each standstill fact in its source window and omits cross-phase speculation",async()=>{
  const {invoke,bound}=fixture();
  const {session}=await invoke({action:"search"});
  let id=0;
  bound.run=async({names})=>({id:++id,valid:true,stats:{},channels:names,rows:[0,1,2].map(i=>
    id===1?[i*1000,1500,0,150+i,-3500-i,3350]:[i*1000,0,21,1,0,4200])});
  for(const names of [["motor_ref_rpm","motor_rpm","motor_ia_ma","motor_ib_ma","motor_ic_ma"],
    ["motor_rpm","motor_tach_edges","speed_loop_enabled","speed_loop_feedback_rpm","motor_iq_cmd_ma"]])
    await invoke({action:"capture",session,names});
  const check=claims=>invoke({action:"verify",session,claims});
  const initial=await check([{id:1,signal:"motor_rpm",test:"zero"},
    {id:1,signal:"motor_ia_ma",other:"motor_ib_ma",test:"different"}]);
  assert(!initial.closed);
  assert.equal(initial.rejected[0].index,2);
  const final=await check([{id:2,signal:"motor_tach_edges",test:"constant"}]);
  assert(final.passed&&final.closed);
  assert.equal(final.accepted.length,2);
  assert(!final.details);
  const [first,second]=final.report.split("\n\n");
  assert.match(first,/窗口 #1.*目标转速 1500/);
  assert.doesNotMatch(first,/静止时/);
  assert.doesNotMatch(first,/测速计数|速度环|4200/);
  assert.match(second,/窗口 #2.*测速计数不变.*速度环.*4200/);
  assert.doesNotMatch(second,/1500|目标转速/);
  assert.doesNotMatch(final.report,/RMS|不平衡|A 相|缺相|偏置/);
  assert.match(final.next,/exact text of report/);
});
