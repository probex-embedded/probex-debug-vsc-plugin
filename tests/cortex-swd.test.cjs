// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {CortexBoard,apView,registersFrom}=require("../native/cortex-swd.cjs");
const {vectorTable,eraseWindows,layout}=require("../native/cortex-load.cjs");
const {probeAddress}=require("../native/memory-map.cjs");
const {ramBus}=require("../native/signals.cjs");
const cpu=require("../native/cpu-registers.js").forMachine(40);

// Script the ProbeX response boundary. Each case records all requests made by
// the real driver, including teardown. No discovery, USB or ELF is needed.
function session(t,reply,ap=3){
  const calls=[];
  const client={
    async init(){},close(){this.closed=true},
    async call(name,args){
      calls.push({name,...args});
      if(name==="session_open")return {opened:{probe:"PXLITE-TEST",arm_ap:ap,arch:"arm_swd",clock_hz:2e6},swd_ack:1};
      if(name==="session_manage" && args.action==="close")return {};
      return reply(name,args);
    }
  };
  const target={request:"attach",clock:2,probe:{address:"PXLITE-TEST"},connection:{mode:"arm_swd",ap},
    plan:{ap,isa:"Armv8-M Mainline",chip:"part",debugDomain:"disabled",ranges:[],flashBanks:[{ownership:"disabled"}]},
    byAddress:new Map([[0x200,{}],[0x202,{}]])};
  const board=new CortexBoard(target,client);
  t.after(()=>board.disconnect());
  return {board,calls,client};
}

test("SWD 仅附加和释放不访问 CPU、AP 寄存器、内存或断点",async t=>{
  const {board,calls,client}=session(t,()=>assert.fail("unexpected device access"));
  await board.open();
  await Promise.all([board.disconnect(),board.disconnect()]);
  assert.deepEqual(calls,[{name:"session_open",mode:"arm_swd",clock_hz:2e6,probe:"PXLITE-TEST",board:"part",ap:3},
    {name:"session_manage",action:"close"}]);
  assert(client.closed);
});
test("拒绝与所选核不一致的 AP，在打开探针前报告",async t=>{
  const {board,calls}=session(t);
  board.target.plan.ap=1;
  await assert.rejects(board.open(),/SWD/);
  await board.disconnect();
  assert.deepEqual(calls,[]);
});
test("MEM-AP 视图在第一次读取时选择，退出时恢复原 CSW 且每次都使用同一个 AP",async t=>{
  assert.equal(apView(0x10001,0,"non-secure"),0x40000000);
  assert.equal(apView(0x10006,0,"non-secure"),0x20000000);
  assert.equal(apView(0x10008,0xc0000002,"secure"),0x80000002);
  assert.throws(()=>apView(1,0,"secure"),/AP/);
  assert.throws(()=>apView(0x10000,0,"secure"),/MEM-AP/);
  let csw=0x40000042;
  const {board,calls}=session(t,(name,{mode,ops})=>{
    assert.equal(name,"register_batch");assert.equal(mode,"arm_dap");
    return {items:ops.map(({op,ap,ap_not_dp,reg_offset:offset,value})=>{
      assert.equal(ap,3);assert(ap_not_dp);
      if(op==="write"){assert.equal(offset,0);csw=value}
      return {status:"ok",ack:1,ap_index:ap,offset,read:op==="read",value:offset===0xfc?0x10005:csw};
    })};
  });
  await board.open();
  assert.equal(calls.length,1);
  await board.completeAttach();
  await board.completeAttach();
  assert.equal(csw,0x42);
  assert.equal(calls.length,3);
  csw=0x80000051;
  await board.disconnect();
  assert.equal(csw,0xc0000042);
  assert.equal(calls.length,6);
});
test("附加及未声明 Flash 安全域的启动按当前 AP 的执行域与权限选择视图",async t=>{
  for(const [feature,auth,cds,expected,launch] of [
    [0x210,0xff,1,"secure",true],
    [0x210,0xff,1,"secure"],[0x230,0xff,0,"non-secure"],[0x210,0xe3,1],[0x200,0xff,1]]){
    let csw=0x43800052;
    const {board,calls}=session(t,(name,args)=>{
      if(name==="memory_read"){
        const items=args.reads.map(row=>{
          assert.equal(row.ap,3);
          return {...row,status:"ok",value:new Map([[0xe000ed44,feature],[0xe000efb8,auth],[0xe000ee08,cds<<16]]).get(row.address)};
        });
        return {completed:items.length,items};
      }
      return {items:args.ops.map(({op,ap,reg_offset:offset,value})=>{
        if(op==="write")csw=value;
        return {status:"ok",ack:1,ap_index:ap,offset,read:op==="read",value:offset===0xfc?0x84770001:csw};
      })};
    });
    delete board.target.plan.debugDomain;

    board.target.plan.flashBanks=[{start:0,end:4096,ownership:launch?"unknown":"secure"}];
    board.target.plan.ranges=[{type:"flash",start:0,end:1024}];
    await board.open();
    assert.equal(calls.length,1);
    if(launch)board.target.request="launch";
    await board.completeAttach();
    assert.equal(board.protocol.apView,expected);
    assert.equal(csw,expected==="secure"?0x03800052:0x43800052);
    await board.disconnect();
    assert.equal(csw,0x43800052);
  }
});
test("停机扩展寄存器仅读取已授权的安全域，浮点组不改变栈回溯顺序",async t=>{
  const {board}=session(t);
  Object.assign(board.target,{variables:[],sampleVariables:[],ramSize:0});
  board.stoppedWindows=async()=>[];
  board.exact=async addresses=>addresses.map(a=>({
    0xe000ed44:0x210,0xe000efb8:0xc3,0xe000ee08:0,0xe000ef40:0x21
  })[a]);
  const requested=[];
  board.coreBatch=async ops=>{
    requested.push(...ops.map(o=>o.name));
    return Object.fromEntries(ops.map(({name})=>[name,name==="special_ns"?0x02000001:17]));
  };
  const {registers:r}=await board.capture({pc:4},{pc:4});
  assert(!requested.includes("msp_s"));
  assert.equal(r.control_ns,2);
  assert.equal(r.primask_ns,1);
  assert.equal(r.s31,17);
  assert.equal(cpu.group("fpscr"),"fpu");
  assert.equal(cpu.group("s31"),"fpu");
  assert.equal(cpu.floatValue(0x3fc00000),1.5);
  await board.writeRegister("s31",0x3fc00000);
  assert.equal(requested.at(-1),"s31");
  board.control=async action=>{
    assert.equal(action,"status");
    return {observation:{state:"halted",pc:4,stop_id:12}};
  };
  board.registers=async()=>({pc:4});
  assert.equal((await board.capture({stop_id:11})).deviceStop,12);
  assert.equal(cpu.names.length,16);
});

test("SP、LR、PC 依照 DWARF 编号，特殊寄存器按指令集拆分且不虚构读数",()=>{
  const values=Object.fromEntries(cpu.names.map((k,i)=>[k,i]));
  Object.assign(values,{xpsr:0x81000000,msp:12,psp:15,special:0x03018f01});
  const v=registersFrom(values,"Armv7E-M");
  assert.deepEqual([v.sp,v.lr,v.pc,v.xpsr,v.control,v.primask,v.basepri,v.faultmask],[13,14,15,0x81000000,3,1,0x8f,1]);
  for(const isa of ["Armv6-M","Armv8-M Baseline"]){
    const base=registersFrom(values,isa);
    assert(!("basepri" in base || "faultmask" in base));
  }
  for(const r0 of [undefined,null,-1,2**32])assert.throws(()=>registersFrom({...values,r0},"Armv7-M"),/r0/);
});
test("MEM-AP 和 SBA 对同一映射使用各自的地址，变量与内存窗口一致",()=>{
  const region={start:0x2000,end:0x2400,bus:0x8000};
  for(const [machine,expected] of [[40,0x2004],[243,0x8004]]){
    const plan={machine,ramRanges:[region]};
    assert.equal(probeAddress(plan,region,0x2004),expected);
    assert.equal(ramBus(plan,0x2004,4),expected);
    assert.equal(ramBus(plan,0x23fe,4),undefined);
  }
});


test("RAM 启动查找 ELF 中有效的向量表，允许前置头，拒绝歧义和错误的 SP",()=>{
  const start=0x30000,sp=start+0x8000,entry=start+0x208;
  const plan={entry,ramRanges:[{start,end:sp}]};
  const data=Buffer.alloc(1024),loads=[{address:start,data}];
  const sections=[{flags:2,addr:start+256,size:256}];
  data.writeUInt32LE(sp,256);
  data.writeUInt32LE(entry+1,260);
  assert.deepEqual(vectorTable(plan,loads,sections),{vtor:start+256,sp,pc:entry});
  assert.throws(()=>vectorTable(plan,loads,[]),/复位向量/);
  data.copy(data,0,256,264);
  assert.throws(()=>vectorTable(plan,loads,sections),/复位向量/);
  data.writeUInt32LE(sp+4,0);
  data.writeUInt32LE(entry,260);
  assert.throws(()=>vectorTable(plan,loads,sections),/复位向量/);
});
test("Flash 根据分区和可变扇区计算擦写窗口，跨区不合并，无需 RAM 复位向量",()=>{
  const a={name:"A",start:0x10000,end:0x13000,sectors:[[0,0x100],[0x1000,0x800]],loader:"a.flm"};
  const b={name:"B",start:0x13000,end:0x14000,sectors:[[0,0x100]],loader:"b.flm"};
  const spans=[[0x10001,0x10004],[0x10012,0x10024],[0x10fe0,0x11018],[0x12fc0,0x13000],[0x13000,0x13004]];
  const plan={entryLoad:{type:"flash"},flashBanks:[a,b],ranges:spans.map(([start,end])=>({start,end,type:"flash"}))};
  const launch=layout(plan,[],[]);
  assert.deepEqual(launch.flash.map(w=>[w.bank.name,w.start,w.end]),[
    ["A",0x10000,0x10100],["A",0x10f00,0x11800],["A",0x12800,0x13000],["B",0x13000,0x13100]]);
  assert.equal(launch.vector,undefined);
  assert.deepEqual(eraseWindows({ranges:[{type:"ram"}]}),[]);
  for(const flashBanks of [[a],[a,a,b],[{...a,loader:null},b],[{...a,sectors:[[0,0]]},b],[{...a,sectors:[[16,64]]},b]])
    assert.throws(()=>eraseWindows({...plan,flashBanks}),/扇区|擦除范围/);
});


test("DWT 只读取本会话的槽位，仅在同一次停机有唯一命中时归因",async t=>{
  let hits=1,reads=0;
  const {board}=session(t,(name,{path,reads:ops})=>{
    assert.equal(name,"memory_read");assert.equal(path,"exact");
    assert.deepEqual(ops.map(x=>x.address),[0xe0001038,0xe0001058]);
    reads++;
    return {completed:2,items:ops.map((x,i)=>({...x,status:"ok",value:hits&(1<<i)?1<<24:0}))};
  });
  await board.open();
  const points=[{address:0x20004004},{address:0x20004018}];
  for(const [i,p] of points.entries())board.watches.set(p.address,{point:p,slot:1+i*2});
  try{
    const obs={pc:0x202,stop_id:98},snapshot={...obs,ap:3,dfsr:4};
    for(const changed of [{ap:1},{stop_id:97},{dfsr:6},{pc:0x200}])
      assert.equal(await board.matchPoint(obs,{...snapshot,...changed}),undefined);
    assert.equal(reads,0);
    for(hits of [0,1,2,3]){
      const match=await board.matchPoint(obs,snapshot);
      assert.equal(match?.point,hits===1?points[0]:hits===2?points[1]:undefined);
    }
  }finally{board.watches.clear()}
});
test("Compare-and-clear 按 AP 和句柄回收断点，继续和断开相遇时释放本会话的停机",async t=>{
  const {board,calls}=session(t,(name,a)=>{
    assert.equal(a.ap,3);
    const obs={state:a.action==="halt"?"halted":"running",pc:a.action==="halt"?0x202:null};
    if(name==="core_control")return {result:{ap:3,status:"OK",state:obs.state,observation:obs,debug_enabled:a.action!=="status"}};
    if(name==="memory_write"){
      assert.equal(Number(a.address),0xe000edf0);
      assert.equal(Buffer.from(a.data_base64,"base64").readUInt32LE(),0xa05f0000);
      return {address:a.address,written_bytes:4};
    }
    assert.equal(name,"breakpoints");
    if(a.action==="set_bp")return {set:true,ap:3,address:a.address,point_id:31,slot:2};
    assert.equal(a.action,"clear_bp");assert.equal(a.point_id,31);
    return {cleared:true,ap:3,point_id:31,halted:true,dfsr:2,pc:"0x200"};
  });
  await board.open();
  await board.control("status");
  await board.control("halt");
  await board.point(0x200,true);
  await board.control("resume");
  await board.disconnect();
  assert.deepEqual(calls.map(c=>c.action??c.name),["session_open","status","halt","set_bp","resume","clear_bp","resume","memory_write","close"]);
  assert.equal(board.owned.size,0);
});
test("无改写的运行中 Flash 会话无需在释放时额外暂停和恢复",async t=>{
  const {board,calls}=session(t,(name,{action})=>{
    assert.equal(name,"core_control");assert.equal(action,"status");
    return {result:{ap:3,status:"OK",state:"running",observation:{state:"running"},debug_enabled:false}};
  });
  await board.open();
  board.originalState="running";
  board.download={};
  board.resetOnExit=false;
  await board.disconnect();
  assert.deepEqual(calls.map(c=>c.action??c.name),["session_open","status","close"]);
});
test("窄外设的 MEM-AP 访问按原宽度和地址发出单次请求",async t=>{
  const {board,calls}=session(t,(_,a)=>{
    assert.equal(a.reads.length,1);
    return {completed:1,items:[{...a.reads[0],status:"ok",value:a.reads[0].width===1?0x88:0x9889}]};
  });
  await board.open();
  assert.equal(await board.readPeripheral(0x40000001,1),0x88);
  assert.equal(await board.readPeripheral(0x40000002,2),0x9889);
  await assert.rejects(board.readPeripheral(0x40000001,2),/对齐/);
  await assert.rejects(board.readPeripheral(0x40000004,3),/32 位/);
  assert.deepEqual(calls.filter(c=>c.name==="memory_read").flatMap(c=>c.reads),[
    {ap:3,address:0x40000001,width:1},{ap:3,address:0x40000002,width:2}]);
});
test("不完整的外设和 RAM 响应不会作为读数展示",async t=>{
  const {board,calls}=session(t,(_,a)=>a.path==="exact"?
      {completed:1,items:[{...a.reads[0],ap:0,status:"ok",value:12}]}:
      {address:a.address,data:"AA=="});
  await board.open();
  await assert.rejects(board.readPeripheral(0x40000001),/对齐/);
  await assert.rejects(board.readPeripheral(0x40000000),/MEM-AP/);
  await assert.rejects(board.read(0x20000000,4),/不完整/);
  assert.equal(calls.filter(c=>c.name==="memory_read").length,2);
});


// Model the debug registers at the MEM-AP boundary. In particular, a core
// halted before the command is not evidence that it has actually reset.
async function resetFixture(t,{system=true,failedAck=false,heldPin=false,attach=false}={}){
  const DEMCR=0xe000edfc,DHCSR=0xe000edf0,DFSR=0xe000ed30,AIRCR=0xe000ed0c;
  const halted=0x30003,reset=0x2000000,states=[halted];
  const writes=[],resets=[];
  let demcr=0x1000000;
  const {board}=session(t,(name,args)=>{
    assert.equal(name,"core_control");assert.equal(args.ap,3);
    if(args.action==="status")
      return {result:{state:"halted",ap:3,observation:{state:"halted",pc:0x202}}};
    assert.equal(args.action,"reset");
    resets.push(args.reset_kind);
    if(args.reset_kind==="nreset_query")return {result:{nreset_asserted:heldPin}};
    assert.equal(args.reset_kind,"nreset_pulse");
    states.push(reset|halted,halted);
    return {result:{nreset_pulsed:true,nreset_asserted:false}};
  });
  await board.open();
  if(!attach)board.target.request="launch";
  board.selectView=async()=>{};
  board.cpuWord=async a=>{
    if(a===DEMCR)return demcr;
    assert.equal(a,DHCSR);
    return states.shift()??halted;
  };
  board.writeWord=async(a,value)=>{
    if(a===DEMCR){demcr=value;return}
    if(a===DFSR){assert.equal(value,31);return}
    assert.equal(a,AIRCR);assert.equal(demcr,0x1000001);writes.push(value);
    if(system)states.push(reset|halted,1,halted);
    if(failedAck)throw Error("lost reset ACK");
  };
  t.after(()=>{
    assert.deepEqual(writes,[0x05fa0004]);
    assert.equal(demcr,0x1000000);
  });
  return {board,resets};
}

test("软件复位打断 ACK 后从复位状态确认停机，不重复写入也不切换引脚",async t=>{
  const {board,resets}=await resetFixture(t,{failedAck:true});
  await board.resetAndHalt();
  assert.equal(board.protocol.resetMethod,"SYSRESETREQ");
  assert.deepEqual(resets,[]);
});

test("下载时无系统复位迹象，通过探针复位引脚捕获，必须先看到断言和释放",async t=>{
  const {board,resets}=await resetFixture(t,{system:false});
  await board.resetAndHalt();
  assert.deepEqual(resets,["nreset_query","nreset_pulse"]);
  assert.equal(board.protocol.resetMethod,"nRESET");
});

test("外部复位已拉低时保留引脚状态",async t=>{
  const {board,resets}=await resetFixture(t,{system:false,heldPin:true});
  await assert.rejects(board.resetAndHalt(),/仍处于复位/);
  assert.deepEqual(resets,["nreset_query"]);
});

test("附加会话不使用板级复位引脚",async t=>{
  const {board,resets}=await resetFixture(t,{system:false,attach:true});
  await assert.rejects(board.resetAndHalt(),/未检测到系统复位/);
  assert.deepEqual(resets,[]);
});


test("Flash 按算法定义的不同扇区大小跳过未变页，连续修改合成一次下载",()=>{
  const {flashRuns}=require("../native/cortex-load.cjs");
  const bank={name:"Program",start:0x1000,end:0x1c00,sectors:[[0,0x100],[0x400,0x400]],loader:"loader.flm"};
  const plan={flashBanks:[bank],ranges:[{type:"flash",start:0x1101,end:0x1bfe}]};
  const [window]=eraseWindows(plan);
  const bytes=Buffer.alloc(window.end-window.start,0xaa),data=Buffer.from(bytes);
  data[1]=1;
  data[0x200]=2;
  data[0x6ff]=3;
  const runs=flashRuns(window,bytes,data);
  assert.deepEqual(runs.map(({window:w,changed,sectors})=>[w.start,w.end,changed,sectors]),[
    [0x1100,0x1200,true,[0x1100]],[0x1200,0x1300,false,[0x1200]],
    [0x1300,0x1800,true,[0x1300,0x1400]],[0x1800,0x1c00,false,[0x1800]]
  ]);
  assert.deepEqual(Buffer.concat(runs.map(r=>r.data)),data);
  assert(runs.every(r=>!("bytes" in r)));
  assert.deepEqual(flashRuns(window,data,data).map(r=>r.changed),[false]);
  assert.throws(()=>flashRuns(window,bytes.subarray(1),data),/读取不完整/);
});


test("复位下连接只在独占下载时执行，先保持引脚再访问 AP，释放后还原 DEMCR",async t=>{
  const events=[];
  const {board}=session(t,(_name,args)=>{
    if(args.action==="status")return {result:{state:"halted",ap:3,observation:{state:"halted",pc:0x202}}};
    if(args.action==="resume")return {result:{state:"running",ap:3,observation:{state:"running"}}};
    events.push(args.reset_kind);
    return {result:{nreset_asserted:args.reset_kind==="nreset_assert"}};
  });
  await board.open();
  board.target.connectUnderReset=true;
  await assert.rejects(board.connectUnderReset(),/独占探针/);
  board.target.request="launch";
  board.link.ports.set(2,{});
  await assert.rejects(board.connectUnderReset(),/独占探针/);
  board.link.ports.delete(2);
  assert.deepEqual(events,[]);
  board.selectView=async()=>events.push("view");
  board.cpuWord=async address=>address===0xe000edfc?0x01000000:0x02010000;
  board.writeWord=async(address,value)=>events.push([address,value>>>0]);
  const status=await board.connectUnderReset();
  assert.equal(status.state,"halted");
  assert.equal(board.protocol.connectUnderReset,true);
  assert.deepEqual(events,["nreset_query","nreset_assert","view",
    [0xe000edf0,0xa05f0001],[0xe000edfc,0x01000001],"nreset_release","view",[0xe000edfc,0x01000000]]);
  await board.disconnect();
  assert.deepEqual(events.at(-1),[0xe000edf0,0xa05f0000]);
});

test("复位下连接失败也释放引脚，不释放外部已经拉低的引脚",async t=>{
  for(const held of [false,true]){
    const events=[];
    const {board}=session(t,(_name,{reset_kind})=>{
      events.push(reset_kind);
      return {result:{nreset_asserted:held || reset_kind==="nreset_assert"}};
    });
    await board.open();
    board.target.request="launch";
    board.target.connectUnderReset=true;
    board.selectView=async()=>{throw Error("AP unavailable")};
    await assert.rejects(board.connectUnderReset(),held?/仍处于复位/:/AP unavailable/);
    assert.deepEqual(events,held?["nreset_query"]:["nreset_query","nreset_assert","nreset_release"]);
  }
});


test("编辑 BASEPRI 保留同一 AP 的 CONTROL、FAULTMASK 和 PRIMASK",async t=>{
  let special=0x03018001;
  const {board}=session(t,(method,{mode,ap,ops})=>{
    assert.deepEqual([method,mode,ap],["register_batch","arm_core",3]);
    return {items:ops.map(({name,op,value})=>{
      assert.equal(name,"special");
      if(op==="write")special=value;
      return {name,status:"ok",write:op==="write",value:special};
    })};
  });
  await board.open();
  await board.writeRegister("basepri",0x40);
  assert.equal(special,0x03014001);
});

test("部分断点安装失败时仍按会话释放，独立比较器逐项清理",async()=>{
  const seen=[];
  const board=Object.create(CortexBoard.prototype);
  Object.assign(board,{
    runtimePoints:true,ap:3,autoPoints:new Set(),points:new Set([8,10]),
    watches:new Map([[32,{point:{address:32}}]]),
    client:{async call(name,args){seen.push([name,args.action,args.ap]);throw Error("FPB conflict")}},
    async watch(pt,on){seen.push([pt.address,on])},
    async point(addr,on){seen.push([addr,on])}
  });
  await assert.rejects(board.releasePoints(),/FPB conflict/);
  assert.deepEqual(seen,[["breakpoints","release_owned",3],[32,false],[8,false],[10,false]]);
});

test("首次连接遇到复位标志或锁死时 APSEL 和 APv2 保持相同退出行为",async()=>{
  const {transfer,restore}=require("../native/cortex-load.cjs");
  for(const routed of [false,true])for(const flag of ["reset_sticky","lockup"]){
    const calls=[];
    const board=Object.assign(Object.create(CortexBoard.prototype),{
      ap:0,protocol:{},points:new Set(),watches:new Map(),target:{request:"launch",connection:{}},
      connection:routed?{apv2:{base:0x4000}}:{},download:{},completeAttach:async()=>{},
      routedCapabilities:async()=>({}),recoverPoints:async()=>{throw Error("ready for FLM")},
      resetAndHalt:async()=>calls.push("resetAndHalt"),
      client:{call:async(_,args)=>{
        const action=args.action.replace(/^apv2_/,"");
        calls.push(action);
        const core={halted:action==="halt",debug_enabled:false,dhcsr:42,dfsr:0,[flag]:calls.length===1};
        const state=core[flag]?"uncertain":core.halted?"halted":"running";
        const pc=core.halted?42:null;
        return {result:routed?{core,receipt:{status:"Ok",cleanup:"Ok",pc}}:
          {...core,status:"OK",state,observation:{state,pc}}};
      }}
    });
    await assert.rejects(transfer(board),/ready for FLM/);
    board.resetOnExit=true;
    await restore(board);
    assert.equal(board.protocol.initialStatus[0].dhcsr,42);
    assert.deepEqual(calls,["status",...(flag==="reset_sticky"?["status"]:[]),"halt","resetAndHalt","resume"]);
  }
});
