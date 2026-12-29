// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const fs=require("node:fs");
const path=require("node:path");
const {hex}=require("../prototype/session.js");
const {frameLabel}=require("./frames.cjs");
const {demangleCppSymbol}=require("./insight-live.cjs");
const {location,variable}=require("./adapter.cjs");

const {architecture}=require("./architectures.cjs");
const CpuRegisters=require("./cpu-registers.js");
let compiled;
class Insight {
  static async load(bytes,rows) {
    compiled??=WebAssembly.compile(await fs.promises.readFile(path.join(__dirname,"insight-debug.wasm")));
    const engine=new Insight();
    engine.wasm=new WebAssembly.Instance(await compiled).exports;
    engine.call("index",bytes);
    engine.call("instructions",require("./source-index.cjs").instructionIndex(rows));
    return engine;
  }
  call(name,data) {
    const w=this.wasm, input=Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data));
    const ptr=w.reserve_input(input.length);
    new Uint8Array(w.memory.buffer,ptr,input.length).set(input);
    const length=w[name]();
    if(!length)throw Error(pxText("Insight 无法解析调试信息 · {0}",name));
    if(name!=="index" && name!=="instructions")return JSON.parse(Buffer.from(w.memory.buffer,w.output(),length).toString());
  }
}

function display(v,format) {
  if(v.reason)return ({noLocation:pxText("无调试位置"),outsideRange:pxText("超出有效范围")})[v.reason]??pxText("当前值不可用");
  if(v.array)return "["+v.array.count+"]";
  if(v.localFields)return "{…}";
  if(format?.hex && v.bitsHigh!=null)
    return hex(v.bitsHigh)+(v.raw>>>0).toString(16).padStart(8,"0").toUpperCase();
  if(v.scalarKind==="pointer" || format?.hex)return hex(v.raw);
  const b=Buffer.alloc(8);
  b.writeUInt32LE(v.raw);
  if(v.bitsHigh!=null){b.writeUInt32LE(v.bitsHigh,4);return String(b.readDoubleLE())}
  if(v.scalarKind==="float")return String(b.readFloatLE());
  if(v.scalarKind==="int")return String(b.readIntLE(0,v.byteSize));
  return String(v.raw);
}
function page(rows,{start=0,count=0}) {
  return rows.slice(start,count>0?start+count:undefined);
}

// Handles belong to exactly one stop. Only executable source locations from
// this image are used: a basename alone cannot identify a compilation unit.
class DebugInfo {
  constructor(target,board) {
    this.t=target;
    this.board=board;
    this.engine=target.debugIndex;
    this.arch=architecture(target.image.machine);
    this.nextFrame=1;
    this.nextRef=3; // Global variables and live registers use 1 and 2.
  }
  async tailReturn(pc,scene){
    const {tailRegister}=this.plan;
    const base=tailRegister==null?undefined:this.arch.registers[tailRegister];
    const link=this.arch.register("ra");
    const regs=scene.pc===pc?scene.registers:await this.board.registers(base?[link,base]:[link]);
    const destination=await this.engine.call("tail_return",[pc,regs[link],base && regs[base]]);
    if(destination!=null && this.t.byAddress.has(destination))return destination;
  }
  async capture(scene,{edit=false}={}) {
    // VS Code may ask for scopes before it fetches the refreshed stack.
    // Carry only frame identities across an edit, never old values or nodes.
    if(!edit || !this.editFrames)this.editFrames=new Map();
    if(edit){
      for(const [task,frames] of [[undefined,this.frames??[]],...(this.saved??[])]){
        this.editFrames.set(task,frames.map(({id,address,sp,cfa})=>({id,address,sp,cfa})));
      }
    }
    this.nodes=new Map();
    this.lazyGlobals=new Map();
    this.objects=new Map();
    this.groups=new Map();
    this.memory=[];
    this.frames=[];
    this.saved=new Map();
    this.frameById=new Map();
    this.out=undefined;
    this.plan=undefined;
    this.active=false;
    const regs=this.arch.registers.map(k=>scene.registers[k]);
    const sp=scene.registers[this.arch.stackPointer];
    if(!this.t.indexWarning && this.t.image.debugBytes && regs.every(Number.isInteger)) {
      try {
        this.engine??=await Insight.load(this.t.image.debugBytes,this.t.image.instructions);
        const bank=this.t.plan.ramRanges.find(r=>sp>=r.start && sp<r.end && sp%4===0);
        const limit=bank?bank.end-sp:0;
        const stack=[];
        let wanted=256;
        for(;;) {
          if(stack.length<limit){
            const end=Math.min(limit,wanted);
            try {
              // Bound individual reads to the transport payload, never the
              // entire stack. Follow only the frame boundary resolved by CFI.
              while(stack.length<end){
                const size=Math.min(4096,end-stack.length);
                const bytes=await this.board.cpuBytes(sp+stack.length,size);
                if(bytes.length!==size)throw pxText.error("无法完整读取处理器内存 {0}",hex(sp+stack.length));
                stack.push(...bytes);
              }
            }catch(e){this.warning=e.message;break}
          }
          const {stop,callerSp,tailRegister}=await this.engine.call("unwind",{regs,stack,...this.arch.context?.(this.t)});
          this.active=true;
          this.frames=stop.frames;
          this.plan={...stop.plan,tailRegister};
          // Consecutive recursive returns can have identical PCs but distinct SPs.
          if(callerSp!=null && this.t.byAddress.has(stop.plan.out) && (stop.plan.out!==scene.pc || callerSp!==sp))
            this.out={destination:stop.plan.out,sp:callerSp};
          else this.out=undefined;
          const outer=this.frames.at(-1);
          // A large allocation may put the saved return address well beyond
          // the first read. Follow the actual call frame boundary, not a scan.
          if(!outer || stack.length>=limit)break;
          const required=(outer.cfa??outer.sp)-sp;
          if(!Number.isInteger(required) || required<=stack.length || required>limit)break;
          wanted=Math.ceil(required/4)*4;
        }
      } catch(e) {this.warning=e.message}
    }
    if(!this.frames.length)this.frames=[{address:scene.pc,sp,functionName:scene.function,level:0}];
    scene.frames=this.describe(this.frames);
    scene.function=this.frames[0].functionName;
    const warning=this.warning;
    this.warning=undefined;
    return warning;
  }
  // A saved task shares the ELF index but never takes ownership of the
  // processor's live registers, return plan or current exception context.
  async savedFrames(task,context) {
    if(this.saved.has(task.tcb))return this.saved.get(task.tcb);
    let frames=[];
    if(context && this.active){
      const stop=await this.engine.call("task_stop",context);
      frames=stop.frames;
    }
    if(!frames.length)frames=(task.frames??[]).map((f,level)=>({
      address:f.address,sp:f.sp,functionName:f.name,level,locationOnly:true
    }));
    if(!frames.length && task.pc!=null)frames.push({address:task.pc,sp:task.sp,
      functionName:this.t.byAddress.get(task.pc)?.symbolLabel??hex(task.pc),level:0,locationOnly:true});
    if(frames.length && context){
      const regs={};
      this.arch.registers.forEach((name,i)=>{
        if(Number.isInteger(context.regs[i]))regs[name]=context.regs[i];
      });
      regs.pc=context.pc;
      regs[this.arch.stackPointer]=context.sp;
      frames[0].savedRegisters=regs;
    }
    this.saved.set(task.tcb,frames);
    this.describe(frames,task.tcb);
    return frames;
  }
  describe(frames,task){
    return frames.map((f,level)=>{
      const row=this.t.byAddress.get(f.address);
      f.functionName=demangleCppSymbol(f.functionName || row?.symbolLabel || hex(f.address));
      const prior=this.editFrames?.get(task)?.[level];
      f.id=prior && prior.address===f.address && prior.sp===f.sp && prior.cfa===f.cfa
        ?prior.id:this.nextFrame++;
      f.task=task;
      this.frameById.set(f.id,f);
      if(row?.file && row.line){f.file=row.file;f.line=row.line}
      else if(!f.file || !f.line){f.file=undefined;f.line=undefined}
      f.items=[...(f.locals??[]),...(f.unavailableLocals??[])];
      if(f.items.length)f.ref=this.handle({frame:f});
      const frame={function:f.functionName,pc:hex(f.address),sp:f.sp==null?undefined:hex(f.sp),
        file:f.file,line:f.line,interrupt:f.interrupt,inline:f.inlineCalls,
        locals:f.items.map(v=>({name:v.name,type:v.typeName,value:display(v),parameter:v.isParameter,
          address:v.address==null?undefined:hex(v.address),unavailable:v.reason}))};
      f.label=frameLabel(frame,level);
      f.summary=frame;
      return frame;
    });
  }
  handle(node) {
    const ref=this.nextRef++;
    this.nodes.set(ref,node);
    return ref;
  }
  trace(a,frames=this.frames) {
    const stackFrames=page(frames,{start:a.startFrame,count:a.levels}).map(f=>{
      const source=f.file && f.line && this.t.paths[f.file]?location(this.t,f.file):undefined;
      const version=this.t.sourceStatus?.get(f.file);
      if(source && (version==="edited" || version==="mismatch")){
        source.origin=pxText("源码已改动 · ELF 行号未更新");
        source.presentationHint="deemphasize";
      }
      return {name:f.label,id:f.id,instructionPointerReference:hex(f.address),
        ...(source?{source,line:f.line,column:1}:{line:0,column:0})};
    });
    return {stackFrames,totalFrames:frames.length};
  }
  frame(id) {
    const frame=id==null?this.frames[0]:this.frameById.get(id);
    if(!frame)throw Error(pxText("调用栈已更新，请重新选择栈帧"));
    return frame;
  }
  scopes(id) {
    const frame=this.frame(id), scopes=[];
    if(frame.ref)scopes.push({name:pxText("局部变量"),presentationHint:"locals",variablesReference:frame.ref,
      namedVariables:frame.items.length,expensive:false});
    scopes.push({name:pxText("全局变量"),presentationHint:"globals",variablesReference:1,expensive:false});
    if(!frame.level && frame.task==null)scopes.push({name:pxText("寄存器"),presentationHint:"registers",variablesReference:2,expensive:true});
    if(frame.savedRegisters){
      frame.registerRef??=this.handle({registers:frame.savedRegisters});
      scopes.push({name:pxText("保存的寄存器"),presentationHint:"registers",variablesReference:frame.registerRef,expensive:false});
    }
    return {scopes};
  }
  // Reuse the image index. Child handles, unlike type records, belong to
  // one physical stop and one stack frame only.
  fieldsOf(definition){
    if(!definition)return;
    const type=definition.structTypeName??definition.typeName;
    if(!type)return definition.localFields;
    const types=this.t.image.monitor?.dwarfTypes;
    const key=type.replace(/\b(const|volatile|struct|union)\s+/g,"").trim();
    return definition.localFields??types?.[type]?.fields??types?.[key]?.fields;
  }
  arrayOf(definition){
    if(definition.array)return definition.array;
    if(definition.kind!=="array")return;
    const type=definition.typeName;
    const stride=this.t.image.monitor?.dwarfTypes?.[type]?.byteSize??
      (/^(?:(?:un)?signed )?char$|^u?int8_t$/.test(type)?1:undefined);
    if(stride && definition.byteSize>0 && definition.byteSize%stride===0)
      return {count:definition.byteSize/stride,stride,elementTypeName:type};
  }
  aggregate(frame,name,definition,global=false){
    if(!definition)return;
    const type=definition.structTypeName??definition.typeName;
    const localFields=this.fieldsOf(definition);
    const array=this.arrayOf(definition);
    if(!localFields?.length && !array?.count)return;
    const key=JSON.stringify([frame.id,global,name]);
    let object=this.objects.get(key);
    if(!object){
      object={name,typeName:type,address:definition.address,localFields:array?undefined:localFields,array,global};
      this.objects.set(key,object);
    }
    return this.local(frame,object);
  }
  local(frame,v,format) {
    if(!v.reason && !v.array && !v.localFields && v.raw && /\*\s*$/.test(v.typeName??"")){
      const fields=this.fieldsOf({typeName:v.typeName.replace(/\*\s*$/,"")});
      if(fields?.length){
        v.ref??=this.handle({frame,v:{...v,localFields:fields,indirect:true}});
        return {...variable(v.name,display(v,format),v.typeName,v.raw,v.ref),namedVariables:fields.length};
      }
    }
    if(!v.reason && (v.array || v.localFields))v.ref??=this.handle({frame,v});
    return {...variable(v.name,display(v,format),v.typeName,v.address,v.ref),
      ...(v.array && {indexedVariables:v.array.count}),...(v.localFields && {namedVariables:v.localFields.length}),
      ...((v.reason || v.readOnly || frame.task!=null || frame.level && v.registerIndex!=null) && {presentationHint:{attributes:["readOnly"]}})};
  }
  registerGroup(name,fields) {
    if(!this.groups.has(name))this.groups.set(name,this.handle({fields}));
    return this.groups.get(name);
  }
  async children(a) {
    const node=this.nodes.get(a.variablesReference);
    if(!node)throw Error(pxText("变量已过期，请重新选择栈帧"));
    if(node.registers)return a.filter==="indexed"?[]:page(Object.entries(node.registers),a)
      .map(([k,v])=>({...variable(k,hex(v),"uint32_t"),evaluateName:"$"+k,presentationHint:{attributes:["readOnly"]}}));
    if(node.fields)return a.filter==="indexed"?[]:page(Object.entries(node.fields()),a)
      .map(([name,value])=>({name,value:String(value),variablesReference:0,presentationHint:{attributes:["readOnly"]}}));
    const {frame,v}=node;
    if(!v)return a.filter==="indexed"?[]:page(frame.items,a).map(item=>this.local(frame,item,a.format));
    if(a.filter && a.filter!==(v.array?"indexed":"named"))return [];
    const start=Math.max(0,a.start??0), total=v.array?.count??v.localFields.length;
    const rows=[];
    const end=a.count>0?Math.min(total,start+a.count):total;
    for(let i=start;i<end;i++){
      const name=v.array?"["+i+"]":v.localFields[i].name;
      const expression=v.name+(v.array?"":v.indirect?"->":".")+name;
      try {
        const field=v.array?{typeName:v.array.elementTypeName??v.typeName?.replace(/\[\d+\]$/,"")}:v.localFields[i];
        const nested=this.aggregate(frame,expression,field,v.global);
        if(nested){rows.push({...nested,name,evaluateName:expression});continue}
        if(v.global && this.readMember && this.t.image.bindingInfo?.resolve?.(expression)){
          rows.push({...await this.readMember(expression,a.format),name});
          continue;
        }
        if(v.global && frame.items.some(item=>item.name===expression.match(/^\w+/)?.[0]))
          throw Error(pxText("当前值不可用"));
        const r=await this.evaluate(frame,expression,a.format);
        const {result,...details}=r;
        rows.push({...details,name,value:result,type:r.type || v.localFields?.[i]?.typeName,evaluateName:expression});
      } catch(e) {rows.push(variable(name,e.message,""))}
    }
    return rows;
  }
  async evaluate(frame,expr,format) {
    if(expr.startsWith("$")){
      const hint=CpuRegisters.forMachine(this.arch.machine).unknownArgument(expr);
      if(hint)throw Error(hint);
    }
    const v=frame.items.find(item=>item.name===expr);
    if(v) {
      if(v.reason)throw Error(expr+" · "+display(v));
      const {name,value,evaluateName,...rest}=this.local(frame,v,format);
      return {result:value,...rest};
    }
    const root=expr.match(/^[a-zA-Z_]\w*/)?.[0];
    const local=frame.items.find(item=>item.name===root);
    // An optimized-out local still shadows a global with the same name.
    if(local?.reason)throw Error(root+" · "+display(local));
    let definition=local??this.t.image.bindingInfo?.aggregates?.get(root);
    if(definition && /^[a-zA-Z_]\w*(?:(?:\.|->)[a-zA-Z_]\w*|\[\d+\])+$/.test(expr)){
      for(const [token] of expr.slice(root.length).matchAll(/(?:\.|->)\w+|\[\d+\]/g)){
        if(token.startsWith("[")){
          const array=this.arrayOf(definition);
          definition=array && Number(token.slice(1,-1))<array.count?
            {typeName:array.elementTypeName??definition.typeName?.replace(/\[\d+\]$/,"")}:undefined;
        }else{
          const indirect=token.startsWith("->");
          const type=definition.typeName??"";
          if(indirect!==/\*\s*$/.test(type)){definition=undefined;break}
          const fields=this.fieldsOf(indirect?{typeName:type.replace(/\*\s*$/,"")}:definition);
          definition=fields?.find(f=>f.name===token.slice(indirect?2:1));
        }
        if(!definition)break;
      }
      const object=this.aggregate(frame,expr,definition,!local);
      if(object){
        const {name,value,evaluateName,...details}=object;
        return {result:value,...details};
      }
    }
    const r=await this.expression(frame,expr);
    return {result:format?.hex?r.hex:r.formatted,type:r.typeName,variablesReference:0,
      ...(r.address!=null && {memoryReference:hex(r.address)})};
  }
  async expression(frame,expr) {
    if(!this.active || frame.locationOnly)throw Error(pxText("当前现场未读取 {0}，请选择 ELF 全局变量或寄存器",expr));
    const {memoryMap}=this.t.plan;
    const memory=[];
    for(;;){
      const r=await this.engine.call("evaluate",{expr,level:frame.level,memory,task:frame.task});
      if(r.ok)return r;
      if(r.missing==null)throw Error(pxText("无法计算 {0} · {1}",expr,r.error));
      // Read only missing data from CPU-visible RAM or XIP. A hover must
      // never consume a peripheral FIFO or change a status register.
      const start=r.missing-r.missing%4;
      const bank=memoryMap.find(b=>start>=b.start && start+4<=b.end);
      if(!bank)throw Error(pxText("表达式只能读取 RAM 或 Flash · {0}",hex(r.missing)));
      const length=Math.min(12,bank.end-start);
      if(memory.some(([base])=>base===start))throw Error(r.error);
      let block=this.memory.find(([base])=>base===start);
      if(!block){
        block=[start,[...await this.board.cpuBytes(start,length)]];
        if(this.memory.length<128)this.memory.push(block);
      }
      memory.push(block);
    }
  }
}

function taskFrames(target,contexts,saved){
  if(!contexts.length)return [];
  const arch=architecture(target.image.machine);
  const requests=contexts.map(c=>{
    // Insight decodes the scheduler's saved register bank separately from
    // the adjusted PC/SP/LR. DWARF may use any saved frame register as CFA.
    const registers=Object.create(null);
    for(const bank of [c.task?.savedContext?.registers,c.registers]){
      if(!bank)continue;
      for(const [name,value] of Object.entries(bank)){
        const key=arch.register(name);
        if(key && Number.isInteger(value))registers[key]=value;
      }
    }
    const task=c.task;
    if(saved && task?.savedContext && task.state!=="Running" && task.pc!=null && task.sp!=null){
      // The short frame preview supports partial banks. For Locals preserve
      // missing DWARF registers as null rather than interpreting them as 0.
      const regs=Array.from({length:32},(_,i)=>registers[arch.registers[i]]??null);
      saved.set(task.tcbAddr,{task:task.tcbAddr,pc:task.pc,sp:task.sp,regs,stack:target.debugIndex?[...c.bytes]:[],...arch.context?.(target)});
    }
    if(target.debugIndex)return {regs:arch.registers.map(k=>registers[k]??0),stack:[...c.bytes],...arch.context?.(target)};
  });
  return target.debugIndex?.call("task_frames",requests)??[];
}
module.exports={DebugInfo,Insight,display,taskFrames};
