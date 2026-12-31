"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {buildTarget,bundledProject,buildHardwareTarget,hardwareImage}=require("../native/targets.cjs");
const hardwareElf=require.resolve("../hpm5151-demo/hpm5151.elf");
const {snapshot:sharedSnapshot}=require("../native/chat.cjs");
const {RecordedSession}=require("../native/playback.cjs");
const assistant=require("../native/assistant.js");

function demo(profile="cm4") {
  const target=buildTarget({profile},bundledProject,3);
  const session=new RecordedSession(target);
  function context(){
    const scene=session.scene, row=target.byAddress.get(scene.pc);
    const snapshot=scene.phase==="paused"?JSON.stringify({
      instruction:row,variables:{i_peak_A:3.84,i_limit_A:3.2},
      stack:[{function:"check_current"},{function:"motor_update"},{function:"main"}]
    }):"";
    return assistant.context({target:target.summary,scene,reason:session.reason,snapshot});
  }
  function advance(kind,temporary){
    session.land(session.findNext(kind,()=>[],temporary));
    return context();
  }
  return {session,context,advance};
}

test("助手以停机快照为依据，区分浏览指令和执行位置",()=>{
  const {context}=demo();
  const c=context();
  assert.match(assistant.summary(c),/3\.84 A.*3\.20 A.*20%/);
  assert.match(assistant.answer("调用栈",[],c),/main → motor_update → check_current/);
  const selected=assistant.evidence("0x10001236 · str.w r3, [r0, #0xc] · src/control/motor_control.c:128",c);
  assert.equal(selected.kind,"指令");
  assert.equal(selected.stop,c.stop);
  assert.match(assistant.answer("解释这条指令",[selected],c),/0x10001236.*写入.*0x10001234/);
  assert.match(assistant.instruction(c),/0x10001234.*movs/);
});

test("只附加时可解释引用的反汇编，浏览地址不作为运行中的 PC",()=>{
  const context=assistant.context({
    target:{hardware:true,image:{name:"app.elf"}},
    scene:{phase:"attached",generation:1},instruments:{}
  });
  const selected=assistant.evidence("0x80006262 · li a0, 100 · src/main.c:115",context);
  const reply=assistant.answer("分析引用的指令",[selected],context);
  assert.match(reply,/0x80006262.*100.*a0.*浏览位置.*未读取 PC/);
  assert.doesNotMatch(reply,/undefined|仍在/);
  assert.equal(context.pc,undefined);
});

test("运行中与跨镜像不计算虚假差异，停机后单步能比较软硬件标志",()=>{
  const {context,session,advance}=demo();
  const initial=context();
  session.run(true);
  assert.deepEqual(assistant.comparison(initial,context()),[]);
  const entry=advance("run",session.pwmPosition);
  const next=advance("next");
  assert.equal(entry.line,54);
  assert.equal(next.line,55);
  assert.match(assistant.compare(entry,next),/PWM_CTRL.EN 1 → 0/);
  assert.match(assistant.summary(next),/motor.pwm_on 仍为 1/);
  assert.match(assistant.answer("对比上次停机",[],next,entry),/#42 → #43/);
  assert.deepEqual(assistant.comparison(initial,{...next,session:"changed"}),[]);
  assert.deepEqual(assistant.comparison(next,next),[]);
});

test("波形按选中游标计算，RTT、内存和寄存器可同时引用",()=>{
  const c=demo().context();
  const selected=[
    "窗口 #2 · 3.40 ms · i_meas 1.00 A / i_ref 2.11 A",
    "RTT · 13:23:36.001 M4 [WARN] i_peak = 3.84 A > 3.20 A   raw_peak = 3072",
    "SRAM #41 · 0x080F0204 0x4075C28F · i_peak = 3.84 A · float",
    "M4 #41 · PWM_CTRL @ 0x40380000 = 0x00000001 · [0] EN = 1",
  ].map(t=>assistant.evidence(t,c));
  assert.deepEqual(selected.map(x=>x.kind),["波形","RTT","内存","寄存器"]);
  assert.match(assistant.answer("分析引用",selected,c),/3\.40 ms.*2\.20 A.*0\.64 A.*3\.84 A.*EN = 1/);
});

test("自带 ELF 预览读取映像指令、ISA，隐藏指纹，完全不引用电机案例",()=>{
  const target={local:true,core:"RV32",image:{name:"user.elf",fingerprint:"abcdef",isa:"RV32IMAC",entry:4096}};
  const scene={generation:1,pc:4096,stop:1,phase:"paused"};
  const snapshot=JSON.stringify({instruction:{mnemonic:"c.li",operands:"a4, 1"}});
  const c=assistant.context({target,scene,snapshot});
  const result=assistant.answer("过流",[],c);
  assert.match(result,/user.elf.*RV32IMAC.*0x00001000/);
  assert.doesNotMatch(result,/abcdef/);
  assert.doesNotMatch(result,/PWM|3\.84|3\.20|电机/);
  assert.match(assistant.summary(c),/c\.li a4, 1.*装入 a4/);
  assert.deepEqual(assistant.comparison({...c,stop:0},c),[]);
});

test("过流问题综合选中汇编、实测阈值、当前 PC 和动作建议",()=>{
  const {context,advance,session}=demo();
  const c=context();
  const selected=assistant.evidence("0x10001236 · str.w r3, [r0, #0xc] · src/control/motor_control.c:128",c);
  const q="为什么会触发过流？请结合这条指令分析";
  const reply=assistant.answer(q,[selected],c);
  assert.match(reply,/3\.84 A.*3\.20 A.*20%.*0x10001236.*str\.w.*写入 motor\.fault.*0x10001234.*仍为 0.*单步/);
  assert.doesNotMatch(reply,/旧引用/);
  assert.ok(reply.length<145);
  const next=advance("run",session.pwmPosition);
  const moved=assistant.answer(q,[selected],next);
  assert.match(moved,/旧引用来自 #41.*当前为 #42.*str\.w.*已置位.*PWM_CTRL.EN/);
  assert.doesNotMatch(moved,/仍为 0/);
  const stale=assistant.answer("解释这条指令",[selected],next);
  assert.match(stale,/#41.*#42.*0x10001236.*0x10000A10/);
});

test("按行号和操作码联合判断不同目标核的第二条指令",()=>{
  for (const [profile, expected] of [["cm4",/str\.w.*写入 motor\.fault/],
    ["cm0plus",/mov.*基址/],["hpm5151",/c\.sw.*写入 motor\.fault/]]) {
    const {advance}=demo(profile);
    const second=advance("instruction");
    const response=assistant.answer("分析故障原因",[],second);
    assert.match(response,expected);
  }
});

function hardware(phase="paused") {
  const target=buildHardwareTarget({profile:"hpm5151",probe:"PXOB-test",request:"launch",
    elfPath:hardwareElf,imageFingerprint:hardwareImage(hardwareElf,"hpm5100evk").fingerprint},null,8);
  const scene={generation:8,phase,pc:0x30012,stop:3,file:"main.c",line:16,
    registers:{pc:0x30012,x2:0x210000,x14:42,x15:0x210000},variables:{counter:42,checksum:0}};
  const previous={stop_id:2,pc:"0x00030010",file:"main.c",line:15,variables:{counter:41,checksum:0},registers:{x2:"0x00210000",x14:42}};
  const snapshot=sharedSnapshot({target,session:{scene,stop:3,generation:8,phase:"paused",previous}});
  return assistant.context({target:target.summary,scene,snapshot});
}

test("HPM5151 快照按硬件读数回答，识别 ABI 别名、零值、机器码和探针绑定",()=>{
  const c=hardware();
  assert.match(assistant.summary(c),/main.c:16.*0x00030012.*counter = 42.*checksum = 0x00000000/);
  assert.match(assistant.answer("当前机器码",[],c),/0x00030012.*9c 43.*c\.lw a5, 0\(a5\).*访存地址为 0x00210000/);
  assert.match(assistant.answer("sp 和 x14",[],c),/x2 \(sp\) = 0x00210000.*x14 \(a4\) = 0x0000002A/);
  assert.match(assistant.answer("checksum",[],c),/0x00000000 \(0\)/);
  assert.match(assistant.answer("探针绑定",[],c),/PXOB-test.*HPM5151.*JTAG 10 MHz.*hpm5151.elf.*RV32IMAC/);
  assert.ok(!assistant.answer("镜像",[],c).includes(hardwareImage(hardwareElf,"hpm5100evk").fingerprint));
  assert.match(assistant.answer("x31",[],c),/未读取/);
  assert.doesNotMatch(assistant.answer("为什么过流，检查 PWM 和 RTT",[],c),/PWM|RTT|3\.84|电机/);
  const row=assistant.evidence("变量 #3 · counter = 0x0000002A (42)",c);
  assert.equal(row.kind,"变量");
  assert.match(assistant.answer("分析引用",[row],c),/counter = 0x0000002A/);
  const ins=assistant.evidence("0x00030010 · c.sw a4, 0(a5) · main.c:15",c);
  assert.match(assistant.answer("解释这条指令",[ins],c),/写入目标地址.*当前 PC.*0x00030012/);
});

test("真实符号与 ABI 别名优先于示例主题、仪表关键词和镜像关键词",()=>{
  const c=hardware();
  c.variables={PWM_CTRL:17,ram_count:3,_rtt_errors:0,"elf_flag.1":8};
  c.registers.misa=0x40001105;
  c.instruments={rtt:{ready:false,status:"RTT 未初始化"},memory:{address:0x200000,bytes:[1,0,0,0]}};
  const answer=assistant.answer("电流阈值相关的 PWM_CTRL、ram_count、_rtt_errors、elf_flag.1、misa 和 $sp",[],c);
  for(const symbol of ["PWM_CTRL","ram_count","_rtt_errors","elf_flag.1","misa","x2 (sp)"])
    assert.ok(answer.includes(symbol+" = "),symbol);
  assert.match(answer,/_rtt_errors = 0x00000000 \(0\)/);
  assert.doesNotMatch(answer,/PWM_CTRL\.EN|未初始化|小端|未采集|x14/);
});

test("仅附加时 RTT 不可用仍能分析波形、内存和协议，不推测探针型号",()=>{
  const c=assistant.context({
    target:{hardware:true,probe:{address:"PXPRO-TEST"},image:{name:"timer.elf"},sampleVariables:[{name:"old",address:4}]},
    scene:{phase:"attached",generation:1},
    instruments:{sampleVariables:[{name:"ticks",address:0x200000}],
      rtt:{ready:false,status:"未找到 RTT 控制块"},
      memory:{address:0x200000,bytes:[41,0,0,0],phase:"attached"},
      capture:{id:3,hz:1000,count:64,late:0,stats:{ticks:{min:2,max:65,peak_to_peak:63}}},
      protocol:{registerReads:0,readBytes:4,captures:1,samples:64}}
  });
  const answer=assistant.answer("分析 RTT、波形、内存和探针协议",[],c);
  assert.match(answer,/未找到 RTT 控制块/);
  assert.match(answer,/窗口 #3.*ticks 2–65.*峰峰值 63/);
  assert.match(answer,/0x00200000 = 41/);
  assert.match(answer,/SBA 4 B.*64 点/);
  assert.doesNotMatch(answer,/\bOB\b|undefined/);
  const info=assistant.answer("查看 ELF 文件信息",[],c);
  assert.match(info,/PXPRO-TEST.*ticks @ 0x00200000/);
  assert.doesNotMatch(info,/old/);
  assert.equal(assistant.answer("ELF 绑定",[],c),info);
});

test("迟开面板从上一个停点比较实测字段，运行中清除现场，跨会话不比较",()=>{
  const c=hardware();
  const changes=assistant.comparison(c.previous,c);
  assert.deepEqual(changes.filter(r=>r.changed).map(r=>r.name),["counter","pc"]);
  assert.match(assistant.answer("对比上次停机",[],c),/#2 → #3.*counter 41 → 42.*0x00030010 → 0x00030012/);
  assert.deepEqual(assistant.comparison({...c.previous,session:"other"},c),[]);
  const running=hardware("running");
  assert.equal(running.instruction,undefined);
  assert.equal(running.registers,undefined);
  assert.equal(running.variables,undefined);
  assert.equal(running.pc,undefined);
  assert.deepEqual(assistant.comparison(c,running),[]);
  assert.match(assistant.answer("当前指令",[],running),/正在运行/);
  assert.doesNotMatch(assistant.answer("读出寄存器",[],running),/0x|counter|checksum/);
});

test("调试记录区分同名程序符号、寄存器和 ABI 别名，保留变量的实际类型",()=>{
  const c=hardware();
  c.variables={x15:17,a5:-4,sp:1.25};
  c.registers.x15=666;
  const ask=q=>assistant.answer(q,[],c);
  assert.match(ask("变量 x15"),/变量 #3 · x15 = 0x00000011/);
  assert.doesNotMatch(ask("变量 x15"),/a5|666/);
  assert.match(ask("$x15"),/寄存器 #3 · x15 \(a5\) = 0x0000029A \(666\)/);
  assert.equal(ask("$x15"),ask("$a5"));
  assert.match(ask("a5"),/变量 #3 · a5 = -4。\n寄存器 #3 · x15 \(a5\)/);
  assert.doesNotMatch(ask("寄存器 a5"),/-4/);
  assert.match(ask("变量 sp"),/sp = 1\.25。/);
});


test("同一内核停止和恢复执行后使用相同的 ABI，参数别名与同名 C 变量独立",()=>{
  const c={...hardware(),machine:40,registers:{r0:0,r1:77,r9:1,r11:2},variables:{a0:51,a1:7}};
  const ask=q=>assistant.answer(q,[],c);
  assert.equal(ask("$a1"),ask("$r0"));
  assert.equal(ask("$SB"),ask("$tr"));
  assert.equal(ask("$fp"),ask("$v8"));
  assert.match(ask("$a0"),/AAPCS32.*r0–r3.*a1–a4/);
  assert.match(ask("变量 a0"),/00000033/);
  c.running=true;
  c.lastStop={stop_id:c.stop,registers:c.registers,variables:c.variables};
  assert.match(ask("$a2"),/上次停机.*r1 \(a2\).*0000004D/);
  assert.match(ask("$a0"),/AAPCS32/);
});

test("当前线程由控制块确定，区分栈用量、填充峰值、旧快照和运行中的记录",()=>{
  const task={name:"worker",tcb:64,state:"Running",source:"hart",pc:42,sp:32,stackUsed:128,stackSize:1024,estimatedPeak:384,priority:2};
  const os={label:"Kernel",phase:"paused",stop:3,current:64,tasks:[{...task,state:"Ready",source:"saved",tcb:28,sp:45},task]};
  const c={hardware:true,running:false,stop:3,registers:{},variables:{},instruments:{rtos:os}};
  const ask=()=>assistant.answer("当前任务是谁，栈用量是多少？",[],c);
  assert.match(ask(),/当前任务 worker.*优先级 2/);
  assert.match(ask(),/栈已用 128 \/ 1024 B.*填充估算峰值 384 B/);
  assert.match(ask(),/TCB 0x00000040.*SP 0x00000020/);
  assert.doesNotMatch(ask(),/0x0000001C/);
  c.stop=4;
  assert.match(ask(),/上次读取/);
  assert.doesNotMatch(ask(),/SP 0x/);
  c.running=true;os.phase="attached";
  assert.match(ask(),/运行中分次读取/);
  assert.doesNotMatch(ask(),/栈已用|PC 0x|SP 0x/);
  os.current=28;
  assert.match(ask(),/未能确认当前任务/);
});

test("RTOS 线程、同步对象、定时器分别提供名称、记录和查询结果",()=>{
  const os={label:"Kernel",unit:"thread",phase:"paused",stop:5,current:0x100,
    tasks:[{tcb:0x100,name:"producer",state:"Running",priority:4,source:"hart",sp:0x4020}],
    objects:[{address:0x200,name:"portReady",kind:"Semaphore",count:0,maxCount:1}],
    timers:[{address:0x300,name:"update",active:true,periodTicks:50,remainingTicks:8,autoReload:true}]};
  const c={hardware:true,running:false,stop:5,registers:{},variables:{},instruments:{rtos:os}};
  const ask=q=>assistant.answer(q,[],c);
  assert.match(ask("当前任务是谁"),/当前线程 producer/);
  assert.match(ask("定时器"),/update.*50 Tick.*8 Tick/);
  assert.doesNotMatch(ask("定时器"),/producer|portReady/);
  assert.match(ask("信号量"),/信号量.*portReady/);
  assert.doesNotMatch(ask("信号量"),/producer|update/);
  for(const kind of ["线程","任务","同步对象","定时器"])
    assert.equal(assistant.evidence(kind+" · Kernel · 停机 #5",c).kind,kind);
});
