// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {CortexBoard}=require("../native/cortex-swd.cjs");
const {canShareSwd}=require("../native/swd-link.cjs");

function target(ap) {
  return {driver:"cortex-swd",request:"attach",clock:2,board:"board",coreId:"core"+ap,
    probe:{address:"PX-test"},connection:{mode:"arm_swd",ap},plan:{chip:"chip",ap,isa:"Armv7-M"}};
}
function setup(t,answer){
  const calls=[];
  let pending=0;
  const client={
    requests:{},init:async()=>{},close(){this.closed=true},
    async call(name,args){
      calls.push({name,...args});
      try{
        assert.equal(++pending,1);
        await new Promise(resolve=>setImmediate(resolve));
        if(name==="session_open")return {opened:{arch:args.mode,arm_ap:args.ap,probe:args.probe,clock_hz:args.clock_hz},swd_ack:1};
        if(name==="session_manage")return {};
        return answer(name,args);
      }finally{pending--}
    }
  };
  const first=new CortexBoard(target(7),client);
  t.after(()=>first.disconnect());
  const other=()=>{
    const board=new CortexBoard(target(0),undefined,first.link);
    t.after(()=>board.disconnect());
    return board;
  };
  return {first,other,calls,client};
}
test("Launch 可共享给其他 AP 的 Attach，反向或重复下载不允许",()=>{
  const owner={...target(3),request:"launch"},peer=target(6);
  assert.equal(canShareSwd(owner,peer),true);
  assert.equal(canShareSwd(peer,owner),false);
  assert.equal(canShareSwd(owner,{...peer,request:"launch"}),false);
  assert.equal(canShareSwd(owner,target(3)),false);
});
test("多个 AP 共用 SWD，不重复打开 USB，先退出的会话不影响另一个 AP",async t=>{
  const {first,other,calls,client}=setup(t,(_,a)=>a.ap);
  await first.open();
  const second=other();
  await second.open();
  assert.equal(calls.length,1);
  assert.equal(calls[0].ap,7);
  assert.deepEqual({...first.protocol.requests},{session_open:1});
  assert.deepEqual({...second.protocol.requests},{});
  assert.deepEqual(await Promise.all([first.client.call("rtt",{action:"scan"}),
    second.client.call("periodic_dump"),second.client.call("rtt",{action:"channels"})]),[7,0,0]);
  await first.disconnect();
  assert(!client.closed);
  await assert.rejects(first.client.call("rtt",{action:"read"}));
  assert.equal(await second.client.call("rtt",{action:"read"}),0);
  await Promise.all([second.disconnect(),second.disconnect()]);
  assert(client.closed);
  assert.deepEqual(calls.map(c=>c.name),["session_open","rtt","periodic_dump","rtt","rtt","session_manage"]);
});
test("双核附加拒绝同一 AP、换板、换探针、变频和混入下载，不影响已连接的核",async t=>{
  const {first,other,calls}=setup(t,()=>assert.fail());
  assert.throws(other);
  await first.open();
  const second=other();
  await second.open();
  assert.throws(other);
  for(const change of [{board:"other"},{probe:{address:"other"}},{clock:5},{request:"launch"},
      {driver:"riscv-jtag"},{coreId:"core7"},{connection:{mode:"arm_swd",ap:7}}]){
    assert.equal(canShareSwd(target(7),{...target(0),...change}),false);
  }
  await assert.rejects(second.client.call("register_batch",{mode:"arm_dap",ops:[{ap:7}]}));
  await assert.rejects(first.client.call("memory_read",{path:"exact",reads:[{ap:0}]}));
  await assert.rejects(first.client.call("core_control",{ap:0,action:"halt"}));
  await second.disconnect();
  assert.equal(calls.length,1);
});
test("单个 AP 操作失败不阻塞队列，两个核并发退出只关闭一次",async t=>{
  const {first,other,calls}=setup(t,(_,a)=>{
    if(a.ap===7)throw Error("unavailable");
    return {completed:1,items:[{...a.reads[0],status:"ok",value:123}]};
  });
  await first.open();
  const second=other();
  await second.open();
  await Promise.all([assert.rejects(first.client.call("rtt",{action:"read"})),second.readPeripheral(4).then(n=>assert.equal(n,123))]);
  await Promise.all([first.disconnect(),second.disconnect()]);
  assert.equal(calls.filter(c=>c.name==="session_manage").length,1);
});

test("APv2 JTAG keeps the selected DP, SELECT1 and full MEM-AP address",async()=>{
  const t=target(3);
  t.connection={mode:"arm_jtag",transport:"jtag",ap:3,apv2:{base:0x100003000}};
  t.plan.dfp="example.pack";
  const batches=[];
  const client={init:async()=>{},close(){},async call(name,args){
    if(name==="session_open"){
      assert.equal(args.mode,"arm_jtag");
      assert.equal(args.dfp,t.plan.dfp);
      assert.equal(args.ap,3);
      return {opened:{arch:args.mode,arm_ap:3,probe:args.probe,clock_hz:args.clock_hz},idcode:"0x12345679"};
    }
    if(name==="session_manage")return {};
    assert.equal(name,"register_batch");
    batches.push(args.ops);
    return {items:args.ops.map(op=>({status:"ok",ack:1,ap:op.ap_not_dp,offset:op.reg_offset,
      read:op.op==="read",value:op.reg_offset===0?40:0x1234}))};
  }};
  const board=new CortexBoard(t,client);
  try{
    await board.open();
    assert.deepEqual(await board.dap([[0xfc]]),[0x1234]);
    assert.deepEqual(batches[1].map(op=>[op.reg_offset,op.value]),[[8,5],[4,1],[8,0x3df0],[12,undefined],[12,undefined],[8,0]]);
  }finally{await board.disconnect()}
});
