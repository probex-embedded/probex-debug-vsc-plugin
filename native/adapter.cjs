"use strict";
const {text:pxText}=require("../prototype/i18n.js");

// Inline DAP transport. Only the recorded execution path is simulated. The
// source coordinates, addresses and instruction bytes come from the bound ELF.
const path = require("node:path");
const { RecordedSession, ImageSession } = require("./playback.cjs");
const { compilePoint } = require("./rules.cjs");
const { trace, sources, frameName, pointKey, pwmEntry, hex } = require("../prototype/session.js");

const THREAD = 1;
const capabilities = {
  supportsConfigurationDoneRequest: true,
  supportsEvaluateForHovers: true,
  supportsTerminateRequest: true,
  supportsReadMemoryRequest: true,
  supportsDisassembleRequest: true,
  supportsBreakpointLocationsRequest: true,
  supportsInstructionBreakpoints: true,
  supportsSteppingGranularity: true,
  supportsLoadedSourcesRequest: true,
  supportsModulesRequest: true,
  supportsConditionalBreakpoints: true,
  supportsHitConditionalBreakpoints: true,
  supportsLogPoints: true,
};

const normalize = p => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
const location = (target, file) => ({ name: path.basename(file), path: target.paths[file] });
const variable = (name, value, type, address, ref = 0) => ({
  name, value: String(value), type, evaluateName: name, variablesReference: ref,
  ...(address !== undefined && { memoryReference: hex(address) }),
});

function values(target, scene, ref) {
  const { ram, rv } = target;
  const pwm = rv ? ram + 20 : 0x40380000;
  switch (ref) {
    case 1: return [
      variable("raw_peak", 3072, "uint16_t", ram),
      variable("i_peak", "3.84", "float", ram + 4),
      variable("i_limit", "3.20", "float", ram + 8),
    ];
    case 2: return [
      variable("motor", "{ … }", "motor_t", ram + 4, 4),
      variable("PWM_CTRL", hex(+scene.pwmOn), "volatile uint32_t", pwm),
    ];
    case 3: {
      const sp = rv ? 0x3ffe0 : target.id === "cm4" ? 0x080fefe0 : 0x080fcfe0;
      const regs = rv ? { pc: scene.pc, sp, s0: ram, a3: ram, a4: +scene.fault, a5: pwm, mstatus: 0x1888 }
                      : { PC: scene.pc, SP: sp, R1: 3072, R3: +scene.pwmOn, R4: ram, R5: pwm, xPSR: 0x21000000 };
      return Object.entries(regs).map(([key, n]) => variable(key, hex(n), "uint32_t"));
    }
    case 4: return [
      variable("i_peak", "3.84", "float", ram + 4),
      variable("i_limit", "3.20", "float", ram + 8),
      variable("fault", scene.fault ? "FAULT_OVERCURRENT" : "FAULT_NONE", "uint32_t", ram + 12),
      variable("pwm_on", scene.pwmFlag, "bool", ram + 16),
    ].map(v => ({ ...v, evaluateName: "motor." + v.name }));
    default: return [];
  }
}

function readMemory(target, scene, { memoryReference, offset = 0, count }) {
  const address = Number(memoryReference) + offset;
  if (!Number.isSafeInteger(address) || address < 0 || address > 0xffffffff ||
      !Number.isInteger(count) || count < 0 || count > 65536) throw Error(pxText("无效的内存范围"));
  if (!target.local && address >= target.ram && address < target.ram+512) {
    const ram = Buffer.alloc(512);
    ram.writeUInt16LE(3072);
    ram.writeFloatLE(3.84, 4);
    ram.writeFloatLE(3.20, 8);
    ram.writeUInt32LE(+scene.fault, 12);
    ram.writeUInt32LE(+scene.pwmFlag, 16);
    if (target.rv) ram.writeUInt32LE(+scene.pwmOn, 20);
    ram.write("motor-control", 32);
    ram.writeFloatLE(3.84, 64);
    ram.writeFloatLE(1.56 + 0.98 * Math.cos(0.55), 68);
    const start = address - target.ram;
    return memory(ram.subarray(start,start+count));
  }
  if (!target.local && !target.rv && address === 0x40380000)
    return memory(Buffer.from([+scene.pwmOn,0,0,0]).subarray(0,count));
  // Include code bytes up to the first gap between executable sections.
  const chunks = [];
  let cursor = address;
  for (const { address: pc, size, bytesHex } of target.image.instructions) {
    if (cursor >= address + count || pc > cursor) break;
    if (cursor >= pc + size) continue;
    chunks.push(Buffer.from(bytesHex.replaceAll(" ", ""), "hex").subarray(cursor - pc));
    cursor = pc + size;
  }
  return memory(Buffer.concat(chunks).subarray(0,count));

  function memory(data) {
    return {address:hex(address),data:data.toString("base64"),unreadableBytes:count-data.length};
  }
}

function disassemble(target, { memoryReference, offset = 0, instructionOffset = 0, instructionCount }) {
  const code = target.image.instructions;
  const pc=Number(memoryReference)+offset;
  const address=target.image.machine===40?pc-pc%2:pc;
  let index=0,end=code.length;
  while(index<end){
    const mid=index+Math.floor((end-index)/2);
    if(code[mid].address<address)index=mid+1;
    else end=mid;
  }
  if (code[index]?.address!==address || !Number.isSafeInteger(instructionOffset) ||
      !Number.isSafeInteger(instructionCount) || instructionCount < 0)
    throw Error(pxText("该地址或指令范围不在当前 ELF 中"));
  // VS Code asks for a fixed number of rows on both sides of the PC.
  const instructions = Array.from({ length: instructionCount }, (_, i) => {
    const pos = index + instructionOffset + i;
    const row = code[pos];
    if (!row) {
      const address = pos < 0 ? code[0].address + 2 * pos : code.at(-1).address + code.at(-1).size + 2 * (pos - code.length);
      return { address: hex(address), instruction: "", presentationHint: "invalid" };
    }
    const file = target.local || target.hardware ? row.file : row.file?.split(/[\\/]/).pop();
    return {
      address: hex(row.address), instructionBytes: row.bytesHex,
      instruction: (row.mnemonic + " " + (row.operands || "")).trim(), symbol: row.symbolLabel,
      ...(file && target.paths[file] && { location: location(target, file), line: row.line, column: 1 }),
    };
  });
  return { instructions };
}

class ProbeAdapter {
  constructor(vscode, target, onChange = () => {}) {
    this.target = target;
    const resume = target.request==="attach" ? target.resume : undefined;
    this.session = target.local ? new ImageSession(target,resume) : new RecordedSession(target,resume);
    this.session.record("VS Code", [target.probe.name, target.board, target.access, target.image.name].join(" · "));
    this.onChange = onChange;
    this.out = new vscode.EventEmitter();
    this.onDidSendMessage = this.out.event;
    this.seq = 0;
    this.ready = false;
    this.points = new Map();
    const add = (file,line,address,column=1) => {
      if (!this.points.has(file)) this.points.set(file,new Map());
      this.points.get(file).set(line,{file,line,address,column,id:++this.lastId});
    };
    this.lastId=0;
    if (target.local) {
      for(const [file, lines] of target.lines)
        for (const [line,address] of lines) add(file,line,address);
    } else {
      trace.forEach(([file, line], i) => {
        const {lines,start}=sources[file];
        add(file,line,target.addresses[i],lines[line-start].search(/\S/)+1);
      });
    }
    this.byPath = new Map();
    this.insight = new Set();
    this.native = new Set();
  }

  event(event, body = {}) {
    this.out.fire({ type: "event", seq: ++this.seq, event, body });
  }

  fileOf(source) {
    if (!source?.path) return;
    return Object.keys(this.target.paths).find(name => normalize(this.target.paths[name]) === normalize(source.path));
  }

  pointsChanged() {
    this.session.revision++;
    if (this.session.phase === "running") this.schedule();
    if (this.ready) this.onChange(this);
  }

  breakpoints({source,breakpoints,lines}) {
    const file=this.fileOf(source);
    const {breaks}=this.session;
    const previous=this.byPath.get(file)??new Set();
    const active=new Set();
    let changed=false;
    const result=(breakpoints??(lines||[]).map(line=>({line}))).map(spec=>{
      const {line}=spec;
      const point=this.points.get(file)?.get(line);
      if (!point) return {verified:false,line,message:this.target.local?pxText("此处没有对应指令"):pxText("此行未包含在示例轨迹中")};
      if (this.target.local && (spec.condition || spec.hitCondition || spec.logMessage))
        return {verified:false,line,message:pxText("本地镜像仅支持位置标记")};
      const key=pointKey(file,line);
      try {
        const next=compilePoint(spec,point.id);
        if (breaks.get(key)?.spec!==next.spec) {
          breaks.set(key,next);
          changed=true;
        }
        active.add(key);
        return {verified:true,id:point.id,line,source:location(this.target,file)};
      } catch(error) {
        return {verified:false,line,message:error.message};
      }
    });
    for(const key of previous) if (!active.has(key)) {breaks.delete(key);changed=true}
    this.byPath.set(file,active);
    return {body:{breakpoints:result},changed};
  }

  supportsAddress(address) {
    return this.target.local ? this.target.byAddress.has(address) : this.target.traceAddresses.has(address);
  }

  // The native disassembly editor replaces its entire set on each request.
  // Insight markers remain independently addressable across that replacement.
  syncInstructions() {
    const points=this.session.instructionBreaks;
    let changed=false;
    for (const address of points.keys()) {
      if (!this.insight.has(address) && !this.native.has(address)) {
        points.delete(address);
        changed=true;
      }
    }
    for(const address of [...this.native,...this.insight]) if(!points.has(address)) {
      points.set(address,{id:++this.lastId});
      changed=true;
    }
    return changed;
  }

  toggleInstruction(address) {
    if(!this.ready || !this.supportsAddress(address)) return false;
    if(this.native.has(address) && !this.insight.has(address)) return false;
    if(this.insight.has(address)) this.insight.delete(address);
    else this.insight.add(address);
    if(this.syncInstructions()) this.pointsChanged();
    return true;
  }

  setInstructions(requested) {
    const addresses=requested.map(b=>Number(b.instructionReference)+(b.offset??0));
    this.native=new Set(addresses.filter((a,i)=>this.supportsAddress(a) && !requested[i].condition && !requested[i].hitCondition));
    const changed=this.syncInstructions();
    const breakpoints=addresses.map((a,i)=>{
      const b=requested[i];
      if(b.condition || b.hitCondition) return {verified:false,message:pxText("请在源码行设置条件")};
      if(!this.native.has(a)) return {verified:false,message:pxText("当前预览路径没有这个指令边界")};
      return {verified:true,id:this.session.instructionBreaks.get(a).id,instructionReference:hex(a)};
    });
    return {body:{breakpoints},changed};
  }

  stack({ startFrame = 0, levels = 0 }) {
    const pc=this.session.scene.pc;
    let frames;
    if(this.target.local) {
      const row=this.target.byAddress.get(pc);
      const source=this.target.paths[row.file] && location(this.target,row.file);
      frames=[{id:1,name:pxText("镜像 · {0}",row.symbolLabel||hex(pc)),source,
        line:source?row.line:0,column:source?1:0,instructionPointerReference:hex(pc)}];
    } else {
      frames=this.session.frames.map(([file,line],i)=>{
        const point=this.points.get(file).get(line);
        return {id:i+1,name:frameName(file,line),source:location(this.target,file),
          line,column:point.column,instructionPointerReference:hex(i===0?pc:point.address)};
      });
    }
    return {stackFrames:frames.slice(startFrame,levels?startFrame+levels:undefined),totalFrames:frames.length};
  }

  locals(frameId = 1) {
    const frame = this.session.frames[frameId - 1];
    return !this.target.local && !!frame && frameName(...frame) === "check_current";
  }

  // Only the recorded example supplies simulated data. Use the very same
  // names and values as its DAP scope, normalized by the selected CPU bank.
  get cpuSample() {
    if(this.target.local)return;
    const {target,session}=this;
    const cpu=require("./cpu-registers.js").forMachine(target.image.machine);
    const sample=s=>s && {stop_id:s.stop,registers:Object.fromEntries(
      values(target,s,3).map(({name,value})=>[cpu.normalize(name),Number(value)]))};
    return {scene:sample(session.stops[0]),previous:sample(session.stops[1])};
  }

  variables(ref) {
    const t=this.target;
    if(!t.local) return values(t,this.session.scene,ref);
    if(ref!==5) return [];
    const pc=this.session.scene.pc;
    const row=t.byAddress.get(pc);
    return [variable("cursor",hex(pc),"address",pc),variable("instruction",[row.mnemonic,row.operands].join(" "),"ELF"),
      variable("entry",hex(t.entry),"address",t.entry),variable("isa",t.image.isa,"string")];
  }

  evaluate({ expression, frameId }) {
    const text=expression.trim();
    const name = text.replace(/^\$/, "");
    if(!this.target.local && text.startsWith("$")){
      const bank=require("./cpu-registers.js").forMachine(this.target.image.machine);
      const key=bank.normalize(name);
      const reg=this.variables(3).find(v=>bank.normalize(v.name)===key);
      if(!reg)throw Error(bank.unknownArgument(name)??pxText("示例未记录此表达式"));
      return {result:reg.value,type:reg.type,variablesReference:0};
    }
    const groups = this.target.local?[5]:this.locals(frameId) ? [1, 2, 3, 4] : [2, 3, 4];
    const found = groups.flatMap(ref => this.variables(ref)).find(v => v.evaluateName === name);
    if (!found) {
      const symbols=this.target.image.symbols.filter(s=>s.name===name);
      if(symbols.length===1) return {result:hex(symbols[0].address),type:"ELF symbol address",
        variablesReference:0,memoryReference:hex(symbols[0].address)};
      throw Error(this.target.local?pxText("请使用镜像符号或 cursor"):pxText("示例未记录此表达式"));
    }
    return { result: found.value, type: found.type, variablesReference: found.variablesReference,
      memoryReference: found.memoryReference };
  }

  get canApprove() {return this.ready && this.session.canPropose}

  approve(identity) {
    if (!this.canApprove || this.session.identity !== identity) return false;
    this.session.record(pxText("你"), pxText("运行至 pwm_disable，限本次"));
    this.run(true);
    return true;
  }

  aiStep(identity) {
    const s=this.session;
    if(!this.ready || s.phase!=="paused" || s.identity!==identity || this.target.local) return false;
    s.record("AI",pxText("单步对比 · {0}",hex(s.scene.pc)));
    this.step("next",true);
    return true;
  }

  continued() {this.event("continued",{threadId:THREAD,allThreadsContinued:true})}

  visit(point) {
    const {source,instruction}=point;
    const hits=[];
    if (source && source.hit(this.session.sampleAt(point),text=>this.event("output",{category:"console",output:text+"\n"}))) hits.push(source.id);
    if (instruction) hits.push(instruction.id);
    return hits;
  }

  run(ai) {
    this.session.run(ai);
    this.continued();
    this.schedule();
    this.onChange(this);
  }

  schedule() {
    clearTimeout(this.timer);
    const s=this.session;
    const ai=s.owner==="ai";
    if(!ai && !s.breaks.size && !s.instructionBreaks.size) return;
    this.timer=setTimeout(()=>{
      const result=s.findNext("run",point=>this.visit(point),
        ai?s.pwmPosition:undefined);
      if(!result) return this.schedule();
      s.land(result);
      this.stopped("breakpoint",result.hits);
    },ai?1400:320);
  }

  step(kind,external=false) {
    if (!this.ready || this.session.phase!=="paused") return;
    const s=this.session;
    if(this.target.local) {
      const result=s.browse(kind);
      if(!result) {
        this.event("output",{category:"console",output:`${pxText("镜像预览 · 请先选择要跳转的断点或使用指令单步浏览。")}
`});
        this.stopped("pause");
        return;
      }
      this.continued();
      this.stopped(result.hits.length?"breakpoint":"step",result.hits);
      return;
    }
    if(external) this.continued();
    const result=s.findNext(kind,p=>this.visit(p));
    s.land(result);
    this.stopped(result.hits?"breakpoint":"step",result.hits);
  }

  pause() {
    const s=this.session;
    if (!this.ready || s.phase!=="running") return false;
    clearTimeout(this.timer);
    s.land({cursor:(s.cursor+1)%s.timeline.length,reason:pxText("手动暂停")});
    this.stopped("pause");
    return true;
  }

  stopped(reason,hits) {
    this.session.stopReason=reason;
    this.event("stopped",{reason,threadId:THREAD,allThreadsStopped:true,
      ...(hits?.length && {hitBreakpointIds:hits})});
    this.onChange(this);
  }

  handleMessage(request) {
    if (request.type!=="request") return;
    const {command,arguments:args={}}=request;
    const reply=(body={},message)=>this.out.fire({type:"response",seq:++this.seq,request_seq:request.seq,
      command,success:!message,body,message});
    const s=this.session,t=this.target;
    switch(command) {
      case "initialize":
        this.supportsInvalidatedEvent=args.supportsInvalidatedEvent===true;
        return reply(t.local?{...capabilities,supportsConditionalBreakpoints:false,
          supportsHitConditionalBreakpoints:false,supportsLogPoints:false}:capabilities);
      case "launch": case "attach":
        reply();
        this.event("initialized");
        return;
      case "configurationDone":
        reply();
        this.ready=true;
        s.record("ProbeX",s.reason+" · "+hex(s.scene.pc));
        this.stopped(t.request==="attach"?"pause":"entry");
        return;
      case "threads":
        return reply({threads:[{id:THREAD,name:t.core+" · "+t.access+(t.local?pxText(" · 镜像预览"):"")}]});
      case "setExceptionBreakpoints": return reply({breakpoints:[]});
      case "setBreakpoints": case "setInstructionBreakpoints": {
        const {body,changed}=command==="setBreakpoints"?this.breakpoints(args):this.setInstructions(args.breakpoints??[]);
        reply(body);
        if (changed) this.pointsChanged();
        return;
      }
      case "breakpointLocations": {
        const points=this.points.get(this.fileOf(args.source));
        return reply({breakpoints:[...points?.values()??[]].filter(p=>p.line>=args.line &&
          p.line<=(args.endLine??args.line)).map(({line,column})=>({line,column}))});
      }
      case "loadedSources":
        return reply({sources:Object.keys(t.paths).map(file=>location(t,file))});
      case "modules":
        return reply({modules:args.startModule>0?[]:[{id:t.binding,name:t.image.name,
          symbolStatus:t.image.mapped?pxText("DWARF 行表"):pxText("无行表")}],
          totalModules:1});
      case "disconnect":case "terminate":
        reply();
        this.end();
        return;
    }
    if(!this.ready) return reply({},pxText("尚未启动"));
    if(command==="pause") {
      reply();
      this.pause();
      return;
    }
    if(s.phase!=="paused") return reply({},pxText("请先暂停目标"));
    switch(command) {
      case "stackTrace":return reply(this.stack(args));
      case "scopes":
        return reply({scopes:t.local ? [{name:pxText("ELF · 只读镜像"),variablesReference:5,expensive:false}] : [
          ...(this.locals(args.frameId)?[{name:pxText("局部变量"),presentationHint:"locals",variablesReference:1,expensive:false}]:[]),
          {name:pxText("全局变量"),presentationHint:"globals",variablesReference:2,expensive:false},
          {name:pxText("寄存器"),presentationHint:"registers",variablesReference:3,expensive:true}
        ]});
      case "variables": {
        const start=args.start??0;
        return reply({variables:this.variables(args.variablesReference).slice(start,args.count?start+args.count:undefined)});
      }
      case "evaluate":case "disassemble":case "readMemory":
        try {
          return reply(command==="evaluate"?this.evaluate(args):
            command==="disassemble"?disassemble(t,args):readMemory(t,s.scene,args));
        }catch(error){return reply({},error.message)}
      case "continue":
        reply({allThreadsContinued:true});
        if(t.local) this.step("run");
        else this.run(false);
        return;
      case "next":case "stepIn":case "stepOut":
        reply();
        this.step(args.granularity==="instruction"?"instruction":{next:"next",stepIn:"into",stepOut:"out"}[command]);
        return;
      default:return reply({},pxText("原型暂不支持 {0}",command));
    }
  }

  end() {
    if (this.session.phase==="detached") return;
    clearTimeout(this.timer);
    this.ready=false;
    this.session.phase="detached";
    this.session.owner="human";
    this.session.record("VS Code",pxText("已分离"));
    this.event("terminated");
    this.onChange(this);
  }

  dispose() {
    this.end();
    this.out.dispose();
  }
}

module.exports={ProbeAdapter,capabilities,disassemble,variable,location};
