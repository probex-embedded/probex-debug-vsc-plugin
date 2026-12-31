"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {hardwareImage}=require("../native/targets.cjs");
const {DebugInfo,display}=require("../native/debug-info.cjs");

function fixture(){
  const image=hardwareImage(require.resolve("../hpm5151-project/ram.elf"),"hpm5100evk");
  const t={image,plan:image.plan,paths:{},byAddress:new Map(image.instructions.map(r=>[r.address,r]))};
  const requests=[];
  const board={async cpuBytes(address,length){
    requests.push([address,length]);
    const data=Buffer.alloc(length);
    if(address===0x200000)data.writeUInt32LE(27);
    return data;
  }};
  const regs=Object.fromEntries(Array.from({length:32},(_,n)=>["x"+n,0]));
  Object.assign(regs,{pc:0x4e,x1:0xb2,x2:0x200800,x10:4,mstatus:0,misa:0,mie:0,mtvec:0,mepc:0,mcause:0,mtval:0,mip:0,dcsr:0});
  return {info:new DebugInfo(t,board),requests,scene:{registers:regs,pc:regs.pc,function:"sample_tick"}};
}

test("内置 Insight 使用 ELF 中实际的调用点，栈帧分页和返回地址相互独立",async()=>{
  const {info,requests,scene}=fixture();
  assert.deepEqual(requests,[]);
  assert.equal(await info.capture(scene),undefined);
  const trace=info.trace({});
  assert.deepEqual(trace.stackFrames.map(f=>f.name),["#0 sample_tick()","#1 main()"]);
  assert.equal(info.out.destination,0xb2);
  assert.equal(trace.stackFrames[1].instructionPointerReference,"0x000000AE");
  assert.deepEqual(info.trace({startFrame:1,levels:1}).stackFrames,[trace.stackFrames[1]]);
  assert.equal(info.trace({startFrame:8}).totalFrames,2);
  assert.deepEqual(info.trace({startFrame:8}).stackFrames,[]);
  const id=trace.stackFrames[1].id;
  assert(!info.scopes(id).scopes.some(s=>s.presentationHint==="registers"));
  await assert.rejects(info.evaluate(info.frame(id),"$a0 + 1"),/Unavailable register/);
  await info.capture(scene);
  assert.throws(()=>info.frame(id),/调用栈已更新/);
});

test("监视表达式按暂停缓存内存，短路、越界、赋值不会引发额外设备访问",async()=>{
  const {info,requests,scene}=fixture();
  await info.capture(scene);
  const value=async expr=>(await info.evaluate(info.frame(),expr)).result;
  assert.equal(await value("ram_count + $a0"),"31");
  assert.equal(await value("ram_count * 2"),"54");
  assert.equal(requests.filter(([addr])=>addr===0x200000).length,1);
  const n=requests.length;
  assert.equal(await value("0 && *(int*)0x40000000"),"0");
  await assert.rejects(value("*(int*)0x40000000"),/RAM 或 Flash/);
  await assert.rejects(value("up[512]"),/Index outside array/);
  await assert.rejects(value("ram_count = 9"));
  assert.equal(requests.length,n);
  await info.capture(scene);
  assert.equal(await value("ram_count + 1"),"28");
  assert.equal(requests.filter(([addr])=>addr===0x200000).length,2);
});

test("局部变量按真实位宽显示负数、指针和浮点，不把缺失的数据当成零",()=>{
  assert.equal(display({scalarKind:"int",byteSize:2,raw:65532}),"-4");
  assert.equal(display({scalarKind:"pointer",byteSize:4,raw:4}),"0x00000004");
  assert.equal(display({scalarKind:"float",byteSize:4,raw:0x3fc00000}),"1.5");
  assert.equal(display({reason:"outsideRange"}),"超出有效范围");
});

test("大栈帧按 DWARF 的 CFA 补读，旧帧的局部变量和子项引用不能穿过下一次暂停",async()=>{
  const {info,requests,scene}=fixture();
  const sp=scene.registers.x2;
  info.engine={call(name,{stack,expr}){
    if(name==="evaluate")return {ok:true,formatted:expr.at(-2),typeName:"int"};
    const frames=[{functionName:"big",level:0,address:scene.pc,sp,cfa:sp+1024,
      locals:[{name:"samples",typeName:"int[3]",array:{count:3},raw:sp,address:sp}]}];
    if(stack.length>=1024)frames.push({functionName:"caller",level:1,address:0xae,sp:sp+1024});
    return {stop:{frames,plan:{out:0xb2}},callerSp:frames[1]?.sp};
  }};
  await info.capture(scene);
  assert.deepEqual(requests,[[sp,256],[sp+256,768]]);
  assert.equal(info.trace({}).totalFrames,2);
  const locals=info.scopes().scopes[0].variablesReference;
  const [arr]=await info.children({variablesReference:locals});
  const reference=arr.variablesReference;
  assert.equal(arr.indexedVariables,3);
  assert.equal((await info.evaluate(info.frame(),"samples")).variablesReference,reference);
  const items=await info.children({variablesReference:reference,start:1,count:1,filter:"indexed"});
  assert.deepEqual(items.map(v=>v.evaluateName),["samples[1]"]);
  assert.deepEqual(await info.children({variablesReference:reference,filter:"named"}),[]);
  await info.capture(scene);
  for(const variablesReference of [locals,reference])await assert.rejects(info.children({variablesReference}),/过期/);
});

test("递归的调用者允许与当前指令同址，但必须能区分栈帧",async()=>{
  const {info,scene}=fixture();
  const sp=scene.registers.x2;
  let callerSp=sp+16;
  info.engine={call:()=>({stop:{frames:[{functionName:"recursive",level:0,address:scene.pc,sp}],
    plan:{out:scene.pc}},callerSp})};
  await info.capture(scene);
  assert.deepEqual(info.out,{destination:scene.pc,sp:callerSp});
  callerSp=sp;
  await info.capture(scene);
  assert.equal(info.out,undefined);
});

test("32 位 Andes 存储指令后紧跟 c.jal，回溯不能把高半字当成 jal",async()=>{
  const {info,scene}=fixture();
  const bytes=info.t.image.debugBytes;
  // In this fixture .text is at file offset 0xd8, VMA 0x18. Keep the
  // surrounding main() CFI; exercise the exact halfwords captured on EVK.
  const offset=0xd8+0xaa-0x18;
  assert.equal(bytes.readUInt32LE(offset),0x97);
  bytes.set([0xab,0xcf,0xef,0x80,0xa1,0x3f,0x01,0x00],offset);
  const {instructions}=require("../prototype/elf.js").parse(bytes,"compressed.elf");
  info.t.image.instructions=instructions;
  info.t.byAddress=new Map(instructions.map(r=>[r.address,r]));
  assert.equal(info.t.byAddress.get(0xae).size,2);
  assert.equal(info.t.byAddress.has(0xac),false);
  scene.registers.x1=0xb0;
  await info.capture(scene);
  assert.equal(info.trace({}).stackFrames[1].instructionPointerReference,"0x000000AE");
  assert.equal(info.out.destination,0xb0);
});

test("任务回溯分别使用已保存的帧指针，调整后的 PC 和 SP 优先",()=>{
  const {taskFrames}=require("../native/debug-info.cjs");
  const t={image:{machine:40},debugIndex:{call(name,args){
    assert.equal(name,"task_frames");
    return args;
  }}};
  const frames=[0x20000100,0x20000400].map((fp,i)=>({
    task:{savedContext:{registers:{r7:fp,sp:fp-64,pc:0xFFFF,r11:fp+16}}},
    registers:{PC:0x1000,SP:fp,LR:0x2001+4*i}, bytes:Buffer.alloc(4,i)
  }));
  frames.push({registers:{R7:42,PC:0x1020,SP:0x20000800},bytes:[]});
  const [a,b,live]=taskFrames(t,frames);
  assert.deepEqual([a.regs[7],a.regs[11],...a.regs.slice(13,16)],[0x20000100,0x20000110,0x20000100,0x2001,0x1000]);
  assert.deepEqual([b.regs[7],b.regs[11],...b.regs.slice(13,16)],[0x20000400,0x20000410,0x20000400,0x2005,0x1000]);
  assert.deepEqual([live.regs[7],live.regs[11]],[42,0]);
  assert.deepEqual(b.stack,[1,1,1,1]);
});


test("Insight 定位寄存器局部变量和动态下标，赋值后重新解析同一栈帧",async()=>{
  const {info,scene}=fixture();
  const {edit}=require("../native/edits.cjs");
  const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
  scene.pc=scene.registers.pc=0xbe;
  const bytes=Buffer.alloc(0x1000);
  const board=info.board;
  board.writeRegister=require("../native/hardware.cjs").Board.prototype.writeRegister;
  board.cpuBytes=async(address,length)=>bytes.subarray(address-0x200000,address-0x200000+length);
  board.client={async call(method,args){
    if(method==="register_batch"){
      const [op]=args.ops;
      if(args.mode==="riscv_csr"){
        assert.equal(op.csr,0x304);
        scene.registers.mie=op.value;
      }else{
        assert.equal(op.name,"x10");
        scene.registers.x10=op.value;
      }
      return {};
    }
    assert.equal(method,"memory_write");
    const data=Buffer.from(args.data_base64,"base64");
    assert.equal(data.length,1);
    data.copy(bytes,Number(args.address)-0x200000);
    return {address:args.address,written_bytes:data.length};
  }};
  board.capture=async()=>scene;
  const events=[];
  const adapter={debugInfo:info,target:info.t,board,arch:info.arch,session:{scene,stop:1},
    supportsInvalidatedEvent:true,event:(name,data)=>events.push([name,data]),
    live:{data:{},stop(){}},savedThreads:new Map(),onChange(){},globalSymbol(){},
    evaluate:HardwareAdapter.prototype.evaluate,land:async()=>info.capture(scene,{edit:true})};
  await info.capture(scene);
  const variablesReference=info.frame().ref;
  const r=await edit(adapter,"setVariable",{variablesReference,name:"cycles",value:"cycles + 1"});
  assert.deepEqual(events,[["invalidated",{areas:["variables"]}]]);
  assert.equal(r.value,"5");
  assert.equal(scene.registers.x10,5);
  await assert.rejects(edit(adapter,"setVariable",{variablesReference,name:"cycles",value:"8"}),/过期/);
  const item=await edit(adapter,"setExpression",{expression:"up[cycles]",value:"42"});
  assert.equal(item.value,"42");
  assert.equal(bytes[17],42);
  await assert.rejects(edit(adapter,"setExpression",{expression:"up[cycles] + 1",value:"1"}),/不支持写入/);
  await edit(adapter,"setExpression",{expression:"$mie",value:"0x80"});
  assert.equal(scene.registers.mie,128);
});

test("同一停机写入后可先用原帧请求 scopes，读取刷新后的寄存器",async()=>{
  const {info,scene}=fixture();
  await info.capture(scene);
  const [top,caller]=info.trace({}).stackFrames;
  const {HardwareAdapter}=require("../native/hardware-adapter.cjs");
  const adapter=Object.assign(Object.create(HardwareAdapter.prototype),{
    target:info.t,debugInfo:info,arch:info.arch,functions:[],live:{stop(){}},
    session:{scene,phase:"paused",stop:1}
  });
  require("../native/frames.cjs").selectFrame(adapter,info.frame(caller.id));
  const registers={...scene.registers,x10:19};
  await adapter.land({pc:scene.pc,registers},"entry",{edit:true});
  assert.equal(adapter.session.scene.selectedFrameId,caller.id);
  assert.equal(adapter.session.scene.selectedFrame,1);
  assert(info.scopes(top.id).scopes.some(s=>s.presentationHint==="registers"));
  assert(!info.scopes(caller.id).scopes.some(s=>s.presentationHint==="registers"));
  assert.equal((await info.evaluate(info.frame(top.id),"$a0 + 1")).result,"20");
  await info.capture(scene);
  assert.throws(()=>info.scopes(top.id),/调用栈已更新/);
});

test("Watch 与变量树按同一 DWARF 类型展开嵌套成员，保留完整表达式",async()=>{
  const sensor={typeName:"Sensor",address:4096};
  const image={machine:40,bindingInfo:{aggregates:new Map([["sensor",sensor]])},
    monitor:{dwarfTypes:{Sensor:{fields:[{name:"data",typeName:"Data"}]},Data:{fields:[{name:"count",typeName:"int"}]}}}};
  const info=new DebugInfo({image},{});
  const frame={id:8,items:[]};
  info.nodes=new Map();
  info.objects=new Map();
  const root=info.aggregate(frame,"sensor",sensor,true);
  const [data]=await info.children(root);
  assert.equal(data.variablesReference,(await info.evaluate(frame,"sensor.data")).variablesReference);
  info.expression=async(_,expr)=>({typeName:"int",formatted:expr});
  const [value]=await info.children(data);
  assert.equal(value.evaluateName,"sensor.data.count");
  assert.equal(value.value,value.evaluateName);
});
