// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {typedCatalog,selectSignals,layout,sampleLayout,channelPlan,valueText}=require("../native/signals.cjs");
const {configureWatch,observe}=require("../native/live-watch.cjs");
const {requestWindow,waveform,crossings}=require("../native/acquisition.cjs");
const {csv,vcd}=require("../native/exports.cjs");

function example(){
  const start=0x200000;
  const plan={ramRanges:[{start,end:start+0x8000,bus:0xf0000000}]};
  const dwarfVariables=[
    ["imu",0,8,"struct","Sensor"],["arr",32,128,"array","uint16_t[64]",{kind:"uint",stride:2,count:64}],
    ["scale",8,8,"float","double"],["count",16,4,"int","int32_t"],["alias",0,4,"uint","uint32_t"],
    ["ptr",20,4,"pointer","uint32_t *"],["_SEGGER_RTT",256,72,"struct","RTT"]
  ].map(([name,offset,byteSize,scalarKind,typeName,array])=>({name,address:start+offset,byteSize,scalarKind,typeName,array,scope:"global"}));
  const dwarfTypes={
    Sensor:{byteSize:8,fields:[{name:"sub",kind:"struct",structTypeName:"Sub",byteSize:4,offset:0},
      {name:"gain",kind:"float",typeName:"float",byteSize:4,offset:4}]},
    Sub:{byteSize:4,fields:[{name:"x",kind:"int",typeName:"int8_t",byteSize:1,offset:0},
      {name:"y",kind:"uint",typeName:"uint8_t",byteSize:1,offset:1},
      {name:"z",kind:"int",typeName:"int16_t",byteSize:2,offset:2}]}
  };
  const symbols=dwarfVariables.map(v=>({name:v.name,type:"OBJECT",address:v.address,size:v.byteSize}));
  symbols.push({name:"dup",address:start+1000,size:4,type:"OBJECT"},{name:"dup",address:start+1012,size:4,type:"OBJECT"});
  const image={plan,bindingInfo:{},symbols};
  const info=typedCatalog(image,{dwarfVariables,dwarfTypes});
  return {info,plan,image};
}
const names=["imu.sub.x","imu.sub.y","imu.sub.z","imu.gain","scale","count","arr[63]","alias"];
test("ELF 中符号与 DWARF 的地址、长度一致才解释类型，大数组按用户输入解析",()=>{
  const {info}=example();
  assert(!info.sampleCandidates.some(v=>v.name==="arr[63]"));
  const vars=selectSignals(info,names);
  assert.deepEqual(vars.map(v=>v.type),["i8","u8","i16","f32","f64","i32","u16","u32"]);
  assert.equal(vars[6].address,0x200000+158);
  for(const n of ["_SEGGER_RTT","dup","arr[-1]","arr[64]","arr[01]","arr","imu","imu.sub","ptr[1]","imu.sub.fake","imu.gain[1]"])
    assert.throws(()=>selectSignals(info,[n]),/找不到/);
  assert.equal(info.resolve("ptr").type,"hex32");
  assert.throws(()=>selectSignals(info,[...names,"ptr"]),/8/);
  assert.throws(()=>selectSignals(info,["count","count"]),/不同/);
  info.resolve("count").haltOnly=true;
  assert.throws(()=>selectSignals(info,["count"]),/缓存/);
});
test("波形在地址转换后按物理区间合并，共用字节仍能保留原选择顺序",()=>{
  const {info,plan}=example();
  const vars=selectSignals(info,[...names].reverse());
  const l=sampleLayout(vars,plan);
  assert.equal(l.bytes,24);
  assert.deepEqual(l.regions.map(r=>[r.address,r.length]),[[0xf0000000,20],[0xf000009c,4]]);
  assert.deepEqual(l.fields.map(f=>f.offset),[0,22,16,8,4,2,1,0]);
  assert.throws(()=>sampleLayout([...vars,info.resolve("ptr")],plan),/8/);
  assert.equal(layout([...vars,info.resolve("ptr")],plan).bytes,28);
  const text=(name,n)=>valueText(vars.find(v=>v.name===name),n,true);
  assert.equal(text("imu.sub.y",9),"0x09");
  assert.equal(text("imu.sub.z",-1234),"0xFB2E");
  assert.equal(text("imu.gain",-1.25),"0xBFA00000");
  assert.equal(text("scale",.125),"0x3FC0000000000000");
  assert.equal(valueText(info.resolve("scale"),-0),"-0");
});
test("APv2 只提供单个 MEM-AP 窗口的有效定时采样率",()=>{
  const connection={transport:"swd",apv2:{base:0x2000}};
  const rates=(clock,...addresses)=>channelPlan({connection,clock,
    sampleVariables:addresses.map(address=>({address,size:4,type:"u32"}))}).rates;
  assert.deepEqual(rates(2,0),[]);
  const negotiated=channelPlan({connection,clock:2,apv2Paced:true,sampleVariables:[{address:0,type:"u32",size:4}]}).rates;
  assert.ok(negotiated.includes(10000) && !negotiated.includes(20000));
  assert.ok(rates(20,0).includes(5000));
  assert.ok(!rates(20,0).includes(200000));
  assert.ok(rates(30,0).includes(200000));
  assert.ok(rates(30,0,4).includes(100000));
  assert.ok(!rates(30,0,4).includes(40000));
  assert.deepEqual(rates(20,12,16),[]);
  assert.deepEqual(rates(20,0,32),[]);
});
test("采样率使用调试时钟、实际 DMI 等待周期和合并后的区间，而不是通道数",()=>{
  const sampleVariables=[0,1,2,4,5,32,33].map(i=>({address:4*i,size:4,type:"u32"}));
  const t={sampleVariables,probe:{type:"ob"},clock:10};
  assert.equal(channelPlan(t).rates.at(-1),10000);
  t.dmi={addressBits:7,idle:7,extraIdle:0};
  const p=channelPlan(t);
  assert.deepEqual([p.regions,p.bytes,p.rates.at(-1),p.perFrame[5000]],[3,28,5000,50]);
  assert.throws(()=>requestWindow({rate:10000,count:512},p));
  assert.throws(()=>requestWindow({rate:100,count:1024},p));
  assert.deepEqual(requestWindow({rate:100,count:64},p),{rate:100,count:64,continuous:false});
});
function capture(){
  const {info,plan}=example();
  const variables=selectSignals(info,names);
  const config={rate:5000,count:64,trigger:{index:3,rise:false,level:-.75}};
  const window={...requestWindow(config,undefined,variables),...sampleLayout(variables,plan)};
  const samples=Array.from({length:64},(_,index)=>{
    const b=Buffer.alloc(24);
    b.writeInt8(-7);b[1]=9;b.writeInt16LE(-1234,2);
    b.writeFloatLE(index===2?NaN:index%8<4?2.5:-1.25,4);
    b.writeDoubleLE(.125,8);b.writeInt32LE(-12345678,16);b.writeUInt16LE(12345,22);
    return {index,t_us:index*200,cycles:50+index*72000,values:[[0,4,8,12,16].map(i=>b.readUInt32LE(i)),[b.readUInt32LE(20)]]};
  });
  const result={samples,strict:true,achieved_hz:5000,probe_cpu_hz:360000000,captured_sets:64,late_frames:0};
  return waveform(result,window,75,variables);
}
test("负数、单双精度、别名和缺失点，触发不跨缺口和独立窗口",()=>{
  const f=capture();
  assert.deepEqual(f.rows[0].slice(1,8),[-7,9,-1234,2.5,.125,-12345678,12345]);
  assert.equal(f.rows[0][8],0xfb2e09f9);
  assert.equal(f.rows[2][4],null);
  assert.equal(f.stats["imu.gain"].invalid,1);
  assert.equal(f.stats["imu.gain"].frequency_hz,null);
  assert.equal(f.stats["imu.gain"].peak_to_peak,3.75);
  assert.equal(f.trigger.sample,4);
  assert.equal(f.trigger.t_us,800);
  assert.deepEqual(crossings([[0,-1],[1,null],[2,1]],1,0),[]);
  assert.deepEqual(crossings([[0,1],[1,0],[2,-1],[3,0]],1,0,false),[1]);
  assert.throws(()=>requestWindow({rate:5000,count:64,trigger:{rise:true,index:0,level:Infinity}},null,[{}]));
});
test("CSV 包含时间戳、采样序号与原始字节，VCD 保留二补数及浮点缺失标记",()=>{
  const f=capture();
  const lines=csv(f).trimEnd().split("\n");
  assert.equal(lines.length,65);
  assert.match(lines[0],/timer_hz.*raw_le_hex/);
  assert.equal(lines[5].split(",").at(-2),"1");
  assert.match(lines[1],/0xf9092efb00002040/);
  const s=vcd(f);
  assert.match(s,/b11111001 A\n/);
  assert.match(s,/#400000\n0Dv\n/);
  assert.match(s,/r0.125 E/);
  assert.throws(()=>csv({...f,raw:"AA=="}));
  assert.throws(()=>vcd({...f,rows:[[0,3,4]]}));
});

test("实时变量与波形共用同一批读数，其余字段按总线地址合并，旧窗口不能代替新读数",async()=>{
  const {image,plan}=example();
  const watch=configureWatch({image,plan},["imu.sub.x","imu.sub.y","imu.gain","arr[63]"]);
  const requests=[];
  const board={async captureWindows(ranges){
    requests.push(ranges);
    return ranges.map(({start,end})=>{
      const buffer=Buffer.alloc(end-start);
      if(start===0xf0000000){buffer.writeInt8(-2);buffer[1]=3;buffer.writeFloatLE(-2.5,4)}
      else buffer.writeUInt16LE(900,2);
      return {address:start,data:buffer};
    });
  }};
  const actual=await observe(board,{plan},watch);
  assert.deepEqual(actual.rows.map(r=>r.value),[-2,3,-2.5,900]);
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0],[{start:0xf0000000,end:0xf0000008},{start:0xf000009c,end:0xf00000a0}]);
  Object.assign(watch,actual);
  const both=await observe(board,{plan},watch,capture());
  assert.deepEqual(both.rows.map(r=>r.value),[-7,9,-1.25,12345]);
  assert(both.rows.every(r=>r.window===75 && r.point===63 && r.changes===1));
  assert.equal(requests.length,1);
  Object.assign(watch,both);
  const next=await observe(board,{plan},watch);
  assert.equal(requests.length,2);
  assert(next.rows.every(r=>r.window==null && r.changes===2));
  assert.deepEqual([next.rows[0].min,next.rows[0].max],[-7,-2]);
  await assert.rejects(observe({captureWindows:async()=>[]},{plan},watch),/未完整/);
});

test("缓存和非缓存变量混选，运行中跳过缓存值，暂停后按 CPU 地址读取",async()=>{
  const {image,info,plan}=example();
  const v=info.resolve("count");
  v.haltOnly=true;
  const w=configureWatch({image,plan},["count","imu.sub.x"]);
  const calls=[];
  const board={
    async captureWindows(ranges){
      assert.deepEqual(ranges,[{start:0xf0000000,end:0xf0000004}]);
      return [{address:0xf0000000,data:Buffer.from([42,0,0,0])}];
    },
    async cpuBytes(address,length){
      calls.push([address,length]);
      const data=Buffer.alloc(4);
      data.writeInt32LE(address===v.address?-1:42);
      return data;
    }
  };
  const live=await observe(board,{plan},w);
  assert.equal(live.rows[0].value,undefined);
  assert.match(live.rows[0].unavailable,/暂停/);
  assert.equal(live.rows[1].value,42);
  assert.deepEqual(calls,[]);
  Object.assign(w,live);
  const stopped=await observe(board,{plan},w,undefined,true);
  assert.deepEqual(stopped.rows.map(r=>[r.value,r.access]),[[-1,"progbuf"],[42,"progbuf"]]);
  assert.deepEqual(calls,[[v.address,4],[plan.ramRanges[0].start,4]]);
  assert.throws(()=>sampleLayout([v],plan),/暂停/);
});


test("板载内存的采样采用当前 ELF 的非缓存区声明，邻接变量仍走暂停读取",()=>{
  const {boardMemoryMap}=require("../native/plan.cjs");
  const plan=boardMemoryMap("hpm6750evkmini",1);
  const address=0x40c00000;
  const image={plan,monitor:{header:{architecture:"RISCV_RV32"}},bindingInfo:{},
    symbols:["a","b","c"].map((name,i)=>({name,address:address-4+4*i,type:"OBJECT",size:4}))};
  const info=typedCatalog(image,{noncacheable:[[address,address+4]]});
  assert.equal(info.resolve("a").haltOnly,true);
  assert.equal(info.resolve("c").haltOnly,true);
  const [value]=selectSignals(info,["b"]);
  assert.equal(value.haltOnly,false);
  assert.equal(value.address,address);
  const next=typedCatalog({...image,bindingInfo:{}},{noncacheable:[]});
  assert.throws(()=>selectSignals(next,["b"]),/缓存/);
});


test("重启后恢复采样参数，按变量名定位触发通道，不恢复采集动作",()=>{
  const {scopeSettings}=require("../native/acquisition.cjs");
  const {scopeOptions}=require("../native/live-scope.js");
  const {scopeRange}=require("../native/insight-memory.js");
  const {image,plan}=example();
  const saved=scopeSettings({rate:5000,count:512,relative:true,split:false,
    trigger:{index:0,level:4,rise:false}},null,[{name:"count",address:0x100}]);
  const watch=configureWatch({image,plan,watchInterval:500},["imu.sub.x","count"]);
  const data={scopeSettings:saved,sampleVariables:watch.variables,sampling:{rates:[1000,5000]}};
  const settings=scopeOptions(data);
  assert.deepEqual(settings,{rate:5000,count:512,relative:true,splitScale:false,
    trigger:{channel:2,level:4,rise:false,auto:false}});
  assert.equal(watch.interval,500);
  assert.equal(watch.active,false);
  assert.equal(scopeOptions({...data,sampleVariables:[watch.variables[0]]}).trigger.auto,true);
  const start=scopeRange(0,100,0),held=scopeRange(0,10,100,start);
  assert.equal(held.max,start.max);
  assert(scopeRange(0,10,1200,held).max<start.max);
  assert(scopeRange(0,200,101,held).max>=200);
});
