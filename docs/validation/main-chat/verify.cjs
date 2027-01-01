// SPDX-License-Identifier: BSD-3-Clause
// Recompute the public bench measurements. No device, model or network calls.
"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {statistics}=require("../../../native/acquisition.cjs");
const {check,inspect}=require("../../../native/claim-check.cjs");
const read=file=>fs.readFileSync(path.join(__dirname,file),"utf8");

function verify(name,modes){
  const {cases}=JSON.parse(read(name+".json"));
  assert.deepEqual(cases.map(c=>c.mode),modes);
  const windows=read(name+"-windows.jsonl").trim().split("\n").map(JSON.parse);
  let index=0,previous=-1,points=0,accepted=0,rejected=0,errors=0;
  const elapsed=[];
  for(const c of cases){
    assert(previous<c.injected && c.injected<=c.ack && c.ack<c.submitted && c.submitted<c.answered);
    previous=c.answered;
    elapsed.push(c.answered-c.submitted);
    const frames=new Map();
    let time=c.submitted;
    for(const event of c.events){
      assert(time<=event.ms && event.ms<=c.answered);
      time=event.ms;
      if(event.error){errors++;continue}
      if(event.action==="verify")rejected+=event.rejected;
      if(event.action!=="capture")continue;
      const w=windows[index++];
      assert.equal(w.id,event.id);
      assert.equal(w.id,index);
      assert(c.submitted<=w.ms && w.ms<=event.ms);
      const stats=Object.fromEntries(w.channels.map((n,i)=>[n,statistics(w.rows,i+1,w.types[i])]));
      const frame=inspect({...w,stats});
      assert(frame);
      frames.set(w.id,frame);
      points+=w.rows.length;
    }
    const last=c.events.at(-1);
    assert(last.action==="verify" && last.passed && !last.rejected);
    assert.equal(c.report,c.answer);
    const result=check(JSON.stringify({claims:c.claims}),frames);
    assert.equal(result.error,undefined);
    assert.deepEqual(result.accepted,c.claims);
    assert.equal(result.accepted.length,last.accepted);
    accepted+=last.accepted;
    // The first build emitted a conditional standstill note even when pulses
    // advanced. Preserve that original text and check precisely what changed.
    if(name==="series" && c.mode===8){
      const note="静止时各相电流幅值可以不同，仅凭幅值差异不能判定相故障。";
      assert(frames.get(22).data.get("motor_tach_edges").span>0);
      assert(c.report.includes(note) && !result.summary.includes(note));
      assert.equal(result.summary,c.report.replace(note,""));
    }else assert.equal(result.summary,c.report);
    if(c.mode===4){
      assert.match(c.answer,/符合停转表现/);
      assert.doesNotMatch(c.answer,/疑似偏置|通路缺相|反馈卡零/);
    }
    if(c.mode===6 || c.mode===7){
      const f=[...frames.values()].find(f=>f.data.has("motor_ib_cmd_ma") && f.data.has("motor_tach_edges"));
      const signal=n=>f.data.get(n).a;
      const a=signal("motor_ia_ma"),z=signal("motor_ic_ma"),b=signal("motor_ib_cmd_ma");
      assert(signal("motor_ib_ma").every(v=>v===0));
      const rms=Math.sqrt(b.reduce((s,v,i)=>s+(a[i]+z[i]+v)**2,0)/b.length);
      assert.match(c.answer,c.mode===6?/支持电流通路缺相/:/优先怀疑反馈卡零/);
      assert(Math.abs(rms-(c.mode===6?3698.05:2.229))<0.01);
      console.log("B phase",f.id,"RMS (mA)",rms.toFixed(3));
    }
  }
  assert.equal(index,windows.length);
  const totalMs=elapsed.reduce((a,b)=>a+b,0);
  elapsed.sort((a,b)=>a-b);
  const mid=elapsed.length/2;
  console.log(name,{cases:cases.length,windows:index,points,accepted,rejected,errors,totalMs,
    medianMs:(elapsed[mid-1]+elapsed[mid])/2,spanMs:previous-cases[0].submitted});
}
verify("series",[0,5,2,1,3,4,4,6,7,8]);
verify("recheck",[8,4]);
