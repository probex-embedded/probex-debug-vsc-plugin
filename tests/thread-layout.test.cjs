// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {resolveKernel,taskImage}=require("../native/rtos-kernels.cjs");
const {readTasks}=require("../native/rtos.cjs");
const {taskContext}=require("../native/step-context.cjs");
const {rtThread,threadX,member}=require("../native/thread-layout.cjs");

const field=(name,offset,byteSize=4,typeName="unsigned int",kind="uint")=>({name,offset,byteSize,typeName,kind});
const record=(byteSize,...fields)=>({byteSize,fields});
const symbol=(name,value,size=4)=>({name,type:"OBJECT",value,size,sectionIndex:1});
const base=0x20000000;
function image(dwarfTypes,symbols,dwarfVariables=[]){
  const plan={machine:40,ramRanges:[{start:base,end:base+0x4000}]};
  const monitor={header:{elfClass:32,architecture:"ARM_CORTEX_M"},dwarfTypes,dwarfVariables,symbols};
  return {plan,image:{monitor,machine:40},connection:{mode:"arm_swd",ap:0}};
}
function threadTypes(modern){
  // Equal sizeof(rt_thread), distinct field layouts. Never select by size.
  const types={
    rt_object_information:record(modern?20:16,field("object_list",4,8,"list"),field("object_size",12)),
    list:record(8,field("next",0),field("prev",4)),
    rt_object:record(28,field("name",0,16,"char","array"),field("list",20,8,"list")),
    priv:record(16,field("current_priority",8,1),field("init_priority",9,1)),
    ctx:record(28,field("stat",8,1),field("sched_thread_priv",12,16,"priv")),
    rt_cpu:record(12,field("current_thread",4,4,"rt_thread *","pointer"))
  };
  types.rt_thread=modern?record(144,field("parent",0,28,"rt_object"),field("sp",28),field("stack_addr",40),
    field("stack_size",44),field("sched_thread_ctx",52,28,"ctx")):
    record(144,...types.rt_object.fields,field("sp",36),field("stack_addr",48),field("stack_size",52),
      field("stat",60,1),field("current_priority",61,1));
  return types;
}
test("同尺寸线程结构按嵌套字段定位状态、栈和优先级",()=>{
  const layouts=[false,true].map(v=>{const types=threadTypes(v);return rtThread(types,types.rt_thread)});
  assert.deepEqual(layouts.map(t=>[t.size,t.sp,t.priority,t.status,t.ready,t.container.size]),
    [[144,36,61,60,1,16],[144,28,72,60,2,20]]);
  const bad=threadTypes(true);
  bad.ctx.fields[1].offset=20;
  assert.equal(rtThread(bad,bad.rt_thread),undefined);
  assert.equal(member(bad,bad.rt_thread,"sched_thread_ctx.sched_thread_priv.current_priority"),undefined);
});
test("CPU 结构内的当前线程由符号和字段共同确定，拒绝数组、歧义和不匹配的字段",async()=>{
  const types=threadTypes(true);
  const variable={name:"_cpu",typeName:"rt_cpu",byteSize:12,address:base,scalarKind:"struct"};
  const symbols=[symbol("_cpu",base,12),symbol("rt_schedule",base+0x400),symbol("_object_container",base+32,60)];
  const t=image(types,symbols,[variable]);
  t.image.monitor.taskPointer=null;
  const os=resolveKernel(t);
  assert.equal(os.step.pointer,base+4);
  assert.equal(os.info.unit,"thread");
  assert.equal(taskImage(t.image,os).currentMember.address,base+4);
  assert.equal(await taskContext(t)({cpuWord:async address=>{assert.equal(address,base+4);return base+0x100}},true),base+0x100);
  assert(!symbols.some(s=>s.name==="rt_current_thread"));
  variable.scalarKind="array";
  assert.equal(taskContext(t),undefined);
  variable.scalarKind="struct";
  symbols.push(symbol("_cpu",base+32,12));
  assert.equal(taskContext(t),undefined);
  symbols.pop();
  types.rt_cpu.fields[0].kind="uint";
  assert.equal(taskContext(t),undefined);
});


test("ThreadX 从当前 ELF 解析非默认偏移，线程链表无需借用另一个内核的 ABI",async()=>{
  const offsets={id:0,stack_ptr:8,stack_start:12,stack_size:20,name:56,priority:60,state:64,created_next:152,user_priority:164};
  const type=record(200,...Object.entries(offsets).map(([name,n])=>field("tx_thread_"+name,n)));
  const t=image({TX_THREAD_STRUCT:type},[
    symbol("_tx_thread_current_ptr",base),symbol("_tx_thread_created_ptr",base+4),
    symbol("_tx_thread_created_count",base+8),symbol("_tx_timer_system_clock",base+12)
  ]);
  const mem=Buffer.alloc(0x4000);
  const word=(off,n)=>mem.writeUInt32LE(n,off);
  word(0,base+512);word(4,base+256);word(8,2);word(12,789);
  for(const [off,status,peer] of [[256,3,512],[512,0,256]]){
    for(const [name,value] of Object.entries({
      id:0x54485244,stack_ptr:base+0x1240+off,stack_start:base+0x1200+off,stack_size:256,name:base+0x400+off,
      priority:off/16,state:status,created_next:base+peer,user_priority:off/16
    }))word(off+offsets[name],value);
    mem.write("executor"+off,0x400+off);
  }
  const board={protocol:{},read:async(addr,size)=>mem.subarray(addr-base,addr-base+size)};
  const live={adapter:{session:{phase:"attached",stop:0}},target:t,board,connect:async()=>true,current:()=>true};
  const os=await readTasks(live);
  assert.equal(os.tickCount,789);
  assert.equal(os.memoryAccess,"mem-ap");
  assert.equal(os.current,base+512);
  assert.deepEqual(os.tasks.map(u=>[u.name,u.priority,u.state,u.pc]),
    [["executor256",16,"Suspended",undefined],["executor512",32,"Running",undefined]]);
  type.fields[1].byteSize=8;
  assert.equal(threadX({},type),undefined);
  assert(resolveKernel(t).info.unavailable);
});


test("指针名称按地址解析只读镜像和非对齐 RAM 字符串，不越界读取其他区域",async()=>{
  const target=image({},[]),flash=0x08000000,ram=Buffer.alloc(100),requests=[];
  target.image.debugBytes=Buffer.from("___thread-A\0wrong");
  const segment={type:1,offset:2,vaddr:flash,flags:5,filesz:10};
  target.image.monitor.programHeaders=[segment];
  ram.write("thread-B\0",9);
  const {taskReader}=require("../native/rtos.cjs");
  const reader=taskReader({adapter:{session:{phase:"attached",stop:0}},target,current:()=>true,
    board:{read:async(a,n)=>{requests.push([a,n]);return ram.subarray(a-base,a-base+n)}}},false);
  assert.equal(await reader.taskName(flash+1),"thread-A");
  assert.equal(await reader.taskName(flash+10),"");
  assert.equal(await reader.taskName(0x40000000),"");
  segment.flags=6;
  assert.equal(await reader.taskName(flash+1),"");
  segment.flags=5;
  segment.filesz=9;
  assert.equal(await reader.taskName(flash+1),"");
  assert.deepEqual(requests,[]);
  assert.equal(await reader.taskName(base+9),"thread-B");
  assert.deepEqual(requests,[[base+8,68]]);
});

test("Cortex-M 挂起帧中 EXC_RETURN 在最前时，r4-r11、浮点保存区和栈对齐各自定位",()=>{
  const {parseArmRtosTaskFrame}=require("../native/insight-live.cjs");
  const code=0x8001000;
  for(const extended of [false,true]){
    const bytes=Buffer.alloc(extended?208:72);
    const start=extended?68:4;
    bytes.writeUInt32LE(extended?0xffffffed:0xfffffffd,0);
    for(let i=0;i<8;i++)bytes.writeUInt32LE(i+4,start+i*4);
    bytes.writeUInt32LE(123,start+32);
    bytes.writeUInt32LE(code+17,start+52);
    bytes.writeUInt32LE(code+1,start+56);
    bytes.writeUInt32LE(0x1000200,start+60);
    const parse=b=>parseArmRtosTaskFrame(b,false,addr=>addr===code,true);
    const f=parse(bytes);
    assert.equal(f.registers.r0,123);
    assert.equal(f.registers.r4,4);
    assert.equal(f.registers.r7,7);
    assert.equal(f.registers.r11,11);
    assert.equal(f.pc,code+1);
    assert.equal(f.lr,code+17);
    assert.equal(f.nextSpOffset,bytes.length);
    assert.equal(parse(bytes.subarray(0,-1)),null);
    bytes.writeUInt32LE(0xfffffff9,0);
    assert.equal(parse(bytes),null);
  }
});

test("定时器按实际环形队列位置计算，跨圈和回绕不重复计时",()=>{
  const {wheelTicks}=require("../native/rtos-objects.cjs");
  const wheel={start:base,end:base+128,cursor:base+80};
  assert.equal(wheelTicks(wheel,base+100,250),224);
  assert.equal(wheelTicks(wheel,base+100,12),6);
  assert.equal(wheelTicks(wheel,base+12,19),16);
  assert.equal(wheelTicks(wheel,base+80,1),1);
  assert.equal(wheelTicks(wheel,base+128,1),undefined);
  assert.equal(wheelTicks({...wheel,cursor:null},base+100,32),undefined);
  assert.equal(wheelTicks({...wheel,start:undefined},base+100,32),undefined);
});
