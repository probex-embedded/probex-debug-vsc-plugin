"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {orderRatio,windowEvidence}=require("../native/diagnosis.cjs");
const {statistics}=require("../native/acquisition.cjs");

function sample(channels,rows){
  return {channels,rows,stats:Object.fromEntries(channels.map((n,i)=>[n,statistics(rows,i+1,"i32")]))};
}

test("orders distinguish a cycle every three turns from three cycles per turn",()=>{
  assert.deepEqual(orderRatio(25/3,25),{cyclesPerRevolution:0.333333,revolutionsPerCycle:3});
  assert.deepEqual(orderRatio(75,25),{cyclesPerRevolution:3,revolutionsPerCycle:0.333333});
  for(const bad of [0,-1,null,Infinity,NaN]){
    assert.equal(orderRatio(bad,25),undefined);
    assert.equal(orderRatio(25,bad),undefined);
  }
});

test("periods use measured speed, raw timestamps and observed rising intervals",()=>{
  const rows=Array.from({length:360},(_,i)=>[i*1000,1800,-1500,i%120>=60?270:90]);
  const frame=sample(["ref_rpm","axis_rpm","load"],rows);
  const {rpmCandidate,periods}=windowEvidence(frame);
  assert.equal(rpmCandidate.rotationsHz,25);
  assert.deepEqual(periods,[{name:"load",hz:8.33333,observedIntervals:2,intervalMs:[120,120],
    cyclesPerRevolution:0.333333,revolutionsPerCycle:3,
    twoLevel:{levels:[90,270],completePlateaus:4,dwellMs:[60,60]}}]);
  assert.equal(windowEvidence({...frame,valid:false}),undefined);
  for(const names of [["a_rpm","b_rpm","load"],["ref_rpm","speed_error_rpm","load"]])
    assert.equal(windowEvidence(sample(names,rows)).periods[0].cyclesPerRevolution,undefined);
  for(const rpm of [0,null,1]){
    const changed=rows.map(r=>r.slice());
    changed[0][2]=rpm;
    assert.equal(windowEvidence(sample(frame.channels,changed)).rpmCandidate,undefined);
  }
});

test("phase residuals distinguish constant channels from a nonzero current sum",()=>{
  const names=["drive_ib_ma","drive_ia_ma","drive_ic_ma"];
  const rows=[[0,0,700,0],[1,0,500,0]];
  const check=windowEvidence(sample(names,rows)).phaseSums[0];
  assert.equal(check.sumMean,600);
  assert.equal(check.sumStdDev,100);
  assert.deepEqual(check.constantChannels,["drive_ib_ma","drive_ic_ma"]);
  assert.equal(windowEvidence(sample(["drive_ib_ma","drive_ia_ma","other_ic_ma"],rows)),undefined);
});

test("two levels need complete plateaus and a single edge cannot establish periodicity",()=>{
  const rows=Array.from({length:200},(_,i)=>[i*1000,1500,i<100?0:1]);
  assert.equal(windowEvidence(sample(["target_rpm","input"],rows)),undefined);
  const changing=rows.map(([t,r],i)=>[t,r,i%50]);
  const evidence=windowEvidence(sample(["target_rpm","ramp"],changing));
  assert.equal(evidence.rpmCandidate,undefined);
  assert.equal(evidence.periods[0].twoLevel,undefined);
  assert.equal(evidence.periods[0].hz,20);
});

test("standstill distinguishes absent response, nonzero residual and static zeros",()=>{
  const names=["drive_rpm","drive_ia_ma","drive_ib_ma","drive_ic_ma","drive_ib_cmd_ma"];
  const rows=[[0,0,10,0,-10,3],[1000,0,20,0,-20,7]];
  const open=windowEvidence(sample(names,rows));
  assert.equal(open.motion[0].zeroThroughout,true);
  assert.deepEqual(open.phaseSums[0].zeroChannels,["drive_ib_ma"]);
  assert.equal(open.phaseSums[0].response[0].commandSpan,4);
  assert.equal(open.phaseSums[0].sumStdDev,0);
  assert.deepEqual(open.phaseSums[0].changingChannels,["drive_ia_ma","drive_ic_ma"]);
  const adc=windowEvidence(sample(names,rows.map(r=>[...r.slice(0,4),r[4]-r[5],r[5]])));
  assert.equal(adc.phaseSums[0].sumStdDev,2);
  const fixed=windowEvidence(sample(names,[rows[0],[1000,...rows[0].slice(1)]]));
  assert.deepEqual(fixed.phaseSums[0].changingChannels,[]);
  assert.equal(fixed.phaseSums[0].response[0].commandSpan,0);
});

test("transition history is not shaft speed and tach change is separately visible",()=>{
  const names=["drive_rpm","drive_prior_rpm","drive_tach_edges","drive_transition_ms"];
  const rows=[[0,0,1500,99,0],[2000,0,1500,102,2]];
  const e=windowEvidence(sample(names,rows));
  assert.deepEqual(e.motion,[{name:"drive_rpm",zeroThroughout:true,previousRPM:1500,tachChanged:true,transitionAgeMs:[0,2]}]);
  assert.equal(e.rpmCandidate,undefined);
  assert.equal(windowEvidence(sample(names,[[0,0,1500,99,0],[1,0,1500,99,1]])).motion[0].tachChanged,false);
});

test("KCL predicts the missing signed current from the other two, excluding zeros from polarity checks",()=>{
  const names=["x_ic_ma","x_ia_ma","x_ib_ma","x_ib_cmd_ma"];
  const rows=[[0,-1500,-2659,0,4159],[1000,10,20,25,30],[2000,1,-1,0,4]];
  const b=windowEvidence(sample(names,rows)).phaseSums[0].kcl[1];
  assert.equal(b.expectedMax,4159);
  assert.equal(b.expectedMin,-30);
  assert.equal(b.expectedMean,1376.33);
  assert.equal(b.nonzeroPairs,2);
  assert.equal(b.oppositeSignPairs,1);
  assert.equal(b.measuredNonzeroPairs,1);
  assert.equal(b.measuredOppositeSignPairs,1);
  const mirrored=rows.map(([t,...v])=>[t,...v.map(x=>-x)]);
  assert.equal(windowEvidence(sample(names,mirrored)).phaseSums[0].kcl[1].expectedMean,-1376.33);
});

test("constant electrical angle needs continued pulse changes; reset and wrapping are not a freeze",()=>{
  const names=["electrical_angle_mdeg","motor_tach_edges","motor_rpm"];
  const read=(angles,counts)=>windowEvidence(sample(names,angles.map((a,i)=>[i*1000,a,counts[i],0]))).angles[0];
  assert.equal(read([100,100,100],[1,2,3]).constantDespitePulses,true);
  assert.equal(read([100,100,100],[1,1,1]).constantDespitePulses,false);
  assert.equal(read([100,100,100],[99,0,1]).constantDespitePulses,false);
  assert.equal(read([359999,0,1],[1,2,3]).changes,2);
  assert.equal(read([0,360000,0],[1,2,3]).changes,0);
  const missing=windowEvidence(sample(names.slice(1),[[0,10,0],[1000,11,0]]));
  assert.match(missing.positionConsistency,/not observed/);
  assert.deepEqual(missing.angles,[]);
});

test("angle check never pairs independent named drives",()=>{
  const e=windowEvidence(sample(["left_electrical_angle_mdeg","right_tach_edges"],[[0,1,10],[1,1,11],[2,1,12]]));
  assert.equal(e.angles[0].tachDelta,undefined);
  assert.equal(e.angles[0].constantDespitePulses,false);
});

test("tach label is independent of the leading timestamp and KCL zeros survive JSON",()=>{
  for(const names of [["motor_tach_edges","electrical_angle_mdeg"],["electrical_angle_mdeg","motor_tach_edges"]]){
    const rows=[0,1,2].map(i=>[i*1000,...names.map(n=>n==="motor_tach_edges"?90+i:20)]);
    const a=windowEvidence(sample(names,rows)).angles[0];
    assert.equal(a.tachName,"motor_tach_edges");
    assert.equal(a.tachDelta,2);
  }
  const e=windowEvidence(sample(["ia_ma","ib_ma","ic_ma"],[[0,1,0,-1],[10,-3,0,3]]));
  assert.deepEqual(JSON.parse(JSON.stringify(e)),e);
});

test("load shape cannot be inferred from a response or from a different window",()=>{
  const check=(names,a,b)=>windowEvidence(sample(names,[[0,...a],[1000,...b]])).causal;
  assert.equal(check(["motor_rpm"],[1],[2]).loadEvidence,"unobserved");
  assert.equal(check(["shaft_load_mNm"],[90],[270]).loadEvidence,"variation only");
  const both=["shaft_load_mNm","motor_rpm"];
  assert.equal(check(both,[90,1],[90,2]).loadEvidence,"constant in window");
  assert.match(check(both,[90,1],[270,2]).loadEvidence,/co-variation only/);
});

test("mode evidence requires enable and contemporaneous control path",()=>{
  const names=["speed_loop_enabled","speed_loop_feedback_rpm","motor_iq_cmd_ma"];
  const check=(a,b)=>windowEvidence(sample(names,[[0,a,1500,1200],[1000,b,1500,1200]])).causal;
  assert.equal(check(0,1).speedLoopEvidence,"enable changed");
  assert.equal(check(0,0).speedLoopEvidence,"disabled flag only");
  assert.match(check(1,1).speedLoopEvidence,/dynamics unproven/);
  assert.match(windowEvidence(sample(["speed_loop_enabled"],[[0,1],[1000,1]])).causal.speedLoopEvidence,/incomplete/);
  assert.match(windowEvidence(sample(["speed_error_rpm"],[[0,0],[1000,0]])).causal.speedLoopEvidence,/unobserved/);
});
