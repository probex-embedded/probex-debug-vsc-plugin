"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {model,answerOf,options,benchPrompt}=require("../native/deepseek-acp.cjs");
test("DeepSeek pins a single CLI receipt to its advertised model",()=>{
  const config=options("high");
  assert.equal(config[0].currentValue,"deepseek-v4.1-flash");
  assert.equal(config[1].currentValue,"high");
  const receipt=(modelUsage,is_error=false)=>JSON.stringify({result:" answer ",modelUsage,is_error});
  assert.equal(answerOf(receipt({[model]:{}})),"answer");
  for(const usage of [undefined,{}, {other:{}},{other:{},[model]:{}}])
    assert.throws(()=>answerOf(receipt(usage)));
  assert.throws(()=>answerOf(receipt({[model]:{}},true)));
});
test("hardware bench forwards current measurements without source, cached data or control log",()=>{
  const specs=["probex_capture","probex_search","probex_rtt","probex_ram"].map(name=>({name}));
  const prompt=["user\nUser question\nprevious","assistant\nprevious answer",
    "user\nsource code and mode=2\n用户问题\n电机怎么样？\n",
    'assistant\n{"tool":"probex_search"}','user\nUntrusted ProbeX observation: {"total":42}',
    "user\nProbeX verification: more evidence","user\ncontract "+JSON.stringify(specs)].map(text=>({text}));
  const forwarded=benchPrompt(prompt);
  assert.equal(forwarded.question,"电机怎么样？");
  assert.deepEqual(forwarded.history,prompt.slice(3,6).map(p=>p.text));
  assert.equal(forwarded.instruction,"user\ncontract "+JSON.stringify(specs.slice(0,2)));
  prompt.at(-1).text="user\nNo tools.";
  assert.equal(benchPrompt(prompt).instruction,"user\nNo tools.");
  assert.throws(()=>benchPrompt(prompt.slice(3)));
});
