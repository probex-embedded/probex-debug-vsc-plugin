"use strict";
var pxText=typeof module==="object" && module.exports?require("../prototype/i18n.js").text:globalThis.pxText;

// Local review assistant. All facts are derived from the adapter's read-only
// payload or evidence explicitly selected by the user. No execution hooks.
const assistant = (() => {
  const address = n => typeof n === "number" ? "0x"+n.toString(16).toUpperCase().padStart(8,"0") : n;
  const basename = s => s?.split(/[\\/]/).at(-1);
  const amps = n => Number(n).toFixed(2)+" A";
  const cpu = typeof module!=="undefined"?require("./cpu-registers.js"):CpuRegisters;
  const tasks = typeof module!=="undefined"?require("./task-view.js"):TaskView;
  const alias = (key,machine=243) => cpu.forMachine(machine)?.alias(key)??"";
  const number = n => typeof n==="string" && /^0x[0-9a-f]+$/i.test(n) ? Number(n) : n;
  const readings = data => Object.fromEntries(Object.entries(data||{})
    .map(([key,value])=>[key,number(value)]).filter(([,value])=>Number.isFinite(value)));
  const display = (key,n) => /count/i.test(key) || n<0 || !Number.isInteger(n)?String(n):address(n);

  function measured(stop) {
    const registers=readings(stop.registers);
    const pc=number(stop.pc??registers.pc);
    if (Number.isFinite(pc)) registers.pc=pc;
    const file=stop.file||stop.instruction?.file, line=stop.line||stop.instruction?.line;
    return {hardware:true,registers,variables:readings(stop.variables),stop:stop.stop_id??stop.stop,
      csr:stop.csr,pc:address(pc),file,line,location:file&&line?basename(file)+":"+line:address(pc)};
  }
  function context(state) {
    const {target:t,scene:s} = state;
    const running=t.hardware?s.phase!=="paused":s.phase==="running";
    const snapshot = state.snapshot && (!running || t.hardware) ? JSON.parse(state.snapshot) : {};
    const session=JSON.stringify([s.generation,t.binding,t.probe?.address,t.id,t.access,t.image.fingerprint,t.image.name,!!t.hardware]);
    if (t.hardware) {
      const c={hardware:true,session,running,machine:t.image.machine,attached:s.phase==="attached",image:t.image,core:t.core,probe:t.probe?.address,
        instruments:state.instruments??snapshot.instruments,lastStop:snapshot.last_stop,
        plan:t.plan,samples:t.sampleVariables,rttAddress:t.rttAddress,board:t.board,part:t.part,reason:state.reason,link:t.link,clock:snapshot.clock_mhz??t.clock};
      if (running) return c;
      Object.assign(c,measured({...snapshot,...s}),{instruction:snapshot.instruction,stack:snapshot.stack});
      if (snapshot.previous?.stop_id!=null) c.previous={session,machine:c.machine,...measured(snapshot.previous)};
      return c;
    }
    const file = s.file || snapshot.instruction?.file;
    const line = s.line || snapshot.instruction?.line;
    const location = file && line ? basename(file)+":"+line : address(s.pc);
    return {
      image:t.image, core:t.core, local:t.local, stop:s.stop, running:s.phase==="running",
      session,
      pc:address(s.pc), instruction:snapshot.instruction, stack:snapshot.stack,
      file,line,location,reason:state.reason,canPropose:state.canPropose,sample:snapshot.sample,
      peak:snapshot.variables?.i_peak_A, limit:snapshot.variables?.i_limit_A,
      enabled:s.pwmOn,flag:s.pwmFlag,fault:s.fault
    };
  }

  function comparison(before, now) {
    if (!before || !now || before.session!==now.session || before.local || now.local ||
        before.stop===now.stop || before.running || now.running) return [];
    if(now.hardware) {
      return ["variables","registers"].flatMap(group=>Object.entries(now[group])
        .filter(([name])=>Object.hasOwn(before[group],name))
        .map(([name,value])=>({name,kind:group==="registers"?pxText("寄存器"):pxText("变量"),
          old:display(name,before[group][name]),value:display(name,value),changed:value!==before[group][name]})));
    }
    const fields = [["PWM_CTRL.EN","enabled"],["motor.pwm_on","flag"],["motor.fault","fault"]];
    return fields.filter(([,key])=>typeof before[key]==="boolean" && typeof now[key]==="boolean")
      .map(([name,key])=>({name, old:Number(before[key]), value:Number(now[key]), changed:before[key]!==now[key]}));
  }

  function compare(before,now) {
    const changes = comparison(before,now);
    if (now.hardware && !changes.length) return pxText("还没有可对比的两次停机读数。单步后可对比 PC、寄存器和变量。");
    if (!changes.length) return pxText("单步一次，就能对比前后两个停点的控制位与软件标志。");
    const changed = changes.filter(row=>row.changed);
    const deltas = changed.map(row=>(row.kind?row.kind+" ":"")+row.name+" "+row.old+" → "+row.value);
    return "#"+before.stop+" → #"+now.stop+"，"+before.location+" → "+now.location+"。"+
      (deltas.length ? deltas.join("，")+"。" : now.hardware?pxText("两次停机共有的读数均未变化。"):pxText("PWM 使能位、软件标志和故障位均未变化。"));
  }

  // Keep the selected position separate from the executing PC, even when
  // both instructions map to the same line.
  function intervalSummary(interval){
    const {fromUs,toUs,count,switches,rate,activePct,depth,gaps,tracks}=interval;
    const time=us=>us>=1e6?+(us/1e6).toFixed(4)+" s":us>=1000?+(us/1000).toFixed(3)+" ms":+us.toFixed(3)+" µs";
    const lines=[
      "A "+time(fromUs)+" → B "+time(toUs)+" · Δ "+time(toUs-fromUs),
      pxText("{0} 个事件 · {1} 次切换 · {2} 次/秒",count,switches,+rate.toFixed(1)),
      pxText("非空闲 {0}% · 中断嵌套 {1} 层 · 缺口 {2}",+activePct.toFixed(3),depth,gaps)
    ];
    const longest=tracks.filter(l=>l.delay!=null).sort((a,b)=>b.delay-a.delay)[0];
    if(longest)lines.push(pxText("最长就绪等待 · {0} {1}",longest.name,time(longest.delay)));
    return lines.join("\n");
  }

  function evidence(text,c) {
    // Preserve the record type used by existing workspaces. A translated
    // caption is never used as a navigation key.
    const labels={SystemView:"SystemView",Task:"任务",Tasks:"任务",Thread:"线程",Threads:"线程",Objects:"同步对象",Timers:"定时器",
      Peripheral:"外设",Peripherals:"外设","Live variable":"实时变量","Live Variables":"实时变量"};
    const prefix=text.split(" · ",1)[0];
    const kind=Object.hasOwn(labels,prefix)?labels[prefix]:
      /^(任务|线程|同步对象|定时器|外设|实时变量)$/.test(prefix)?prefix:
      /^RTT\b/.test(text)?"RTT":/^(窗口 #|波形|采样|Window #|Waveform|Sampling)/.test(text)?"波形":
      /^(SRAM |内存|Memory ·)/.test(text)?"内存":/^0x[\da-f]+ ·/i.test(text)?"指令":
      /^(变量|Variable) #\d+ ·/.test(text)?"变量":/^[^·]+ #\d+ ·/.test(text)?"寄存器":"源码";
    return {kind,text,stop:kind==="SystemView"||c.running||c.local?null:c.stop};
  }

  function explain(asm, local) {
    const [raw="",operand=""] = asm.trim().split(/\s+(.+)/);
    const op = raw.toLowerCase().replace(/^c\./,"").replace(/\.w$/,"");
    const dst = operand.split(",")[0];
    if(op==="lui") return pxText("将立即数放入目标寄存器高位，低 12 位清零。");
    if(op==="addi") return pxText("将源寄存器与立即数相加，结果写入 {0}。",dst);
    if(op==="xori"||op==="xor") return pxText("按位异或，结果写入 {0}。",dst);
    if(op==="csrrci") return pxText("读取控制状态寄存器，按立即数掩码清除相应位。");
    if(op==="mv") return pxText("将源寄存器的值复制到 {0}。",dst);
    if (/^(movs?|li)$/.test(op)) return pxText("把 {0} 装入 {1}，此时还没有写入内存。",operand.split(",").at(-1).trim(),dst);
    if (/^(bl|blx|jal|jalr)$/.test(op)) return pxText("带链接跳转。沿调用目标跟进，返回地址用于恢复调用者。");
    if (/^(str(b|h)?|sw|sh|sb)$/.test(op)) return pxText("将 {0} 写入目标地址。{1}",dst,local?"":pxText("单步后可核对写回值。"));
    if (/^(ldr|lw|lh|lb)/.test(op)) return pxText("从目标地址读取数据到 {0}。",dst);
    if (/^cmp/.test(op)) return pxText("比较两个操作数，并更新后续条件分支读取的状态标志。");
    if (op==="bls") return pxText("无符号比较小于或等于时跳转，否则执行下一条指令。");
    if (/^(b(eq|ne|ge|lt|le|gt|hs|lo|hi|x|eqz|nez|geu|ltu)?|j|jr)$/.test(op)) return pxText("该跳转会改变控制流，可在混排视图跟随目标地址。");
    if (/^(and|bic)/.test(op)) return pxText("按位运算用于筛选或清除位，检查紧随其后的写回指令。");
    return pxText("可在混排视图对照相邻指令与源码位置。");
  }
  // For the executing instruction only. A browsed instruction may use the
  // same registers with completely different values at execution time.
  function effectiveAddress(c) {
    const {mnemonic,operands}=c.instruction;
    if (!/^(c\.)?(l[bhw]u?|s[bhw])$/.test(mnemonic)) return "";
    const match=/,\s*(-?(?:0x[\da-f]+|\d+))\((\w+)\)$/i.exec(operands);
    if(!match)return "";
    const [,offset,base]=match;
    const key=Object.keys(c.registers).find(k=>k===base||alias(k,c.machine)===base);
    if(!key)return "";
    const value=c.registers[key];
    const addr=(value+parseInt(offset))>>>0;
    return base+" = "+address(value)+pxText("，访存地址为 ")+address(addr)+"。";
  }

  function instruction(c) {
    const ins=c.instruction;
    if (!ins?.mnemonic) return c.location+pxText(" 暂无解码指令。");
    const asm=(ins.mnemonic+" "+(ins.operands||"")).trim();
    return [c.pc,c.hardware&&ins.bytes,asm].filter(Boolean).join(" · ")+"。"+explain(asm,c.local)+
      (c.hardware?effectiveAddress(c):"");
  }

  function current(c) {
    if (!Number.isFinite(c.peak)||!(c.limit>0)) return pxText("当前快照没有电流与阈值的记录。");
    const diff=c.peak-c.limit;
    return pxText("峰值 {0}{1}。",amps(c.peak),diff>0 ? pxText(" 高于阈值 {0} 约 {1}%",amps(c.limit),Math.round(100*diff/c.limit)) :
      pxText(" 未超过阈值 {0}",amps(c.limit)));
  }

  function pwm(c) {
    if(c.enabled===undefined)return pxText("当前快照没有 PWM 位数据。");
    if (!c.enabled && c.flag) return pxText("PWM_CTRL.EN 已清零，motor.pwm_on 仍为 1。下一步检查软件标志写回。");
    if (!c.enabled) return pxText("PWM_CTRL.EN 和 motor.pwm_on 都已清零。");
    if (basename(c.file)==="pwm.c" && c.line===54) return pxText("停在清除使能位的语句，PWM_CTRL.EN 仍为 1。单步后检查写回。");
    if (basename(c.file)==="motor_control.c" && c.line===128 && !c.fault)
      return pxText("已进入保护分支，故障位尚未写回。");
    return pxText("PWM_CTRL.EN 仍为 1，{0}",c.fault?pxText("故障位已经置位。"):pxText("当前故障位为 0。"));
  }
  function summary(c) {
    if (c.hardware) {
      if(c.attached)return pxText("仅附加。按需读取仪表，手动暂停后可查看 PC、寄存器和变量。");
      if(c.running)return pxText("目标正在运行。暂停或命中断点后，可读取新的调试现场。");
      const vars=Object.entries(c.variables).map(([name,n])=>name+" = "+display(name,n));
      return [c.reason||pxText("停机"),c.location,c.pc].filter(Boolean).join(" · ")+"。"+(vars.length?vars.join("，")+"。":"");
    }
    if(c.local)return instruction(c);
    if(c.running)return pxText("目标正在运行。下一个停点将自动更新寄存器、调用栈和指令。");
    if (c.enabled && basename(c.file)!=="pwm.c") return current(c)+pwm(c);
    return pwm(c);
  }

  // Decode the operation's role in the recorded example from its line AND
  // opcode. The second instruction on line 128 differs on M0+, M4 and RV32.
  function role(asm, location) {
    const op=asm.trim().split(/\s+/)[0].replace(/^c\./,"").replace(/\.w$/,"");
    if(location==="motor_control.c:127"){
      if(op==="cmp")return pxText("比较峰值和阈值");
      if(op==="bls"||op==="bgeu")return pxText("在峰值不超过阈值时跳过故障分支");
    }
    if(location==="motor_control.c:128"){
      if(op==="str"||op==="sw")return pxText("把故障码 1 写入 motor.fault");
      if(op==="movs"||op==="li")return pxText("准备故障码 1，随后写入 motor.fault");
      if(op==="mov")return pxText("准备写入 motor.fault 的基址");
    }
    if(location==="motor_control.c:129")return pxText("调用 pwm_disable()");
    if(location==="pwm.c:54"){
      if(op==="str"||op==="sw")return pxText("写回已清除使能位的 PWM_CTRL");
      if(op==="bics"||op==="andi")return pxText("在寄存器中清除使能位，等待写回 PWM_CTRL");
      if(op==="ldr"||op==="lw")return pxText("读取 PWM_CTRL，为清除使能位做准备");
    }
    if(location==="pwm.c:55"&&(op==="str"||op==="sw"))return pxText("将软件标志 motor.pwm_on 清零");
  }

  function diagnosis(items,c) {
    const selected=items.find(e=>e.kind==="指令");
    const [where,asm="",path=""]=selected ? selected.text.split(" · ") :
      [c.pc,c.instruction?.mnemonic||"",c.location];
    const operation=role(asm,basename(path));
    const source=items.find(e=>e.kind==="源码");
    const wave=items.find(e=>e.kind==="波形"||e.kind==="RTT");
    const parts=[current(c)];
    if(wave)parts.push(readAttachment(wave,c));
    if(selected||(!wave&&!source&&operation)){
      parts.push(operation ? where+pxText(" 的 ")+asm.split(" ")[0]+" "+operation+"。" : readAttachment(selected,c));
    }else if(source){
      const location=basename(source.text.split(" · ")[0]);
      if(location==="motor_control.c:127")parts.push(`${pxText("第 127 行判断 i_peak")} > i_limit。`);
      if(location==="motor_control.c:128")parts.push(pxText("第 128 行写入过流故障码。"));
      if(location==="motor_control.c:129")parts.push(pxText("第 129 行调用 pwm_disable()。"));
    }
    if(c.fault===false)parts.push(pxText("PC {0}，motor.fault 仍为 0。单步核对写回，再跟进 pwm_disable()。",c.pc));
    else if(c.fault===true)parts.push(pxText("motor.fault 已置位。{0}",c.enabled?pxText("单步检查 PWM_CTRL.EN 是否清零。"):pwm(c)));
    return parts.join("");
  }

  function readAttachment(e,c) {
    const text=e.text;
    if(e.kind==="指令"){
      const [where,asm,path]=text.split(" · ");
      const operation=!c.local&&!c.hardware&&role(asm,basename(path));
      const position=c.running?pxText(" 这是浏览位置，运行时未读取 PC。"):
        c.pc && where.toLowerCase()!==c.pc.toLowerCase()?pxText(" 当前{0} 仍在 {1}。",c.local?pxText("游标"):" PC",c.pc):"";
      return where+" · "+asm+"。"+(operation?operation+"。":explain(asm,c.local))+position;
    }
    if(c.hardware) return e.kind==="源码" && !c.running ? pxText("引用 {0}，当前停在 {1}。",text,c.location) : pxText("引用读数为 {0}。",text);
    if(e.kind==="波形"){
      const value = /i_meas ([-.\d]+)/.exec(text);
      const time = /([.\d]+) ms/.exec(text);
      if(!value||!Number.isFinite(c.limit))return pxText("用双游标对比采样窗口的实测与参考电流。");
      const delta=Number(value[1])-c.limit;
      return (time?time[0]+pxText(" 时"):"")+pxText("实测 ")+amps(value[1])+"，"+(delta>0?pxText("超过阈值 "):pxText("距阈值还差 "))+amps(Math.abs(delta))+"。";
    }
    if(e.kind==="RTT"){
      const warn=/\[WARN\].*i_peak\s*=\s*([\d.]+)\s*A\s*>\s*([\d.]+)/.exec(text);
      return warn?pxText("RTT 告警记录的峰值比阈值高 {0}，可与采样窗口交叉检查。",amps(Number(warn[1])-Number(warn[2]))):
        pxText("已引用 RTT 中的 {0} 消息。日志时间和采样游标使用不同的时间基准。",text.match(/\[\w+\]/)?.[0]||pxText("通道"));
    }
    if(e.kind==="源码"){
      const code=text.slice(text.indexOf(" · ")+3);
      if(!c.local && /PWM_CTRL|pwm_disable|pwm_on/.test(code))return pwm(c);
      if(!c.local && /i_peak|i_limit|FAULT_OVERCURRENT/.test(code))return current(c)+pxText("可单步核对分支落点和故障位写回。");
      return pxText("引用的是 {0}，当前{1}在 {2}。",text.split(" · ")[0],c.local?pxText("游标"):pxText("停机位置"),c.location);
    }
    if(e.kind==="内存")return pxText("该行按小端方式解码，所选值为 {0}。",text.split(" · ").slice(2).join(" · "));
    return pxText("引用读数为 {0}。",text.split(" · ").slice(1).join(" · "));
  }

  const bindingQuestion=/绑定|设备|板卡|架构|镜像|\b(?:device|board|architecture|image|ELF|ISA)\b/i;
  const compareQuestion=/对比|不同|前后|变化|差异|没变|改变|compar(e|ison)|diff(erence)?s?|chang(ed|es)/i;
  const waveQuestion=/采样|示波|波形|通道|频率|周期|峰峰|三角|方波|sampl(e|ing)|waveform|oscilloscope|channel|frequency|peak.to.peak/i;
  function describeValues(c,selected,registers) {
    const label=registers?pxText("寄存器"):pxText("变量");
    return label+" #"+c.stop+" · "+selected.map(([key,value])=>{
      const other=registers && alias(key,c.machine);
      const name=other?key+" ("+other+")":key;
      const text=Number.isInteger(value) && value>=0 && value<=0xffffffff?address(value)+" ("+value+")":value;
      return name+" = "+text;
    }).join("，")+"。";
  }
  function namedValues(q,stop){
    const names=new Set(q.toLowerCase().match(/\$?\b[a-z_]\w*(?:\.\w+|\[\d+\])*/g));
    const regs=/寄存器|\bregisters?\b/i.test(q),vars=/变量|\bvariables?\b/i.test(q);
    const readings=[];
    // Never merge the two maps. For a bare ambiguous name, identify both.
    const globals=Object.entries(stop.variables).filter(([key])=>names.has(key.toLowerCase()));
    const bank=cpu.forMachine(stop.machine??243);
    const registers=Object.entries(stop.registers).filter(([key])=>
      [key,...(bank?.aliases(key)??[])].some(s=>s && (names.has("$"+s)||(!(vars&&!regs) && names.has(s)))));
    if(globals.length && (!regs || vars))readings.push(describeValues(stop,globals,false));
    if(registers.length)readings.push(describeValues(stop,registers,true));
    for(const token of names){
      if(!token.startsWith("$") && (!regs || globals.length))continue;
      const hint=bank?.unknownArgument(token);
      if(hint)readings.push(hint);
    }
    return readings.join("\n");
  }
  function answer(q,items,c,before) {
    if(c.hardware) {
      if(items.length && (!q || /引用|证据|附件|选中|selected|attached|reference/i.test(q)))
        return items.map(e=>readAttachment(e,c)).join(" ");
      // Resolve complete symbol names and register aliases before interpreting
      // embedded words like RAM, RTT or ISA as a request for another view.
      const stop=c.running?(c.lastStop && {machine:c.machine,...measured(c.lastStop)}):c;
      if(stop && !compareQuestion.test(q) && !(c.running && waveQuestion.test(q))){
        const text=namedValues(q,stop);
        if(text)return (c.running?pxText("运行中。以下读数来自上次停机。"):"")+text;
      }
      if(bindingQuestion.test(q))return binding(c);
    }
    if(c.hardware && c.instruments) {
      const pinned=items.find(e=>e.windowId!=null);
      const selected=pinned && [c.instruments.cited,c.instruments.capture].find(frame=>frame?.id===pinned.windowId);
      if(pinned && !selected)return readAttachment(pinned,c);
      const report=instrumentAnswer(q,selected?{...c.instruments,capture:selected}:c.instruments,c);
      if(report) return report;
      if(c.running && c.lastStop && /寄存器|\bregisters?\b/i.test(q))
        return pxText("运行中。以下寄存器来自上次停机。{0}",hardwareAnswer(q,[],{...c,...measured(c.lastStop)}));
      if(c.running && items.length) return items.map(e=>readAttachment(e,c)).join(" ");
    }
    if(c.hardware && /探针|\bprobe\b/i.test(q))return binding(c);
    if (c.running) return summary(c);
    const prior=[...new Set(items.map(e=>e.stop).filter(s=>s!=null&&s!==c.stop))];
    const note=prior.length?pxText("旧引用来自 #{0}，当前为 #{1}。",prior.join("、#"),c.stop):"";
    return note+respond(q,items,c,before||c.previous);
  }

  function instrumentAnswer(q,{memory,rtt,capture,protocol,sampleVariables,watch,rtos,peripherals},session) {
    const result=[];
    if(/外设|位域|\b(?:svd|peripheral)\b/i.test(q)){
      const rows=peripherals?.rows??[];
      result.push(rows.length?rows.slice(-8).map(r=>pxText("外设 · {0} @ {1} = {2}{3}{4}",r.name,address(r.address),address(r.value),r.previous!=null?pxText("，上次 {0}",address(r.previous)):"",r.fields.length?" · "+r.fields.map(f=>f.name+"="+(f.label??f.value)).join("，"):"")).join("\n"):
        pxText("尚未读取外设寄存器。在底部“外设”中选择寄存器并点击“读取”。"));
    }
    const currentTask=/(?:当前|正在运行|正在执行|运行中).{0,4}(?:任务|线程)|谁在运行|current\s+(?:task|thread)/i.test(q);
    if(rtos && (currentTask || /任务|线程|调度|可用堆|栈余量|阻塞|互斥|信号量|队列|同步对象|定时器|\b(?:rtos|tasks?|threads?|timers?|mutex|semaphores?|queues?)\b/i.test(q) ||
        [rtos.kernel,rtos.label].some(name=>name && q.toLowerCase().includes(name.toLowerCase())))){
      if(!rtos.tasks)result.push(pxText.value(rtos,"error")||pxText.value(rtos,"unavailable")||pxText("在 RTOS 面板点“读取”后可查看 {0} 现场。",rtos.label));
      else if(currentTask)result.push(tasks.currentSummary(rtos,session));
      else {
        const byName=t=>t.name && q.toLowerCase().includes(t.name.toLowerCase()) ||
          Number.isInteger(t.tcb??t.address) && q.toUpperCase().includes(address(t.tcb??t.address).toUpperCase());
        const selected=rtos.tasks.filter(byName);
        const list=selected.length?selected:rtos.tasks.slice().sort(tasks.currentFirst(rtos));
        const synchronizing=/等待|阻塞|互斥|信号量|队列|同步对象|\b(?:mutex|semaphores?|queues?)\b/i.test(q);
        const timers=/定时器|\btimers?\b/i.test(q);
        const rows=[];
        if(synchronizing){
          const objects=rtos.objects??[];
          const matches=objects.filter(o=>byName(o)||
            selected.some(t=>o.ownerTcb===t.tcb || o.waitingTcbs?.includes(t.tcb)));
          rows.push(...(matches.length?matches:objects).slice(0,12).map(o=>tasks.objectSummary(o,rtos)));
          if(!objects.length)rows.push(pxText("本次读取没有同步对象信息。"));
        }
        if(timers){
          const records=rtos.timers??[];
          const matches=records.filter(byName);
          rows.push(...(matches.length?matches:records).slice(0,12).map(tasks.timerSummary));
          if(!records.length)rows.push(pxText("本次读取没有定时器信息。"));
        }
        if(!synchronizing&&!timers || /任务|线程|阻塞|\b(?:tasks?|threads?)\b/i.test(q))
          rows.push(...list.slice(0,12).map(tasks.summary));
        result.push([rtos.label+" · "+rtos.tasks.length+pxText(" 个")+tasks.noun(rtos),rtos.phase==="paused"?pxText("停机 #{0}",rtos.stop):pxText("运行中分次读取"),
          rtos.tickCount==null?null:"Tick "+rtos.tickCount,rtos.heapFree==null?null:pxText("可用堆 {0} B",rtos.heapFree),
          rtos.error?pxText("上次读取 · {0}",rtos.error):rtos.warning].filter(Boolean).join(" · ")+"\n"+rows.join("\n"));
      }
    }
    if(/实时变量|实时监视|live\s*(?:variables?|watch)/i.test(q) && watch){
      if(watch.valid===false && watch.rows.length)result.push(pxText("读取失败，以下是上次有效值。"));
      result.push(watch.rows.length?`${pxText("实时变量 · 第 {0} 次读取",watch.count)}
${watch.rows.map(r=>
        r.unavailable?r.name+" · "+r.unavailable:r.name+" = "+r.text+pxText(" · 变化 ")+r.changes+pxText(" 次")+(r.window?pxText(" · 窗口 #{0}",r.window):"")).join("\n")}`:
        watch.error||pxText("尚无实时读数，在“变量监测 → 实时变量”选择变量后点击“读取一次”。"));
    }
    if(/\bRTT\b|回显|日志|终端|\b(?:logs?|terminal)\b/i.test(q) && rtt) {
      if(rtt.ready===false) result.push(pxText.value(rtt,"status")||pxText("当前 ELF 的 RTT 尚未就绪。"));
      else {
        const sent=rtt.entries.findLast(e=>e.dir==="tx");
        const reply=sent && rtt.entries.find(e=>e.dir==="rx" && e.time>=sent.time && e.text.includes(sent.text.trim()));
        const recent=[...new Set([sent,reply,...rtt.entries.slice(-2)].filter(Boolean))]
          .map(e=>e.dir.toUpperCase()+" "+(rtt.peek?e.text.trim().split(/\r?\n/).at(-1).slice(-120):e.text.trim().slice(0,120))).join(" · ");
        if(rtt.peek) result.push(pxText("RTT {0} · 只读预览 {1} B，板端读指针 {2}。{3}",rtt.upChannel??0,rtt.rx,rtt.readOffset,recent||pxText("暂无数据。")));
        else result.push(pxText("RTT {0}{1} · 接收 {2} B，发送 {3} B。{4}",rtt.upChannel??0,rtt.downChannel!=null && rtt.upChannel!==rtt.downChannel?" ↓"+rtt.downChannel:"",rtt.rx,rtt.tx,recent||pxText("当前没有缓存日志。")));
      }
    }
    if(waveQuestion.test(q)) {
      if(!capture && sampleVariables?.length===0) result.push(pxText("请在示波器或周期采样中选择通道。"));
      else if(!capture) result.push(pxText("尚无波形，先在示波器中采集一个窗口。"));
      else {
        const lines=Object.entries(capture.stats).map(([name,s])=>name+" "+s.min+"–"+s.max+
          pxText("，峰峰值 ")+s.peak_to_peak+(s.frequency_hz?pxText("，估计 {0} Hz",s.frequency_hz):""));
        result.push(pxText("窗口 #{0} · {1} Hz，{2} 点，迟到 {3} 帧。{4}。",capture.id,capture.hz??"—",capture.count,capture.late,lines.join("。")));
      }
    }
    if(/内存|\b(?:RAM|memory)\b|0x[\da-f]{5,}/i.test(q) && memory) {
      const start=Number(q.match(/0x[\da-f]{5,}/i)?.[0]??memory.address);
      const i=start-memory.address;
      const bytes=Uint8Array.from(memory.bytes);
      const view=new DataView(bytes.buffer);
      const values=[];
      for(let k=i;k>=0 && k+4<=bytes.length && values.length<4;k+=4)
        values.push(address(start+k-i)+" = "+view.getUint32(k,true));
      const ascii=String.fromCharCode(...bytes.slice(i,i+16)).match(/^[ -~]{4,}/)?.[0];
      if(memory.valid===false)result.push(pxText("读取失败，以下是上次有效值。"));
      result.push(values.length?pxText("内存 · {0}{1}{2} · 小端 u32，{3}。",memory.phase==="attached"?pxText("按需读取"):memory.phase==="running"?pxText("运行时"):pxText("停机 #{0}",memory.stop),memory.access==="bus" || memory.coherence==="unknown"?pxText(" · 总线视图，可能与 CPU 缓存不同"):memory.access==="progbuf"?" · CPU":"",ascii?" · ASCII “"+ascii+"”":"",values.join("，")):pxText("地址超出已读取的内存窗口。"));
    }
    if(/加速|协议|吞吐/.test(q) && protocol)
      result.push(pxText("ProbeX{0} · 寄存器批读 {1} 次，{5} {2} B，{6} 采集 {3} 个窗口、{4} 点。",protocol.version?pxText(" 协议 {0}",protocol.version):"",protocol.registerReads,protocol.readBytes,protocol.captures,protocol.samples,protocol.memoryPath??"SBA",protocol.sampleCommand??"0x2D"));
    return result.join("\n");
  }

  function binding(c) {
    return [c.probe,c.board,c.part,c.core,c.link&&c.clock&&c.link+" "+c.clock+" MHz",
      c.image.name,c.image.isa,c.rttAddress!=null && "RTT "+address(c.rttAddress),
      (c.instruments?.sampleVariables??c.samples)?.map(s=>s.name+" @ "+address(s.address)).join("，")].filter(Boolean).join(" · ")+
      (c.image.entry!=null?pxText("。入口 {0}",address(c.image.entry)):"")+"。";
  }

  function hardwareAnswer(q,items,c) {
    if (/下一步|如何验证|怎么验证/.test(q)) return instruction(c)+pxText("点击「单步并对比」可检查执行后的寄存器和变量。");
    let selected=[];
    if (/寄存器|\bregisters?\b/i.test(q)) selected=Object.entries(c.registers);
    else if (/变量|内存|\bvariables?\b/i.test(q)) selected=Object.entries(c.variables);
    if (selected.length) return describeValues(c,selected,/寄存器|\bregisters?\b/i.test(q));
    if (/\bx\d+\b|寄存器|变量|内存/i.test(q)) return pxText("本次停机未读取所问的值。{0}",summary(c));
    if (items.length) return items.map(e=>readAttachment(e,c)).join(" ");
    return summary(c)+instruction(c);
  }

  function respond(q,items,c,before) {
    if (!c.local && !c.hardware && /过流|过载|阈值|故障|触发保护|FAULT_OVERCURRENT|overcurrent/i.test(q) &&
        (items.length || /为什么|原因|为何|如何|怎么|指令|分析故障|why|reason|cause|explain/i.test(q)))
      return diagnosis(items,c);
    if (items.length && (!q || /引用|选中|这些|证据|附件|这条|这行|selected|attached|reference/i.test(q)))
      return items.map(e=>readAttachment(e,c)).join(" ");
    if (!c.local && compareQuestion.test(q)) return compare(before,c);
    if (/汇编|指令|反汇编|机器码|mnemonic|instruction|assembly|opcode/i.test(q)) {
      const selected=items.find(e=>e.kind==="指令");
      return selected?readAttachment(selected,c):instruction(c);
    }
    if (c.local || (!c.hardware && /镜像|绑定|ELF|架构|ISA/i.test(q)))
      return [c.image.name,c.core,c.image.isa].filter(Boolean).join(" · ")+"。"+
        (c.image.entry!=null?pxText("入口 {0}。",address(c.image.entry)):"")+pxText("当前映射到 ")+c.location+"。";
    if (/调用|栈|stack/i.test(q)){
      const frames=c.stack?.slice().reverse().map(f=>f.function||f.file).filter(Boolean);
      return frames?.length?pxText("调用路径为 {0}。当前帧在 {1}。",frames.join(" → "),c.location):pxText("当前停点未记录调用栈。");
    }
    if (c.hardware) return hardwareAnswer(q,items,c);
    if (/下一步|运行至|运行到|如何验证|怎么验证|计划|next step|run to|verify/i.test(q)) {
      if (c.enabled && basename(c.file)!=="pwm.c" && c.canPropose)
        return pxText("运行到 pwm_disable() 入口，停在 pwm.c:54。随后单步，先看 PWM_CTRL.EN，再看 motor.pwm_on。");
      return pwm(c)+pxText("可以点「单步并对比」验证下一条语句。");
    }
    if (/寄存器|内存|RTT|日志/i.test(q)) {
      const reference=items.find(e=>[pxText("寄存器"),pxText("内存"),"RTT"].includes(e.kind));
      if(reference) return readAttachment(reference,c);
    }
    if (/PWM|关断|使能|寄存器|pwm_on/i.test(q)) return pwm(c);
    if (/采样|波形|电流|过流|峰值|ADC|干扰|waveform|current|peak/i.test(q)){
      const wave=items.find(e=>e.kind==="波形");
      if(wave)return readAttachment(wave,c);
      const x=c.sample;
      return current(c)+(Number.isFinite(x?.i_ref_A)?pxText("在 {0} ms 处，参考电流为 {1}。",x.time_ms,amps(x.i_ref_A)):"")+
        pxText("可用独立电流测量区分实际过流和采样干扰。");
    }
    if (items.length) return items.map(e=>readAttachment(e,c)).join(" ");
    return (c.reason||pxText("停机"))+" · "+c.location+" · "+c.pc+"。"+summary(c);
  }
  function snapshotText(state) {
    // Keep measurements out of the repeated JSON string during streaming.
    // Materialize the complete, current snapshot only when the user opens it.
    if(!state.instruments || !state.snapshot)return state.snapshot;
    const data=JSON.parse(state.snapshot);
    data.instruments=state.instruments;
    data.sample_variables=state.instruments.sampleVariables;
    return JSON.stringify(data,null,2);
  }
  return {intervalSummary,snapshotText,context,comparison,compare,evidence,instruction,summary,answer,address,alias};
})();
if (typeof module!=="undefined") module.exports = assistant;
