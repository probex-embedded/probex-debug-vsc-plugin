"use strict";
const {crossings}=require("./acquisition.cjs");

const round=n=>Number(n.toPrecision(6));

// A channel name is a unit hint, not proof of a physical shaft sensor.
// Exclude commands, errors, limits and ambiguous references.
function isSpeed(n){
  return /(?:^|[._])rpm$/i.test(n) &&
    !/(?:^|[._])(?:prior|previous|prev|ref|cmd|command|set|setpoint|target|error|err|limit|max|min|desired|delta|reference|given)(?:[._]|$)/i.test(n);
}
function speedReference(channels,stats){
  const candidates=channels.filter(isSpeed);
  if(candidates.length!==1)return;
  const name=candidates[0],s=stats[name];
  if(!s || s.invalid || !Number.isFinite(s.mean) || !s.mean || !(s.min>0 || s.max<0))return;
  return {name,meanRPM:s.mean,rotationsHz:Math.abs(s.mean)/60};
}

// Report both directions of the ratio. They are not interchangeable.
function orderRatio(signalHz,rotationsHz){
  if(![signalHz,rotationsHz].every(n=>Number.isFinite(n) && n>0))return;
  const order=signalHz/rotationsHz,turns=1/order;
  if(!Number.isFinite(order) || !Number.isFinite(turns))return;
  return {cyclesPerRevolution:round(order),revolutionsPerCycle:round(turns)};
}

// Each estimate assumes the OTHER two sensors are valid and the system is
// three-wire with the same current direction convention for all three phases.
function kclChecks(names,indices,channels,rows){
  return names.map((name,k)=>{
    const others=indices.filter((_,i)=>i!==k);
    const expected=rows.map(r=>0-(r[others[0]]+r[others[1]]));
    const mean=expected.reduce((s,x)=>s+x/rows.length,0);
    const measured=rows.map(r=>r[indices[k]]);
    const out={name,from:names.filter(n=>n!==name),expectedMean:round(mean),
      measuredMean:round(measured.reduce((s,x)=>s+x/rows.length,0)),
      measuredNonzeroPairs:expected.filter((x,i)=>x!==0 && measured[i]!==0).length,
      measuredOppositeSignPairs:expected.filter((x,i)=>x*measured[i]<0).length,
      expectedMin:Math.min(...expected),expectedMax:Math.max(...expected)};
    const col=channels.indexOf(name.replace(/_([^_]+)$/,"_cmd_$1"))+1;
    if(col && rows.every(r=>Number.isFinite(r[col]))){
      const command=rows.map(r=>r[col]);
      const cmdMean=command.reduce((s,x)=>s+x/rows.length,0);
      const both=expected.filter((x,i)=>x!==0 && command[i]!==0).length;
      const opposite=expected.filter((x,i)=>x*command[i]<0).length;
      Object.assign(out,{commandMean:round(cmdMean),nonzeroPairs:both,oppositeSignPairs:opposite,
        rmsToCommand:round(Math.sqrt(expected.reduce((s,x,i)=>s+(x-command[i])**2,0)/rows.length))});
    }
    return out;
  });
}

// A stationary shaft, aliasing and frozen telemetry can all give a constant
// angle. Count motion evidence separately and never substitute a speed command.
function angleChecks(channels,rows){
  const checks=[];
  const column=name=>channels.indexOf(name)+1;
  for(const angle of channels.filter(n=>/(^|[._])electrical_angle_mdeg$/i.test(n))){
    const a=column(angle),prefix=angle.slice(0,-"electrical_angle_mdeg".length);
    const angles=rows.map(r=>r[a]);
    if(angles.length<2 || !angles.every(Number.isFinite))continue;
    const changes=angles.slice(1).filter((v,i)=>(v-angles[i])%360000!==0).length;
    const out={name:angle,changes,firstMdeg:angles[0],lastMdeg:angles.at(-1)};
    const matching=suffix=>{
      const candidates=channels.filter(n=>n.toLowerCase()===suffix || n.toLowerCase().endsWith("_"+suffix) || n.toLowerCase().endsWith("."+suffix));
      if(prefix)return column(prefix+suffix);
      return candidates.length===1?column(candidates[0]):0;
    };
    const t=matching("tach_edges");
    if(t && rows.every(r=>Number.isSafeInteger(r[t]) && r[t]>=0)){
      const deltas=rows.slice(1).map((r,i)=>r[t]-rows[i][t]);
      if(deltas.every(d=>d>=0)){
        out.tachName=channels[t-1];
        out.tachDelta=rows.at(-1)[t]-rows[0][t];
        out.increasingSteps=deltas.filter(d=>d>0).length;
      }
    }
    out.constantDespitePulses=changes===0 && out.increasingSteps>=2;
    if(out.constantDespitePulses)out.interpretation="Possible stale angle or sampling alias; pulse source and sampling independence need verification.";
    checks.push(out);
  }
  return checks;
}

// Same-row residuals test consistency, not the independence of the sensors.
// Never mix different motor prefixes, units or acquisition windows.
function phaseChecks(channels,rows){
  const groups=[];
  for(const a of channels){
    const m=a.match(/^((?:.*[._])?)i([aA])(_(?:mA|ma|A|a))$/);
    if(!m)continue;
    const names=[...(m[2]==="A"?"ABC":"abc")].map(letter=>m[1]+"i"+letter+m[3]);
    const indices=names.map(n=>channels.indexOf(n)+1);
    if(indices.includes(0) || rows.some(r=>indices.some(i=>!Number.isFinite(r[i]))))continue;
    const sums=rows.map(r=>indices.reduce((sum,i)=>sum+r[i],0));
    const mean=sums.reduce((s,x)=>s+x/rows.length,0);
    const zeroChannels=names.filter((n,k)=>rows.every(r=>r[indices[k]]===0));
    const changingChannels=names.filter((n,k)=>rows.some(r=>r[indices[k]]!==rows[0][indices[k]]));
    const response=names.flatMap((name,k)=>{
      const command=name.replace(/_([^_]+)$/,"_cmd_$1");
      const col=channels.indexOf(command)+1;
      if(!col || rows.some(r=>!Number.isFinite(r[col])))return [];
      const requests=rows.map(r=>r[col]);
      const rms=Math.sqrt(rows.reduce((sum,r)=>sum+(r[col]-r[indices[k]])**2,0)/rows.length);
      return [{name,command,commandSpan:Math.max(...requests)-Math.min(...requests),rmsDifference:round(rms)}];
    });
    groups.push({names,kcl:kclChecks(names,indices,channels,rows),zeroChannels,changingChannels,response,sumMin:Math.min(...sums),sumMax:Math.max(...sums),sumMean:round(mean),
      sumStdDev:round(Math.sqrt(sums.reduce((v,x)=>v+(x-mean)**2,0)/rows.length)),
      constantChannels:names.filter((n,k)=>rows.every(r=>r[indices[k]]===rows[0][indices[k]]))});
  }
  return groups;
}

function motionChecks(channels,rows){
  const checks=[];
  for(const [i,name] of channels.entries()){
    if(!isSpeed(name))continue;
    const values=rows.map(r=>r[i+1]);
    if(!values.every(Number.isFinite))continue;
    const prefix=name.slice(0,-3);
    const series=suffix=>{
      const index=channels.indexOf(prefix+suffix)+1;
      if(!index || rows.some(r=>!Number.isFinite(r[index])))return;
      return rows.map(r=>r[index]);
    };
    const tach=series("tach_edges"),prior=series("prior_rpm"),age=series("transition_ms");
    const out={name,zeroThroughout:values.every(x=>x===0)};
    if(prior && prior.every(x=>x===prior[0]))out.previousRPM=prior[0];
    if(age)out.transitionAgeMs=[age[0],age.at(-1)];
    if(tach)out.tachChanged=tach.some(x=>x!==tach[0]);
    checks.push(out);
  }
  return checks;
}

// Only compare channels acquired together. Neither time alignment nor
// co-variation identifies the direction of causality.
function causalChecks(channels,rows){
  const range=name=>{
    const col=channels.indexOf(name)+1;
    if(!col || !rows.every(r=>Number.isFinite(r[col])))return;
    const values=rows.map(r=>r[col]);
    return [Math.min(...values),Math.max(...values)];
  };
  const load=range("shaft_load_mNm"),enabled=range("speed_loop_enabled");
  if(!load && !enabled && !channels.some(n=>/^(motor_rpm|motor_iq_ma|speed_error_rpm|speed_loop_feedback_rpm|motor_iq_cmd_ma)$/.test(n)))return;
  const varying=n=>{const r=range(n);return r && r[0]!==r[1];};
  const response=["motor_rpm","motor_iq_ma","speed_loop_feedback_rpm"].filter(varying);
  const feedback=range("speed_loop_feedback_rpm"),command=range("motor_iq_cmd_ma");
  return {
    load_mNm:load, varyingResponses:response,
    loadEvidence:!load?"unobserved":load[0]===load[1]?"constant in window":
      !response.length?"variation only":"co-variation only; check timing and alternatives",
    speedLoopEnable:enabled,feedbackRPM:feedback,commandMA:command,
    speedLoopEvidence:!enabled?"enable unobserved":enabled[0]!==enabled[1]?"enable changed":
      enabled[0]===0?"disabled flag only":enabled[0]!==1?"unknown encoding":
      feedback && command?"enabled with input and output observed; dynamics unproven":"enabled flag only; path incomplete"
  };
}

function windowEvidence({channels,stats,rows,valid}){
  if(!channels || !stats || !rows?.length || valid===false)return;
  const speed=speedReference(channels,stats);
  const periods=[];
  for(const [i,name] of channels.entries()){
    const s=stats[name];
    if(!s || s.invalid || !(s.frequency_hz>0) || !Number.isFinite(s.threshold))continue;
    const times=crossings(rows,i+1,s.threshold).map(k=>rows[k][0]);
    if(times.length<2)continue;
    const dt=times.slice(1).map((t,j)=>t-times[j]);
    if(!dt.every(us=>Number.isFinite(us) && us>0))continue;
    const hz=dt.length*1e6/(times.at(-1)-times[0]);
    const period={name,hz:round(hz),observedIntervals:dt.length,
      intervalMs:[round(Math.min(...dt)/1000),round(Math.max(...dt)/1000)],
      ...(speed && orderRatio(hz,speed.rotationsHz))};
    if(rows.every(row=>row[i+1]===s.min || row[i+1]===s.max)){
      const edges=rows.filter((r,j)=>j && r[i+1]!==rows[j-1][i+1]);
      const widths=edges.slice(1).map((r,j)=>(r[0]-edges[j][0])/1000);
      if(widths.length)period.twoLevel={levels:[s.min,s.max],completePlateaus:widths.length,
        dwellMs:[round(Math.min(...widths)),round(Math.max(...widths))]};
    }
    periods.push(period);
  }
  const phaseSums=phaseChecks(channels,rows);
  const motion=motionChecks(channels,rows);
  const angles=angleChecks(channels,rows);
  const causal=causalChecks(channels,rows);
  if(!causal && !periods.length && !phaseSums.length && !motion.length && !angles.length)return;
  const result={periods,phaseSums,motion,angles,...(causal && {causal})};
  if(motion.some(m=>m.zeroThroughout && m.tachChanged) && !angles.length)
    result.positionConsistency="Unverified: zero speed with changing pulse count; angular telemetry not observed in this window.";
  if(speed)result.rpmCandidate={...speed,rotationsHz:round(speed.rotationsHz)};
  return result;
}

const validationPolicy="Cite window IDs for observations. Use coverage to restrict every claim to windows containing its evidence. Never extend a point read to a window or bridge gaps. Before attributing a disturbance, verify the proposed input directly, its shape and the response in the same window. Before naming a control mode, verify its selector and actual input/output path. Error, saturation or constant current alone cannot identify a mode. Independently seek missing evidence before answering. "+
  "Use the signed KCL expectedMean from the tool, not the current sum. Each phase estimate assumes the other two readings are reliable in a three-wire system with consistent polarity. Zero is not an opposite sign. Do not infer which sensor failed from the sum alone. When motion signals disagree, independently verify all affected feedback quantities before localizing the fault. Constant cyclic values can result from synchronous sampling. A historical snapshot is not a live sensor. "+
  "When diagnosing a changed operating state, distinguish initial conditions, transient and sustained behavior. Check for simultaneous anomalies even if one symptom already has an explanation. A single zero or a static vector is inconclusive. Distinguish selective lack of response under changing demand from a measurement artifact using consistency across available signals. Identify the affected channel if supported. Keep physical and measurement explanations separate. Do not propose or perform active hardware tests. "+
  "For a causal diagnosis distinguish observations, hypotheses and unresolved alternatives. Test a competing explanation with independent evidence from available tools before attributing a cause. Explain what the additional observation rules out and what it cannot rule out. A repeated reading, derived copy, or common frequency alone does not establish causality. Check whether apparent corroboration is computed from the same signal. Avoid conclusions about limits without a specification. Do not claim a specific cause when no discriminating evidence is available. Use same-window period checks where relevant. Threshold crossings are estimates. Flag limited intervals or irregular spacing. Only if the RPM candidate is a measured shaft speed, order = signal Hz / (absolute mean RPM / 60) in cycles per revolution. Its reciprocal is revolutions per cycle. Keep those units distinct, and do not infer a mechanical source from a ratio alone.";
module.exports={windowEvidence,orderRatio,validationPolicy};
