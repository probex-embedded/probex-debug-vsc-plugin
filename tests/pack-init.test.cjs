// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {prepare,run}=require("../native/init-script.cjs");
const {transfer}=require("../native/cortex-load.cjs");

test("Launch hooks surround download/reset. Attach ignores scripts",async t=>{
  const events=[];
  const target={request:"launch",connection:{mode:"arm_swd"},plan:{machine:40,memoryMap:[]},stopAddress:4,
    initScript:prepare("setbits32 0x40000000 4 // enable"),
    postResetScript:prepare("write32 0x40000000 0x10")};
  const stage=require("../native/cortex-load.cjs").staging();
  t.after(()=>stage.dispose());
  const flash=[{start:0,end:4,bank:{start:0,end:4,sectors:[[0,4]]}}];
  const board={target,stage,ap:0,selectView:async()=>{},
    download:{loads:[],payload:{ram:[],flash:[{address:0,data:Buffer.of(1)}]},ram:[],flash},
    client:{async call(method,args){
      assert.equal(method,"flash");
      events.push(args.action);
      if(args.action==="read")return {bytes:[255,255,255,255]};
      assert.ok(args.verify);
      assert.deepEqual(require("node:fs").readFileSync(args.file_path),Buffer.of(1,255,255,255));
      return {programmed:true,ap:0};
    }},
    completeAttach:async()=>{},control:async cmd=>{events.push(cmd);return {state:"running"}},
    readPeripheral:async()=>1,writeBytes:async(a,b)=>events.push(b.readUInt32LE()),
    recoverPoints:async()=>events.push("recover"),
    resetAndHalt:async()=>events.push("reset"),runTo:async pc=>({pc}),capture:async o=>o};
  await transfer(board);
  target.request="attach";
  await run(board);
  await run(board,"postResetScript");
  assert.deepEqual(events,["status","halt","recover",5,"read","program","reset",16]);
});

test("Stopped RISC-V RAM uses the existing CPU path",async()=>{
  const ram={type:"ram",start:0x2000,end:0x3000};
  const target={request:"launch",initScript:prepare("clearbits32 0x2000 1"),
    plan:{machine:243,memoryMap:[ram],ramRanges:[ram]}};
  let args;
  await run({target,cpuBytes:async()=>Buffer.from([3,0,0,0]),client:{call:async(cmd,a)=>{
    args=a;return {written_bytes:4,address:a.address};
  }}});
  assert.equal(args.path,"progbuf");
  assert.equal(Buffer.from(args.data_base64,"base64").readUInt32LE(),2);
});
