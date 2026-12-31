"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {runCase}=require("../scripts/hil-fixture.cjs");

// No Electron, USB, or background process. Simulate the public VS Code
// termination acknowledgement and track which resources the fixture owns.
for(const mode of ["success","setup","assertion","timeout","interrupt","teardown"]){
  test("HIL 独立环境按顺序结束会话、关闭窗口和清理目录 · "+mode,async t=>{
    let data,scratch;
    const signals=new (require('node:events').EventEmitter)();
    const order=[];
    const init=async ctx=>{
      ({data,scratch}=ctx);
      t.after(()=>fs.rmSync(data,{recursive:true,force:true}));
      const child={pid:100,exitCode:null,signalCode:null};
      ctx.app={process:()=>child,async close(){order.push('close');child.exitCode=0}};
      if(mode==="setup")throw Error("setup failed");
      ctx.stop=async()=>{
        order.push("stop");
        await new Promise(r=>setImmediate(r));
        if(mode==="teardown") throw Error("could not detach");
        order.push("terminated");
        return 1;
      };
    };
    const body=async ctx=>{
      order.push("body");
      assert(fs.existsSync(ctx.scratch));
      if(mode==="assertion")throw Error("assertion failed");
      if(mode==="timeout")return new Promise(()=>{});
      if(mode==="interrupt"){signals.emit("SIGTERM","SIGTERM");return new Promise(()=>{})}
      return n=>{assert.equal(n,1);order.push("verified")};
    };
    const attempt=runCase({name:"unit",project:"mock",signals,timeout:mode==="timeout"?20:5000},body,init);
    if(mode==="success")await attempt;
    else await assert.rejects(attempt,/failed|interrupted/);
    const expected=mode==="setup"?[]:mode==="teardown"?["body","stop"]:["body","stop","terminated"];
    if(mode==="success")expected.push("verified");
    assert.deepEqual(order,[...expected,"close"]);
    assert.deepEqual(signals.eventNames(),[]);
    assert.equal(fs.existsSync(scratch),false);
    const log=fs.readFileSync(data+"/lifecycle.jsonl","utf8").trim().split("\n").map(JSON.parse);
    assert.equal(log.at(-1).phase,mode==="teardown"?"cleanup-error":"clean");
  });
}

test("个人体验窗口在显式结束前保持附加，超过自动测试时限也不清理",async t=>{
  let stopped=false;
  const signals=new (require('node:events').EventEmitter)();
  const data=await runCase({name:"unit",project:"demo",signals,timeout:30,review:true},async ctx=>{
    const review=ctx.waitForReview();
    await new Promise(r=>setTimeout(r,65));
    assert.equal(stopped,false);
    assert(fs.existsSync(ctx.scratch));
    fs.writeFileSync(ctx.data+"/finish","");
    await review;
  },async ctx=>{
    t.after(()=>fs.rmSync(ctx.data,{recursive:true,force:true}));
    ctx.stop=async()=>{stopped=true;return 1};
  });
  assert(stopped);
  const log=fs.readFileSync(data+"/lifecycle.jsonl","utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(log.map(e=>e.phase),["setup","test","interactive","teardown","sessions-ended","clean"]);
});

test("使用者关闭体验窗口后，释放临时目录并跳过已经关闭的控制通道",async t=>{
  let scratch;
  const data=await runCase({name:"unit",project:"demo",review:true},async ctx=>{
    await ctx.waitForReview();
  },async ctx=>{
    scratch=ctx.scratch;
    t.after(()=>fs.rmSync(ctx.data,{recursive:true,force:true}));
    ctx.page={isClosed:()=>true};
    ctx.child={pid:105,exitCode:0,signalCode:null};
    ctx.app={process(){throw Error("Electron handle released")},close(){assert.fail("窗口已退出")}};
    ctx.stop=async()=>assert.fail("已关闭窗口无法响应会话控制");
  });
  assert(!fs.existsSync(scratch));
  const log=fs.readFileSync(data+"/lifecycle.jsonl","utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(log.map(e=>e.phase),["setup","test","interactive","teardown","closed","clean"]);
});
