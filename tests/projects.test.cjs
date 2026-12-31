// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createProjects}=require("../native/projects.cjs");
const {searchTargets}=require("../native/catalog.cjs");

test("Dynamic F5 follows the current project, including Cortex-M without SDK Explorer",async t=>{
  const folder={name:"app"};
  const context={subscriptions:[]};
  const vscode={Disposable:class{constructor(fn){this.dispose=fn}},
    extensions:{getExtension:()=>undefined},workspace:{isTrusted:true,onDidGrantWorkspaceTrust:()=>({dispose(){}})}};
  let selected,notify,displayed,builds=0;
  const projects=createProjects(vscode,context,()=>{displayed=projects.active(folder)?.project});
  const provider=projects.registerProjectProvider({
    id:"example",name:"Example",onDidChange(fn){notify=fn},
    getProject:f=>f===folder?selected:undefined,
    build(){builds++},
    getArtifacts:()=>[require.resolve("../fixtures/hpm5151.elf"),require.resolve("../fixtures/cm4.elf")]
  });
  t.after(()=>{provider.dispose();for(const d of context.subscriptions)d.dispose()});
  selected={source:"example",board:"hpm5100evk",buildType:"Debug"};
  notify();
  assert.deepEqual(await projects.configurations(undefined),[]);
  const [config]=await projects.configurations(folder);
  const run=()=>projects.resolve(folder,{...config,probe:"offline"});
  assert.equal((await run()).elf,require.resolve("../fixtures/hpm5151.elf"));
  selected={source:"other",board:searchTargets("MCXN947").rows[0].id,buildType:"Release"};
  notify();
  assert.equal(displayed,selected);
  const result=await run();
  assert.equal(result.elf,require.resolve("../fixtures/cm4.elf"));
  assert.equal(result.buildConfiguration,"Release");
  await projects.resolve(folder,{...config,request:"attach",probe:"offline"});
  assert.equal(builds,2);
});

test("Late SDK activation after workspace trust registers once and reuses connection settings",async t=>{
  let trust,changed,enabled=false,activations=0;
  const state=new Map();
  const context={subscriptions:[],workspaceState:{get:k=>state.get(k),update:(k,v)=>state.set(k,v)}};
  const folder={uri:{scheme:"file",fsPath:process.cwd()}};
  const sdk={workspace:{path:process.cwd()},selection:{sampleId:1,board:"hpm5100evk",memory:"ram",buildType:"Debug"},
    samples:[{id:1,directory:"a"}],boards:[{name:"hpm5100evk"}]};
  const ext={isActive:true,activate:()=>{activations++;return {getState:()=>sdk,onDidChangeSelection:()=>({dispose(){}})}}};
  const vscode={Disposable:class{constructor(fn){this.dispose=fn}},Uri:{file:f=>f},
    workspace:{workspaceFolders:[folder],getWorkspaceFolder:()=>folder,isTrusted:false,onDidGrantWorkspaceTrust:f=>{trust=f;return {dispose(){}}}},
    extensions:{getExtension:()=>enabled?ext:undefined,onDidChange:f=>{changed=f;return {dispose(){}}}}};
  const projects=createProjects(vscode,context,()=>{});
  t.after(()=>context.subscriptions.forEach(d=>d.dispose()));
  vscode.workspace.isTrusted=true;trust();
  assert.deepEqual(await projects.configurations(folder),[]);
  enabled=true;changed();changed();
  const [config]=await projects.configurations(folder);
  assert.equal(activations,1);
  const {provider}=projects.active(folder);
  provider.build=()=>[require.resolve("../fixtures/hpm5151.elf")];
  const resolve=()=>projects.resolve(folder,{...config,probe:"test"});
  await projects.remember(await resolve(),{hardware:true,probe:{address:"test"},connection:{transport:"jtag"},clock:12});
  sdk.samples[0].directory="b";
  const next=await resolve();
  assert.equal(next.clockMHz,12);
  assert.equal(next.debugInterface,"jtag");
  assert.equal((await projects.resolve(folder,{...config,probe:"other"})).clockMHz,undefined);
});

test("Restart follows the rebuilt executable and never launches a staged selection",async t=>{
  const folder={uri:new URL("file:///sdk")},values=new Map();
  const context={subscriptions:[],workspaceState:{get:key=>values.get(key),update:(k,v)=>values.set(k,v)}};
  const vscode={Disposable:class{constructor(fn){this.dispose=fn}},CancellationError:class extends Error{},
    extensions:{getExtension:()=>undefined},workspace:{isTrusted:true,onDidGrantWorkspaceTrust:()=>({dispose(){}})}};
  const projects=createProjects(vscode,context,()=>{});
  let notify,builds=0;
  const p={source:"a",board:"hpm5100evk",memory:"ram",buildType:"Debug"};
  const provider={name:"SDK",id:"sdk",getProject:()=>p,onDidChange:f=>{notify=f},
    build:()=>[require.resolve("../fixtures/hpm5151.elf")],getArtifacts:()=>[]};
  const registration=projects.registerProjectProvider(provider);
  t.after(()=>{registration.dispose();for(const d of context.subscriptions)d.dispose()});
  const [config]=await projects.configurations(folder);
  const first=await projects.resolve(folder,{...config,probe:"test"});
  await projects.remember(first,{hardware:true,probe:{address:"test"}},folder);
  assert.deepEqual(await projects.preferred(folder),config);
  provider.build=()=>{builds++;return [first.elf]};
  const second=await projects.resolve(folder,{...first,elfPath:"old.elf"},true);
  assert.equal(second.elfPath,first.elf);
  p.memory="flash_xip";
  await assert.rejects(projects.resolve(folder,first,true));
  assert.equal(builds,1);
  provider.build=async(project,signal)=>{
    p.source="other";notify();
    assert.equal(signal.aborted,true);
    return [first.elf];
  };
  await assert.rejects(projects.resolve(folder,{...config,probe:"test"}),vscode.CancellationError);
});

test("Explorer settings override old CMake definitions and RTT restores channels by name",()=>{
  const {configureArgs}=require("../native/hpm-sdk.cjs");
  assert.deepEqual(configureArgs(["-D","BOARD:STRING=old","-DHPM_BUILD_TYPE=ram","-D","OTHER=1","-Wdev"]),["-D","OTHER=1","-Wdev"]);
  const {choose}=require("../native/rtt.cjs");
  const list=[{index:0,name:"console"},{index:2,name:"log"}];
  assert.equal(choose(list,undefined,{name:"log",index:1}),list[1]);
  assert.equal(choose(list,1,{name:"log",index:1}),undefined);
});
