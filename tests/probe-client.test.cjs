"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {PassThrough}=require("node:stream");
const {ProbeClient}=require("../native/hardware.cjs");

// The fake child owns in-memory pipes only. No runtime executable or USB.
function setup(t,isa,expectAndes="0") {
  const sent=[];
  const child=new EventEmitter();
  const streams=["stdin","stdout","stderr"].map(key=>child[key]=new PassThrough());
  child.stdin.on("data",line=>sent.push(JSON.parse(line.toString())));
  const client=new ProbeClient(null,"virtual-runtime",[],true,(_exe,args,options)=>{
    assert.equal(options.env.PROBEX_PASSIVE_ATTACH,"1");
    assert.equal(options.env.PROBEX_RV32_XANDES,expectAndes);
    assert.equal(args[args.indexOf("--allow-flash-range")+1],"none");
    return child;
  },isa);
  const reply=value=>child.stdout.write(JSON.stringify(value)+"\n");
  t.after(()=>{
    client.close();
    child.emit("close",0);
    for(const pipe of streams)pipe.destroy();
  });
  return {client,child,sent,reply};
}

test("ProbeClient 关联乱序回复，忽略无对应请求的通知，隔离单条错误",async t=>{
  const {client,sent,reply}=setup(t);
  const opening=client.init();
  reply({id:sent[0].id,result:{}});
  await opening;
  assert.deepEqual(sent.map(r=>r.method),["initialize","notifications/initialized"]);
  const first=client.call("session_open",{probe:"PXOB-A"});
  const second=client.call("probe_discover",{action:"list"});
  reply(null);
  reply({method:"notifications/progress"});
  reply({id:sent[3].id,result:{structuredContent:{probes:[]}}});
  reply({id:sent[2].id,result:{isError:true,content:[{text:"interface is busy"}]}});
  await assert.rejects(first,/PXOB-A.*其他进程/);
  assert.deepEqual(await second,{probes:[]});
  assert.equal(client.pending.size,0);
  const invalid=client.call("session_open");
  reply({id:sent.at(-1).id,result:null});
  await assert.rejects(invalid,/缺少结构化响应/);
});

for(const fault of ["stdout","stdin","stderr","close","end"]) {
  test("ProbeClient 中断清理待处理请求，拒绝继续写入 · "+fault,async t=>{
    const {client,child,sent}=setup(t);
    const requests=[client.call("memory_read"),client.call("register_dump")];
    const disconnected=Promise.allSettled(requests);
    if(fault==="close")child.emit("close",1);
    else if(fault==="end")child.stdout.end();
    else child[fault].emit("error",Error("USB disconnected"));
    for(const item of await disconnected){
      assert.equal(item.status,"rejected");
      assert.match(item.reason.message,/已退出|已关闭|USB disconnected/);
    }
    client.close();
    await assert.rejects(client.call("core_control",{action:"reset"}),/已退出|已关闭|USB disconnected/);
    assert.equal(client.pending.size,0);
    assert.equal(sent.length,2);
  });
}

test("Flash 多扇区操作可超过一分钟，等待后端的写入回执",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {client,sent,reply}=setup(t);
  const updates=[];
  const operation=client.call("flash",{action:"program"},value=>updates.push(value));
  t.mock.timers.tick(50000);
  reply({method:"notifications/progress",params:{progressToken:sent[0].params._meta.progressToken,progress:25,total:100}});
  assert.deepEqual(updates,[0.25]);
  t.mock.timers.tick(50000);
  reply({id:sent[0].id,result:{structuredContent:{programmed_bytes:4096}}});
  assert.equal((await operation).programmed_bytes,4096);
  assert.equal(sent.length,1);
});

test("ProbeClient 普通请求超时后禁止追加 Flash 写入，并回收卡住的子进程",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {client,child,sent,reply}=setup(t);
  child.pid=12345;
  let killed=0;
  child.kill=()=>{killed++};
  const operation=client.call("memory_read");
  t.mock.timers.tick(9999);
  assert.equal(client.pending.size,1);
  t.mock.timers.tick(1);
  await assert.rejects(operation,/响应超时/);
  reply({id:sent[0].id,result:{structuredContent:{programmed_bytes:4096}}});
  await assert.rejects(client.call("flash",{action:"program"}),/响应超时/);
  assert.equal(sent.length,1);
  assert.equal(child.stdin.writableEnded,true);
  t.mock.timers.tick(2000);
  assert.equal(killed,1);
});

test("ProbeClient 使用结构化错误区分局部读错与会话消失，掉线后禁止追加操作",async t=>{
  const {client,sent,reply}=setup(t);
  for(const code of ["memory_access_fault","session_not_found"]){
    const read=client.call("memory_read");
    reply({id:sent.at(-1).id,result:{isError:true,structuredContent:{error:{code,message:"读取失败"}}}});
    await assert.rejects(read,{code,message:"memory_read · 读取失败"});
  }
  await assert.rejects(client.call("core_control",{action:"halt"}),{code:"session_not_found"});
  assert.equal(sent.length,2);
  assert.equal(client.pending.size,0);
});

test("仅在所选 ELF 的指令集包含 XAndes 时启用自定义访存指令",t=>{
  setup(t,"RV32IMC + XAndes","1");
  setup(t,"RV32IMAC");
});

test("运行时空闲退出也通知会话，连续管道异常只通知一次，正常退出可提前解除订阅",t=>{
  const {client,child,sent}=setup(t);
  const errors=[];
  const dispose=client.onDisconnect(()=>assert.fail("removed listener"));
  client.onDisconnect(err=>errors.push(err.message));
  dispose();
  child.emit("close",2);
  child.stdout.emit("error",Error("late"));
  client.close();
  assert.equal(errors.length,1);
  assert.match(errors[0],/已退出/);
  assert.deepEqual(sent,[]);
});

test("Flash 停滞只取消对应请求，后端无响应时释放会话，不重放",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {client,sent,reply}=setup(t);
  const pending=client.call("flash",{action:"program"});
  t.mock.timers.tick(55000);
  reply({method:"notifications/progress",params:{progressToken:sent[0].id+1,progress:1}});
  t.mock.timers.tick(5000);
  assert.equal(sent[1].method,"notifications/cancelled");
  assert.equal(sent[1].params.requestId,sent[0].id);
  t.mock.timers.tick(10000);
  await assert.rejects(pending,/响应超时/);
  assert.equal(sent.length,2);
});
