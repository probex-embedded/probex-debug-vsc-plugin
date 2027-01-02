"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),vm=require("node:vm");

test("Launching again reopens native Debug and ProbeX without resetting Peripherals",async()=>{
  const calls=[],settings=new Map();
  let open="openOnFirstSessionStart";
  const vscode={window:{registerWebviewViewProvider:()=>({})},workspace:{getConfiguration:()=>({get:()=>open})},
    commands:{executeCommand:async name=>calls.push(name)}};
  const {createRequire}=require("node:module");
  const file=require.resolve("../native/views.cjs");
  const local=createRequire(file),mod={};
  vm.runInNewContext(fs.readFileSync(file,"utf8"),{module:mod,require:id=>id==="vscode"?vscode:local(id)});
  const views=new mod.exports.Views({subscriptions:[],
    workspaceState:{get:k=>settings.get(k),update:(k,v)=>settings.set(k,v)}});
  await views.showSession("variables");
  assert.ok(calls.includes("probex.registers.focus"));
  assert.ok(calls.indexOf("probex.registers.focus")<calls.indexOf("probex.assistant.focus"));
  await views.showSession("variables");
  views.peripherals={visible:true};
  await views.showSession("variables");
  assert.equal(calls.filter(c=>c==="workbench.view.debug").length,2);
  assert.equal(calls.filter(c=>c==="probex.peripheralRegisters.focus").length,2);
  assert.equal(calls.filter(c=>c==="probex.instruments.focus").length,3);
  calls.length=0;open="neverOpen";
  await views.showSession("variables");
  assert(!calls.includes("workbench.view.debug"));
});

test("First stop renders captured variables without requiring live channels or a previous stop",()=>{
  const elements=new Map([["#panel-content .mw",{classList:{contains:name=>name==="mw-stop"}}]]);
  const data={variables:[{name:"counter",address:0x20000000,type:"u32"}],sampleVariables:[],watch:{variables:[]}};
  const ui={window:{},current:{stop:1,variables:{counter:7}},activeTarget:{},previous:null,
    state:{instruments:data},scalarFormat:require("../native/scalar-format.js"),
    document:{querySelector:()=>null},assistant:{address:n=>"0x"+n.toString(16)},
    pxText:x=>x,icon:()=>"",esc:String,$:id=>{
      if(id==="#varChanges"||id==="#mw-rate")return null;
      if(!elements.has(id))elements.set(id,{});
      return elements.get(id);
    }};
  vm.runInNewContext(fs.readFileSync(require.resolve("../native/monitor-tools.js"),"utf8"),ui);
  const tools=ui.window.monitorTools;
  tools.select("stop");
  assert.match(tools.render("watch",data),/id="varRows"/);
  tools.mount(data);
  assert.match(elements.get("#varRows").innerHTML,/counter.*?>7<.*?0x20000000/s);
});
