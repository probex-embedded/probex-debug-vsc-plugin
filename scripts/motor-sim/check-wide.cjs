// Offline verification of the live test's counters. No device access or replay.
"use strict";
const fs=require("node:fs"),assert=require("node:assert/strict"),path=require("node:path");
const root=process.argv[2];
assert(root,"Usage: node scripts/motor-sim/check-wide.cjs /path/to/windows-run");
const read=name=>fs.readFileSync(path.join(root,name),"utf8");
const json=name=>JSON.parse(read(name+".json"));
const lines=name=>read(name+".jsonl").trim().split("\n").map(s=>JSON.parse(s));
const trace=json("trace"),marks=json("marks"),result=json("result");
const lifecycle=lines("lifecycle");
assert.equal(lifecycle.at(-1).phase,"clean");
assert(!lifecycle.some(x=>x.phase==="failure"));
assert.equal(lifecycle.find(x=>x.phase==="sessions-ended").stopped,1);
const board=json(fs.existsSync(path.join(root,"session.json"))?"session":"current");
assert.equal(board.simulated,false);
assert.equal(board.elf_fingerprint,"b2e02d38432a");
assert.equal(board.chip,"HPM5151");
assert.equal(board.probe_id,result.probe);
assert.equal(result.channels.length,8);
assert.equal(result.windows,trace.length);
assert.equal(result.samples,trace.length*250);
const protocol=board.instruments?.protocol??board;
assert(protocol.scopeSlots && protocol.lateFrames===0 && protocol.boundaries.gaps===0);
assert.equal(protocol.captures,protocol.boundaries.count+1);
const mark=name=>marks.find(m=>m.stage===name).window;
assert(marks.every(m=>m.session_id===board.session_id && m.probe_id===board.probe_id &&
  m.late===0 && m.samples===m.window*250));
const intervals=[];
for(const [i,row] of trace.entries()){
  assert.equal(row.id,i+1);
  assert(row.slots && row.stream && !row.late && row.generation===trace[0].generation && row.stop===trace[0].stop);
  assert(row.rate===5000 && row.channels===8 && row.n===250 && row.probe_hz===trace[0].probe_hz);
  assert(row.minUs>=180 && row.maxUs<=220 && row.phaseUs<=10);
  const hz=row.probe_hz;
  const expected=trace[0].first+i*250*hz/5000;
  assert(Math.abs(row.first-expected)*1e6/hz<=10);
  assert(Math.abs(row.last-expected-249*hz/5000)*1e6/hz<=10);
  if(i)intervals.push((row.first-trace[i-1].last)*1e6/hz);
}
assert(intervals.every(us=>us>=180 && us<=220));
const commands=result.seconds?lines("commands"):[];
assert.equal(commands.length,result.sent);
const latencies=[];
for(const [i,c] of commands.entries()){
  assert.equal(c.seq,i+1);
  assert.equal(c.mode,i%2?2:0);
  assert.equal(c.tx,2+63*(i+2));
  assert.equal(c.rx,7*(i+3));
  assert.equal(c.echo,"mode="+c.mode+"\n");
  assert(c.after>=(i?commands[i-1].window:mark("load-start")) && c.window>=c.after+2);
  for(const w of [trace[c.window-2],trace[c.window-1]]){
    assert(w.acActive && (w.bNonzero===0)===(c.mode===2));
  }
  latencies.push(c.ms);
}
assert.equal(protocol.rttWrites,commands.length+3);
const loadSeconds=result.seconds?(mark("load-end")-mark("load-start"))/20:0;
assert(loadSeconds>=result.seconds-.1);
const duration=result.samples/5000;
const quantile=(arr,q)=>arr.sort((a,b)=>a-b)[Math.ceil(arr.length*q)-1];
const report={session:board.session_id,build:lifecycle.find(x=>x.phase==="opened").build,
  desktop:lifecycle.find(x=>x.phase==="opened").desktop,clockMHz:result.clockMHz,
  duration,loadSeconds,windows:trace.length,groups:result.samples,readings:result.samples*8,
  intervalUs:{...result.timing,boundaryMax:Math.max(...intervals)},
  longWrites:commands.length+2,stressEchoes:commands.length,
  ...(commands.length && {echoObservedMs:{median:quantile(latencies,.5),p95:quantile(latencies,.95),max:latencies.at(-1)}})};
console.log(JSON.stringify(report,null,2));
