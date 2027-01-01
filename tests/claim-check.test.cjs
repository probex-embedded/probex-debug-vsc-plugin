"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {inspect,check}=require("../native/claim-check.cjs");
const frame={id:1,valid:true,channels:["motor_rpm","speed_loop_feedback_rpm","motor_iq_ma"],stats:{},rows:[[0,1500,1500,3100],[2500,1501,1500,3100]]};
const windows=new Map([[1,inspect(frame)]]);
const claim=c=>check(JSON.stringify({claims:[{id:1,signal:"motor_rpm",test:"range",...c}]}),windows);

test("only supported same-window predicates pass, no free text, units or durations",()=>{
  for(const bad of [{id:2},{signal:"motor_ref_rpm"},{unit:"kA"},{duration:200},{test:"zero"},{test:"step"},
    {test:"constant"},{test:"periodic"},{test:"equal",other:"speed_loop_feedback_rpm"},
    {test:"different",other:"motor_iq_ma"},{test:"range",note:"unverified"}])assert(claim(bad).error);
  assert.match(claim({test:"different",other:"speed_loop_feedback_rpm"}).answer,/1\/2/);
  assert.match(claim({signal:"motor_iq_ma",test:"constant"}).answer,/2.5 ms.*3100 mA/);
  assert(check("unexpected prose",windows).error);
});

test("invalid, nonfinite and time reversed captures cannot provide evidence",()=>{
  for(const patch of [{valid:false},{rows:[[0,0,0,0],[1,NaN,0,0]]},{rows:frame.rows.slice().reverse()}])
    assert.equal(inspect({...frame,...patch}),undefined);
});

test("incomplete control evidence requests revision; final fallback does not infer a mode",()=>{
  const f=inspect({...frame,rows:[[0,0,0,1],[1000,0,0,1]]});
  const draft=JSON.stringify({claims:[{id:1,test:"zero",signal:"motor_rpm"}]});
  assert.match(check(draft,new Map([[1,f]])).error,/Control mode/);
  assert.match(check(draft,new Map([[1,f]]),false).answer,/未确认/);
});

test("omitted residual triggers resampling; only same-window command support localizes bias",()=>{
  const channels=["motor_rpm","motor_ia_ma","motor_ib_ma","motor_ic_ma"];
  const rows=[[0,1500,700,-60,-40],[1000,1500,500,60,40]];
  const a=inspect({...frame,channels,rows}),b=inspect({...frame,id:2,
    channels:[...channels,"motor_ia_cmd_ma","motor_ib_cmd_ma","motor_ic_cmd_ma"],
    rows:rows.map(r=>[...r,r[2]-600,r[3],r[4]])});
  const text=JSON.stringify({claims:[{id:1,test:"constant",signal:"motor_rpm"}]});
  const frames=new Map([[1,a]]);
  assert.match(check(text,frames).error,/residual/);
  assert.doesNotMatch(check(text,frames,false).answer,/A 相实测/);
  frames.set(2,b);
  assert.match(check(text,frames).answer,/窗口 #2 · A 相实测相对反推均值偏差 600 mA/);
});

test("partial corrections preserve valid items and never accept an invalid sibling",()=>{
  const good={id:1,signal:"motor_rpm",test:"varying"};
  const bad={...good,test:"equal",other:"speed_loop_feedback_rpm"};
  const first=check(JSON.stringify({claims:[good,bad,null]}),windows);
  assert.deepEqual(first.accepted,[good]);
  assert.deepEqual(first.rejected.map(x=>x.index),[2,3]);
  const second=check(JSON.stringify({claims:[{...bad,test:"within"},good]}),windows,false,first.accepted);
  assert.equal(second.accepted.length,2);
  assert.match(second.answer,/RMS 误差 0.707 rpm/);
  assert.match(check("oops",windows,false,second.accepted).retained,/1500 至 1501/);
  assert.equal(check("oops",new Map(),false,second.accepted).accepted.length,0);
});

test("RMS and tracking separate exact equality, static tolerance and AC response",()=>{
  const {compare}=require("../native/claim-check.cjs");
  const series=a=>({a,span:Math.max(...a)-Math.min(...a)});
  const pair=(a,b)=>compare(series(a),series(b));
  const threshold=pair([95,-95],[100,-100]);
  assert.equal(threshold.rms,5);
  assert.equal(threshold.diff,2);
  assert(threshold.within&&threshold.tracking);
  const masked=pair([1000,1000],[999,1001]);
  assert(masked.within&&!masked.tracking);
  assert(!pair([0,0],[0,0]).tracking);
  assert(!pair([1,0],[0,0]).within);
  const ref=Array.from({length:100},(_,i)=>i%2?100:-100);
  const spike=pair([-89,...ref.slice(1)],ref);
  assert(spike.rms<5&&!spike.tracking&&!spike.within);
  assert(claim({test:"tracking",other:"speed_loop_feedback_rpm"}).error);
  assert(claim({test:"rms",other:"motor_iq_ma"}).error);
  assert(claim({test:"within",other:"speed_loop_feedback_rpm",tolerance:999}).error);
});

test("a stuck channel survives two repeatedly incorrect equalities",()=>{
  const names=["motor_ia_ma","motor_ib_ma","motor_ic_ma","motor_ia_cmd_ma","motor_ib_cmd_ma","motor_ic_cmd_ma"];
  const f=inspect({...frame,channels:names,rows:[[0,101,0,-301,100,200,-300],[1000,201,0,-501,200,300,-500]]});
  const d=JSON.stringify({claims:[{id:1,signal:names[1],test:"zero"},...[0,2].map(i=>({id:1,signal:names[i],other:names[i+3],test:"equal"}))]});
  let r;
  for(let i=0;i<3;i++)r=check(d,new Map([[1,f]]),!i,r?.accepted);
  assert.equal(r.accepted.length,1);
  assert.equal(r.rejected.length,2);
  assert.match(r.retained,/反馈卡零/);
  assert.match(r.retained,/近似跟踪/);
});

const phaseNames=["motor_ia_ma","motor_ib_ma","motor_ic_ma","motor_ia_cmd_ma","motor_ib_cmd_ma","motor_ic_cmd_ma","motor_rpm","motor_tach_edges"];
function stationaryWindow(id,type,indices=[0,1,2,3,4,5,6,7]){
  const rows=[-12,0,12,0].map((x,i)=>{
    const ripple=type==="static"?0:x;
    const demand=[200+ripple,-300+2*ripple,100-3*ripple];
    const c=type==="sensor"?demand[2]:type==="ambiguous"?-100:-demand[0];
    const v=[demand[0],0,c,...demand,0,70];
    return [1000*i,...indices.map(k=>v[k])];
  });
  return inspect({id,channels:indices.map(k=>phaseNames[k]),stats:{},rows});
}
const phaseStatus=frames=>require("../native/claim-check.cjs").review(frames).find(c=>c.key==="phase-B");
test("phase gap survives missing demand, split readings, static excitation and incomplete stationary proof",()=>{
  const frames=new Map();
  for(const f of [stationaryWindow(1,"path",[0,1,2,6,7]),stationaryWindow(2,"path",[3,4,5]),
    stationaryWindow(3,"static"),stationaryWindow(4,"ambiguous"),stationaryWindow(5,"path",[0,1,2,3,4,5])]){
    frames.set(f.id,f);
    assert.equal(phaseStatus(frames).resolved,undefined);
    assert(phaseStatus(frames).requiredTogether.includes("motor_ib_cmd_ma"));
    assert(!check(candidateForPhase,frames,false).answer.includes("支持电流通路缺相"));
  }
  frames.set(6,stationaryWindow(6,"path"));
  assert.equal(phaseStatus(frames).resolved,6);
  assert.match(check(candidateForPhase,frames,false).answer,/窗口 #6 · B 相指令变化.*缺相/);
  frames.set(7,stationaryWindow(7,"sensor"));
  assert.match(phaseStatus(frames).reason,/Conflicting/);
  assert.doesNotMatch(check(candidateForPhase,frames,false).answer,/反馈卡零|支持电流通路缺相/);
});
const candidateForPhase=JSON.stringify({claims:[{id:1,signal:"motor_ib_ma",test:"zero"}]});
test("stuck feedback closes only with contemporaneous tracking on both healthy phases",()=>{
  const frames=new Map([[1,stationaryWindow(1,"sensor",[0,1,2,6,7])]]);
  assert(phaseStatus(frames).reason);
  frames.set(2,stationaryWindow(2,"sensor"));
  assert.equal(phaseStatus(frames).resolved,2);
  assert.match(check(candidateForPhase,frames,false).answer,/窗口 #2 .*反馈卡零/);
});

test("incomplete speed cycle triggers directed load capture and recheck until both recur",()=>{
  const {statistics}=require("../native/acquisition.cjs");
  const {review}=require("../native/claim-check.cjs");
  const frames=new Map();
  function record(id,size,load){
    const channels=load?["motor_rpm","shaft_load_mNm"]:["motor_rpm"];
    const rows=Array.from({length:size},(_,i)=>[1000*i,1500+Math.round(130*Math.sin(i*Math.PI/60)),...(load?[i%120<60?90:270]:[])]);
    const stats=Object.fromEntries(channels.map((n,i)=>[n,statistics(rows,i+1,"i32")]));
    frames.set(id,inspect({id,channels,rows,stats}));
    return review(frames);
  }
  const first=record(1,100,false);
  assert(first.find(x=>x.key==="load").reason);
  const second=record(2,100,true);
  assert.equal(second.find(x=>x.key==="load").resolved,2);
  assert(second.find(x=>x.key==="recurrence").reason);
  const last=record(3,512,true);
  assert.equal(last.find(x=>x.key==="recurrence").resolved,3);
});

test("phase amplitudes cannot serve as references for other phases, axes or motors",()=>{
  const channels=["motor_ia_ma","motor_ib_ma","motor_ib_cmd_ma","motor_iq_ma","motor_ia_cmd_ma","other_ia_cmd_ma"];
  const f=inspect({...frame,channels,rows:[[0,101,-200,-200,400,100,100],[1,201,-201,-201,410,200,200]]});
  const compareTo=(other,test)=>check(JSON.stringify({claims:[{id:1,signal:channels[0],test,other}]}),new Map([[1,f]]),false);
  for(const other of [channels[1],channels[2],channels[3],channels[5]])
    for(const test of ["equal","different","rms","within","tracking"]){
      const r=compareTo(other,test);
      assert.equal(r.accepted.length,0);
      assert.match(r.error,/Different phase/);
      assert.doesNotMatch(r.summary,/RMS|故障相|偏置/);
    }
  assert.match(compareTo(channels[4],"rms").answer,/RMS 误差 1 mA/);
});

test("standstill vector magnitudes and static residuals never localize a faulty phase",()=>{
  const channels=phaseNames;
  for(const delta of [0,1,120]){
    const rows=[0,1000,2000].map(t=>[t,100+delta,-3700,3600,100,-3700,3600,0,17]);
    const f=inspect({...frame,channels,rows});
    const result=check(JSON.stringify({claims:[{id:1,signal:"motor_ia_ma",test:"range"}]}),new Map([[1,f]]));
    assert.match(result.summary,/符合停转/);
    if(!delta)assert.match(result.summary,/仅凭幅值差异不能判定相故障/);
    assert.doesNotMatch(result.summary,/疑似偏置|反馈卡零|通路缺相|不平衡|不对称/);
  }
});

test("same-window command evidence distinguishes a zero channel even with unequal stationary currents",()=>{
  for(const [type,expected] of [["path",/通路缺相/],["sensor",/反馈卡零/]]){
    const f=stationaryWindow(1,type);
    const result=check(candidateForPhase,new Map([[1,f]]));
    assert.match(result.summary,expected);
    assert.match(result.summary,/反推电流与指令的 RMS 误差/);
    assert.doesNotMatch(result.summary,/疑似偏置/);
  }
});

test("standstill guidance requires zero speed and an unchanged counter in the very same window",()=>{
  const samples=(id,tach)=>{
    const channels=["motor_rpm",...phaseNames.slice(0,3),...(tach?["motor_tach_edges"]:[])];
    const rows=[0,1,2].map(i=>[i*1000,0,100+i,-3700,3600-i,...(tach?[tach[i]]:[])]);
    return inspect({...frame,id,channels,rows});
  };
  const frames=new Map([[1,samples(1)],[2,samples(2,[50,51,52])]]);
  const claims=[{id:1,signal:"motor_rpm",test:"zero"}];
  const summary=()=>check(JSON.stringify({claims}),frames).summary;
  assert.match(summary(),/测速计数增加 2/);
  assert.doesNotMatch(summary(),/静止时|符合停转/);
  const atRest=new Map([[3,samples(3,[42,42,42])]]);
  assert.match(check(JSON.stringify({claims:[{...claims[0],id:3}]}),atRest).summary,/符合停转.*静止时/);
});
