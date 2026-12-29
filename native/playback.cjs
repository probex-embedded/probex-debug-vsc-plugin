"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const { DemoSession, trace, pointKey, pwmEntry } = require("../prototype/session.js");

// Each recorded source stop owns its actual instructions, ordered by DWARF
// row. Never infer execution order by globally sorting code addresses.
class RecordedSession extends DemoSession {
  constructor(target, resume) {
    super(target.generation, target, target.addresses);
    this.breaks.clear();
    this.instructionBreaks = new Map();
    this.timeline = target.addresses.flatMap((address, index) => {
      const { file, line } = target.byAddress.get(address);
      return target.lineAddresses.get(file).get(line).map((pc, ordinal) => ({ pc, index, ordinal }));
    });
    this.positions = new Map(this.timeline.map((p,i)=>[p.pc,i]));
    target.traceAddresses = new Set(this.positions.keys());
    this.pwmPosition = this.positions.get(target.addresses[pwmEntry]);
    const saved = this.positions.get(resume?.pc);
    this.cursor = saved ?? this.positions.get(target.addresses[this.index]);
    this.index = this.timeline[this.cursor].index;
    if (saved !== undefined) this.stop = resume.stop;
    this.reason = target.request==="attach" ? (saved !== undefined ? pxText("附加 · 恢复现场") : pxText("附加 · 示例现场")) : pxText("演示入口");
    this.stops = [this.scene];
    this.log.length = 0;
    this.revision = 0;
  }

  get identity() {
    return [this.generation,this.target.binding,this.stop,this.revision].join("/");
  }

  get scene() {
    const scene = super.scene;
    const point = this.timeline?.[this.cursor];
    if (point) Object.assign(scene,this.sampleAt(point));
    return scene;
  }

  sampleAt({pc,index,ordinal}) {
    return {pc,pwmOn:index<=pwmEntry,pwmFlag:index<=pwmEntry+1,
      fault:index>7 || (this.target.rv && index===7 && ordinal>=2)};
  }

  get canPropose() {
    if (!super.canPropose) return false;
    for (let i=this.cursor+1; i<this.pwmPosition; i++)
      if (this.instructionBreaks.has(this.timeline[i].pc)) return false;
    return true;
  }

  pointAt(cursor) {
    const {pc, index, ordinal} = this.timeline[cursor];
    const source = !ordinal && this.breaks.get(pointKey(...trace[index]));
    const instruction = this.instructionBreaks.get(pc);
    return {source, instruction, index, pc, ordinal};
  }

  // Source-level skip/return may cross a deeper call. An explicit breakpoint
  // on any of those instructions takes precedence.
  findNext(kind, visit, temporary) {
    const depth=trace[this.index][3];
    for (let distance=1; distance<=this.timeline.length; distance++) {
      const cursor=(this.cursor+distance)%this.timeline.length;
      const point=this.pointAt(cursor);
      const hits=visit(point);
      if (hits.length) return {cursor,hits,reason:pxText("断点")};
      if (cursor===temporary) return {cursor,reason:pxText("临时断点")};
      if (kind==="instruction") return {cursor,reason:pxText("指令单步")};
      if (kind==="run") continue;
      if (point.index===this.index) continue;
      if (kind==="into" || trace[point.index][3] <= Math.max(0,depth-(kind==="out"?1:0)))
        return {cursor,reason:{next:pxText("单步跳过"),into:pxText("单步进入"),out:pxText("单步跳出")}[kind]};
    }
  }

  land({cursor,reason}) {
    this.cursor=cursor;
    this.pauseAt(this.timeline[cursor].index,reason);
  }
}

// An arbitrary ELF has bytes and symbols but no live MCU state. This cursor
// navigates that index; it never synthesizes RAM, registers or execution.
class ImageSession {
  constructor(target,resume) {
    this.target=target;
    this.generation=target.generation;
    this.index=0;
    this.stop=resume?.stop ?? 1;
    this.phase="paused";
    this.reason=pxText("镜像预览");
    this.owner="human";
    this.revision=0;
    this.log=[];
    this.breaks=new Map();
    this.instructionBreaks=new Map();
    this.rows=target.image.instructions;
    this.index=this.rows.findIndex(r=>r.address===(resume?.pc ?? target.entry));
    if (this.index<0) this.index=0;
    this.stops=[this.scene];
  }

  get identity() {return [this.generation,this.target.binding,this.stop,this.revision].join("/")}
  get canPropose() {return false}
  get scene() {
    const row=this.rows[this.index];
    return {file:row.file,line:row.line,pc:row.address,phase:this.phase,generation:this.generation,stop:this.stop};
  }
  get frames() {return [[this.scene.file,this.scene.line]]}
  record(who,action) {this.log.unshift({who,action,stop:this.stop})}

  browse(kind) {
    const {file,line}=this.scene;
    for(let i=1;i<=this.rows.length;i++){
      const idx=(this.index+i)%this.rows.length;
      const row=this.rows[idx];
      const first=this.target.lines.get(row.file)?.get(row.line)===row.address;
      const hits=[first && this.breaks.get(pointKey(row.file,row.line)),this.instructionBreaks.get(row.address)]
        .filter(Boolean).map(point=>point.id);
      const mark=hits.length>0;
      if (kind==="run" ? !mark : kind!=="instruction" && line && file===row.file && line===row.line && !mark) continue;
      this.index=idx;
      this.stop++;
      this.reason=mark?pxText("镜像预览 · 断点"):pxText("镜像预览 · 下一位置");
      this.stops.unshift(this.scene);
      this.stops.length=Math.min(128,this.stops.length);
      return {hits};
    }
    return false;
  }
}

module.exports={RecordedSession,ImageSession};
