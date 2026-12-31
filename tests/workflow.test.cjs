// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path");
const {chooseImage,restoreHardware,peerChoices}=require("../native/workflow.cjs");
const {CortexBoard}=require("../native/cortex-swd.cjs");
test("F5 excludes peer images and restores the relative primary path",async()=>{
  const dir=path.dirname(require.resolve("../fixtures/cm4.elf"));
  const folder={name:"workspace",uri:{fsPath:dir}};
  const files=["cm4","cm0plus"].map(n=>({scheme:"file",path:n,fsPath:path.join(dir,n+".elf")}));
  const workspace={findFiles:async()=>[...files],getWorkspaceFolder:()=>folder};
  const config={secondaryCores:[{elf:files[1].fsPath}]};
  assert.equal(await chooseImage({workspace},folder,null,false,config),files[0].fsPath);
  const saved={board:"board",probe:"probe",folder:folder.name,request:"launch",relativeElf:"cm4.elf"};
  assert.equal(restoreHardware(saved,folder).elfPath,files[0].fsPath);
  assert.equal(restoreHardware({...saved,remember:false},folder),undefined);
});
test("reconnect only carries attached peers and no launch controls",()=>{
  const owner={},target={connection:{ap:3},coreId:"cpu",elfPath:"app",request:"launch",initScript:"reset"};
  const adapter={groupOwner:owner,joined:true,target};
  const entries=[{adapter},{adapter:{...adapter,joined:false}},{adapter:{...adapter,groupOwner:{}}}];
  assert.deepEqual(peerChoices(entries,owner),[{ap:3,coreId:"cpu",elf:"app",attach:true,sourceFileMap:undefined}]);
});
test("fault catch releases only owned DEMCR bits",async()=>{
  let value=0x1000401;
  const board={__proto__:CortexBoard.prototype,target:{plan:{isa:"Armv7-M"}},cpuWord:async()=>value,writeWord:async(a,v)=>{assert.equal(a,0xe000edfc);value=v}};
  await board.catchFaults(true);
  assert.equal(value,0x10007f1);
  value|=0x10000;
  await board.catchFaults(false);
  assert.equal(value,0x1010401);
});

test("Switching examples terminates only the task being launched, including during startup",async()=>{
  const {runTask}=require("../native/workflow.cjs");
  const control=new AbortController();
  let end,cancelled=0;
  const execution={terminate(){cancelled++;end({execution})}};
  const tasks={onDidEndTaskProcess:()=>({dispose(){}}),onDidEndTask:f=>{end=f;return {dispose(){}}},
    async executeTask(){control.abort();return execution}};
  await assert.rejects(runTask({tasks},{},control.signal),{name:"AbortError"});
  assert.equal(cancelled,1);
});
