"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {FloatingTools}=require("../native/floating.cjs");

function fixture(){
  const calls=[],layouts=[],panels=[],moved=[];
  const api={window:{tabGroups:{activeTabGroup:{}}},commands:{executeCommand:id=>moved.push(id)}};
  function create(viewType,tab,send){
    const messages=[];
    let closed;
    const panel={tab,send,messages,active:true,revealed:0,
      webview:{postMessage:msg=>messages.push(msg)},
      onDidDispose:cb=>{closed=cb},
      dispose(){this.closed=true;closed()},
      reveal(){this.revealed++}};
    api.window.tabGroups.activeTabGroup.activeTab={input:{viewType:"mainThreadWebview-"+viewType}};
    panels.push(panel);
    return panel;
  }
  const host=new FloatingTools(api,create,msg=>calls.push(msg),msg=>layouts.push(msg));
  const state={type:"state",target:{hardware:true},scene:{generation:1,phase:"running"},instruments:{generation:1}};
  host.observe(state);
  const open=(tab,prefs)=>host.request({type:"floatTool",generation:1,tab,prefs});
  const frame=(generation,id)=>host.observe({type:"instruments",instruments:{generation,capture:{id}}});
  return {host,api,calls,panels,moved,layouts,state,open,frame};
}

test("independent presenters share the latest stream and never request hardware on layout changes",async()=>{
  const {host,calls,panels,moved,layouts,open,frame}=fixture();
  await open("scope",{reference:1});
  await open("rtt");
  await open("scope");
  assert.deepEqual(host.open,["scope","rtt"]);
  assert.equal(panels[0].revealed,1);
  assert.deepEqual(moved,Array(2).fill("workbench.action.moveEditorToNewWindow"));
  frame(1,10);
  for(const panel of panels){
    panel.send({type:"ready"});
    assert.equal(panel.messages[0].floatingTab,panel.tab);
    assert.equal(panel.messages[0].instruments.capture.id,10);
  }
  frame(2,12);
  frame(1,11);
  for(const p of panels)assert.deepEqual(p.messages.map(m=>m.instruments.capture.id),[10,11]);
  panels[1].send({type:"checkpoint",generation:1,prefs:{tx:"unsent"}});
  panels[1].dispose();
  assert.deepEqual(layouts.at(-1),{type:"layout",generation:1,open:["scope"],dock:"rtt",prefs:{tx:"unsent"}});
  panels[0].send({type:"dockTool",generation:1,prefs:{frozen:true}});
  assert.deepEqual(layouts.at(-1).prefs,{reference:1,frozen:true});
  assert.deepEqual(host.open,[]);
  assert.deepEqual(calls,[]);
});

test("discard stale actions, end-of-session callbacks and requests from the wrong tool",async()=>{
  const {host,panels,layouts,calls,state,open}=fixture();
  await open("rtt");
  const old=panels[0];
  old.send({type:"stopSample",generation:1});
  old.send({type:"sendRtt",generation:0});
  old.send({type:"sendRtt",generation:1});
  host.observe({...state,scene:{generation:2}});
  assert(old.closed);
  old.send({type:"sendRtt",generation:2});
  await open("scope");
  assert.equal(panels.length,1);
  assert.deepEqual(calls,[{type:"sendRtt",generation:1}]);
  assert.equal(layouts.length,1);
  host.observe({type:"end"});
  assert.deepEqual(host.open,[]);
});

test("a focus change never moves another editor and main panel can recover the tool",async()=>{
  const {host,api,moved,panels,open}=fixture();
  const create=host.create;
  host.create=(...args)=>{
    const panel=create(...args);
    api.window.tabGroups.activeTabGroup.activeTab={input:{viewType:"unrelated"}};
    return panel;
  };
  const pending=open("scope");
  await host.request({type:"dockTool",tab:"scope",generation:1});
  await pending;
  assert.equal(panels[0].closed,true);
  assert.deepEqual(moved,[]);
});

test("a reloaded scope gets the last 32 matching windows including those received during a move",async()=>{
  const {host,open,frame,panels}=fixture();
  await open("scope",{revision:0});
  const panel=panels[0];
  frame(1,1);
  panel.send({type:"ready"});
  for(let i=2;i<=40;i++)frame(1,i);
  panel.send({type:"ready"});
  const history=panel.messages.at(-1).prefs.frames;
  assert.equal(history.length,32);
  assert.deepEqual([history[0].id,history.at(-1).id],[9,40]);
  host.observe({type:"instruments",instruments:{generation:1,signalRevision:1}});
  panel.send({type:"ready"});
  assert.deepEqual(panel.messages.at(-1).prefs.frames,[]);
});

test("a detached RTT window gets acknowledgements and log changes without the waveform backlog",async()=>{
  const {host,panels,open}=fixture();
  await open("scope");
  await open("rtt");
  const [scope,rtt]=panels;
  for(const panel of panels)panel.send({type:"ready"});
  const publish=(id,ack)=>host.observe({type:"instruments",instruments:{generation:1,stream:true,
    capture:{id},rtt:{rx:7,tx:63,ack,entries:[{time:1,text:"mode=2"}]}}});
  publish(1);
  publish(2);
  assert.equal(scope.messages.at(-1).instruments.capture.id,2);
  assert.deepEqual(scope.messages.at(-1).instruments.rtt.entries,[]);
  assert.equal(rtt.messages.length,2);
  assert.equal(rtt.messages.at(-1).instruments.capture,null);
  publish(3,{id:12,accepted:0});
  assert.equal(rtt.messages.at(-1).instruments.rtt.ack.id,12);
  rtt.send({type:"ready"});
  assert.equal(rtt.messages.at(-1).instruments.capture.id,3);
  assert.equal(rtt.messages.at(-1).instruments.rtt.entries[0].text,"mode=2");
});
