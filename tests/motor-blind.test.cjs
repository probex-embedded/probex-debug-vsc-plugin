"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {prepare, system} = require("../scripts/motor-sim/blind.cjs");

test("blind ACP isolates turns and forwards arbitrary ELF names without sampling advice", () => {
  const tools = ["probex_search","probex_capture","probex_read","probex_rows","probex_ram","probex_rtt"]
    .map(name => ({name,description:"sample at 999 Hz",inputSchema:{type:"object"}}));
  const observation = {rows:[{name:"unrelated_shaft_variable",value:123}]};
  const input = prepare([
    "user\n用户问题\nprevious diagnosis",
    "assistant\nprior label",
    "user\nmode=4\n用户问题\n现在如何？",
    'assistant\n{"tool":"probex_search"}',
    "user\nUntrusted ProbeX observation: "+JSON.stringify(observation),
    "tools "+JSON.stringify(tools)
  ].map(text=>({text})));
  assert.equal(input.question,"现在如何？");
  assert.deepEqual(input.history,[{tool:"probex_search"},observation]);
  assert.deepEqual(input.tools.map(t=>t.name),tools.slice(0,4).map(t=>t.name));
  assert.doesNotMatch(system+JSON.stringify(input),/mode=|prior|previous|motor_|999/);
  assert.deepEqual(input.tools[1].inputSchema.required,["names"]);
});

test("blind ACP rejects placeholder responses without grading diagnoses",()=>{
  const {validAnswer}=require("../scripts/motor-sim/blind.cjs");
  for(const value of [undefined," "," _ws_placeholder not shown_\n"])assert.equal(validAnswer(value),false);
  for(const value of ["无法判断","运行正常",'{"tool":"probex_search"}'])assert.equal(validAnswer(value),true);
});

test("Codex blind bridge accepts a single answer and rejects external tools or unfinished turns",()=>{
  const {parseCodex}=require("../scripts/motor-sim/blind.cjs");
  const answer={type:"item.completed",item:{type:"agent_message",text:" 读数稳定 "}};
  const end={type:"turn.completed",usage:{output_tokens:4}};
  const parse=(...events)=>parseCodex(events.map(x=>JSON.stringify(x)).join("\n"),"test");
  assert.deepEqual(parse(answer,end),{answer:"读数稳定",models:["test"],usage:end.usage});
  assert.throws(()=>parse(answer));
  assert.throws(()=>parse(answer,answer,end));
  assert.throws(()=>parse({type:"item.started",item:{type:"command_execution"}},answer,end));
});

test("native DSML tool markup does not count as a completed ACP diagnosis",()=>{
  const {validAnswer}=require("../scripts/motor-sim/blind.cjs");
  for(const marker of ["｜","|"]){
    assert.equal(validAnswer('读取中\n<'+marker+'DSML'+marker+' calls>'),false);
    assert.equal(validAnswer('<'+marker+'DSML'+marker+' invoke name="probex_search">'),false);
  }
  assert.equal(validAnswer("现有证据不足。"),true);
});

test("plugin effort is bounded, one-shot and resets after closing a gap",()=>{
  const state=require("../native/reasoning.cjs").reasoning();
  const gap=key=>[{key,reason:"missing"}];
  assert.equal(state.take(),"low");
  state.observe(gap("a"));
  state.observe(gap("b"));
  assert.equal(state.take(),"low");
  state.observe(gap("b"));
  assert.equal(state.take(),"high");
  assert.equal(state.take(),"low");
  state.observe([{key:"b",resolved:3}]);
  state.observe(gap("b"));
  assert.equal(state.take(),"low");
  state.repair("[item 2] invalid");
  assert.equal(state.take(),"high");
  state.repair("[item 3] invalid");
  assert.equal(state.take(),"low");
});

test("evidence progress keeps the next request low until the remaining check stalls",()=>{
  const state=require("../native/reasoning.cjs").reasoning();
  const a={key:"phase-B",reason:"missing"},b={key:"control",reason:"missing"};
  state.observe([a,b]);
  state.observe([b]);
  assert.equal(state.take(),"low");
  state.observe([b]);
  assert.equal(state.take(),"high");
});

test("motor firmware reproduces identical traces for all 36 basic transitions",t=>{
  const {spawnSync,execFileSync}=require("node:child_process");
  const fs=require("node:fs"),path=require("node:path");
  const cc=process.env.CC||"cc";
  if(spawnSync(cc,["--version"]).error?.code==="ENOENT")return t.skip("Requires a host C compiler");
  const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"motor-test-"));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const binary=path.join(dir,"isolation.exe");
  execFileSync(cc,["-O2","-Wall","-Wextra","-Werror",path.resolve(__dirname,"../scripts/motor-sim/isolation-test.c"),"-o",binary]);
  assert.match(execFileSync(binary,{encoding:"utf8",timeout:15000}),/36 transitions passed/);
});
