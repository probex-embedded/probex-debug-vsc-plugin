"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {savedScene,saveSnapshot}=require("../native/archive.cjs");

const base={mode:"hardware",access:"snapshot_only",board:"custom",hart:3,isa:"RV32IMC",elf:"demo.elf",
  generation:12,probe_id:"PXOB-TEST",elf_fingerprint:"001122334455"};
const stopped={stop_id:9,reason:"数据断点",registers:{pc:0,x1:1,x2:2,mepc:4,mtval:0,mstatus:0,mtvec:0,mcause:0x80000007},
  variables:{voltage:3.125,raw:32,unknown:2.55},previous:{stop_id:8,pc:"0x000000F0",registers:{x1:10}}};
test("离线寄存器只接受历史读数，不访问快照中的 ELF、源码、探针或外设路径",()=>{
  const input={...base,status:"running",last_stop:stopped,elf_path:"/no-file.elf",memory_map:[{name:"TCM",start:0,end:64}],
    instruments:{variables:[{name:"voltage",address:32,type:"f32",size:4},{name:"unknown",address:20,type:"f32",size:2}],
      peripherals:{file:"/no-svd.svd"}}};
  const view=savedScene(input);
  assert.equal(view.scene.pc,0);
  assert.equal(view.scene.csr.trap.mepc.region,"TCM");
  assert.equal(view.scene.csr.trap.mepc.in_elf,false);
  assert.equal(view.scene.csr.trap.kind,"interrupt");
  assert.equal(view.target.archived,true);
  assert.equal(view.reason,"数据断点");
  assert.match(view.title,/Hart 3/);
  assert.deepEqual(view.scene.variables,{voltage:3.125,raw:32});
  assert.equal(view.instruments.variables[0].type,"f32");
  assert.equal(JSON.parse(view.snapshot).previous.pc,240);
  assert.doesNotMatch(JSON.stringify(view),/no-svd|no-file/);
  assert.equal(savedScene({...base,status:"attached"}),undefined);
  assert.throws(()=>savedScene({mode:"simulation"}),/请选择/);
});

test("另存快照保持对话框中的原始采样点和停机信息，杜绝跨会话保存",async()=>{
  const target={elfPath:"/one/control.elf",probe:{address:base.probe_id},image:{fingerprint:base.elf_fingerprint},
    hardware:true,generation:base.generation};
  const data={...base,status:"paused",...stopped,instruments:{capture:{id:3,rows:[[0,1],[100,2]]}}};
  const snapshot=JSON.stringify(data,null,2);
  let result;
  const vscode={Uri:{file:path=>({path}),joinPath:(dir,file)=>({path:dir.path+"/"+file})},
    workspace:{fs:{writeFile:async(_,bytes)=>{result=bytes.toString()}}},
    window:{showSaveDialog:async({defaultUri})=>{
      assert.match(defaultUri.path,/^\/one\/control-\d{8}T\d{6}\.probex\.json$/);
      data.instruments.capture.rows.shift();
      return defaultUri;
    },setStatusBarMessage(){}}};
  await saveSnapshot(vscode,target,snapshot);
  assert.equal(result,snapshot);
  assert.equal(JSON.parse(result).instruments.capture.rows.length,2);
  assert.throws(()=>saveSnapshot(vscode,{...target,generation:99},snapshot),/不一致/);
});

const {csv,vcd}=require("../native/exports.cjs");
const frame={id:3,rate:1000,count:3,channels:["ticks","current"],types:["u32","f32"],addresses:[0,8],
  columns:["t_us","ticks","current"],rows:[[0,20000001,0.125],[1000,20000002,null],[2000,20000003,0.5]],
  cycles:[123,124,125],probe_hz:1000,sampleBytes:8,raw:Buffer.alloc(24).toString("base64"),
  late:0,trigger:{index:0,rise:true,level:20000002,sample:1},stats:{ticks:{min:-1,max:4294967295}}};
test("仅附加的快照可离线复查原始波形、已引用窗口和时间戳，统计和触发按原始点计算",()=>{
  const view=savedScene({...base,status:"attached",instruments:{capture:frame,cited:{...frame,id:1}}});
  assert.deepEqual(view.windows.map(w=>w.id),[3,1]);
  assert.equal(view.scene.phase,"attached");
  assert(!view.scene.pc && !view.scene.registers && !view.stopTitle);
  const [win]=view.windows;
  assert.deepEqual(win.rows,frame.rows);
  assert.deepEqual(win.addresses,["0x00000000","0x00000008"]);
  assert.equal(win.stats.current.invalid,1);
  assert.equal(win.stats.ticks.min,20000001);
  assert.equal(win.stats.ticks.peak_to_peak,2);
  assert.equal(win.trigger.sample,1);
  assert.equal(csv(win),csv(frame));
  assert.equal(vcd(win),vcd(frame));
  const both=savedScene({...base,status:"paused",...stopped,instruments:{capture:frame,cited:frame}});
  assert.equal(both.windows.length,1);
  assert.equal(both.scene.pc,0);
  assert.match(both.stopTitle,/数据断点/);
});

test("残缺或混乱的采样不能替换历史停机，引用数据可独立读取",()=>{
  for(const change of [{rate:0},{count:4},{id:1.5},{addresses:[0,-1]},{types:["u32",{}]},
    {rows:[[1,1,0],[0,2,0],[2,3,0]]},{channels:["same","same"]},{rows:[[0,1.5,2],[1,2,2],[2,3,2]]}]){
    const bad={...frame,...change};
    const view=savedScene({...base,status:"running",last_stop:stopped,instruments:{capture:bad}});
    assert.equal(view.scene.pc,0);
    assert.equal(view.windows.length,0);
    assert.equal(savedScene({...base,instruments:{capture:bad}}),undefined);
    assert.equal(savedScene({...base,instruments:{capture:bad,cited:frame}}).windows.length,1);
  }
});

test("通道的变化小于两个线宽时分轨，保留突变、常量、量纲与负值",()=>{
  const {needsLanes}=require("../native/live-scope.js");
  const tick={min:20335711,max:20336221};
  assert(needsLanes([tick,{min:20335800,max:4294967295}],100));
  assert(needsLanes([tick,{min:4,max:4}],260));
  assert(needsLanes([{min:-2.1,max:-2},{min:-100,max:900}],400));
  assert(!needsLanes([tick,{min:20335800,max:20336300}],100));
  assert(!needsLanes([tick,{},{}],100));
  assert(!needsLanes([{min:1,max:1},{min:2,max:2}],100));
  assert(!needsLanes([{min:1,max:2},{min:1,max:100}],500));
  assert(needsLanes([{min:1,max:2},{min:1,max:100}],150));
});

test("Cortex-M 快照按 AP 和 Thumb 寄存器回看，不继承 Hart、CSR 或同名变量",()=>{
  const input={...base,hart:undefined,elf_machine:40,isa:"Armv7E-M",ap:2,core_id:"core-a",
    core:"Cortex-M4",status:"paused",stop_id:4,registers:{R0:7,R2:32,R13:0x20004000,LR:0x801,PC:0x200,xPSR:0x1000000,
      mcause:0,x1:1,motor:9},variables:{sp:88,motor:9}};
  const view=savedScene(input);
  assert.equal(view.target.access,"AP2");
  assert.equal(view.target.image.machine,40);
  assert.deepEqual(view.scene.registers,{r0:7,r2:32,sp:0x20004000,lr:0x801,pc:0x200,xpsr:0x1000000});
  assert.equal(view.scene.variables.sp,88);
  assert.equal(view.scene.csr,undefined);
  const cpu=require("../native/cpu-registers.js").forMachine(40);
  assert.equal(cpu.group("sp"),"gpr");
  assert.equal(cpu.group("xpsr"),"special");
  assert.equal(cpu.alias("lr"),"r14");
  const alternate=savedScene({...input,registers:{PC:0x200,A1:7,r0:7,a3:32,v6:12,sb:12,TR:12,IP:2,v8:5,fp:5,a0:123}});
  assert.deepEqual(alternate.scene.registers,{pc:0x200,r0:7,r2:32,r9:12,r12:2,r11:5});
  assert.throws(()=>savedScene({...input,registers:{...input.registers,A1:0}}),/别名/);
  const rv=require("../native/cpu-registers.js").forMachine(243);
  assert.equal(rv.normalize("A0"),"x10");
  assert.match(rv.argumentHint(),/x10–x17.*a0–a7/);
  const assistant=require("../native/assistant.js");
  const context=assistant.context(view);
  assert.match(assistant.answer("$r13",[],context),/sp \(r13\) = 0x20004000/);
  assert.match(assistant.answer("变量 sp",[],context),/sp = 0x00000058/);
  assert.throws(()=>savedScene({...input,registers:{...input.registers,sp:8}}),/别名/);
});
test("旧 RV32 记录不将名字以 m 开头的变量解释成 CSR",()=>{
  const state=savedScene({...base,status:"paused",registers:{pc:0,x8:5,motor:11,mstatus:6},variables:{motor:11}});
  assert.deepEqual(state.scene.registers,{pc:0,x8:5,mstatus:6});
  assert.equal(state.scene.variables.motor,11);
});
