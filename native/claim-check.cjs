"use strict";
const {windowEvidence}=require("./diagnosis.cjs");

// Claims refer to immutable samples of this turn. Never render provider prose,
// including units, durations or causal explanations supplied by the provider.
const contract='For final live motor analysis return ONLY {"claims":[{"id":<window integer>,"signal":"<exact channel>","test":"constant|zero|varying|periodic|step|equal|different|rms|within|tracking|range","other":"<second channel reference for equal/different/rms/within/tracking>"}]}. Choose one test per claim. equal is exact. rms reports error. within requires every absolute error <= 5% of reference peak. tracking requires varying reference, RMS error <= 5% and peak error <= 10% of reference AC RMS. These are diagnostic heuristics. Do not supply tolerances. 1-12 claims. Cite the most diagnostic signals, including competing evidence. Comparisons are pointwise in the same window and same unit. No prose or numbers beyond IDs. The plugin derives values and bounded interpretations. You may still request a tool if available.';
const insufficient="证据不足，未发布未经核实的诊断。";
const units=new Map(Object.entries({ma:"mA",rpm:"rpm",mnm:"mNm",mdeg:"mdeg",ms:"ms",mv:"mV",hz:"Hz"}));
const unit=n=>units.get(n.split("_").at(-1).toLowerCase())??"";
const fmt=x=>Number(x.toFixed(3));
const range=s=>s.span?s.lo+" 至 "+s.hi:String(s.lo);
// A phase is not the tracking reference of another phase. This also keeps
// phase, dq and different motor instances out of the same error metric.
function phasePair(signal,other){
  const phase=/^((?:.*[._])?i[abc])(_cmd)?_(ma|a)$/i;
  const a=phase.exec(signal),b=phase.exec(other);
  return (!a&&!b) || (a&&b&&a[1]===b[1]&&a[2]!==b[2]);
}
function inspect(frame){
  const {channels,rows,id}=frame;
  if(frame.fresh===false||frame.late===true||!Number.isSafeInteger(id)||frame.valid===false||!channels?.length||!rows||rows.length<2)return;
  if(!rows.every((r,i)=>r.length===channels.length+1&&r.every(Number.isFinite)&&(!i||r[0]>rows[i-1][0])))return;
  const data=new Map(channels.map((n,i)=>{
    const a=rows.map(r=>r[i+1]),lo=Math.min(...a),hi=Math.max(...a);
    return [n,{a,lo,hi,span:hi-lo}];
  }));
  const evidence=windowEvidence(frame);
  return {id,data,evidence,ms:fmt((rows.at(-1)[0]-rows[0][0])/1000)};
}
function hasResidual(g){
  return Math.abs(g.sumMean)>5*g.sumStdDev;
}
// Fixed screening thresholds, never accepted from the provider. Removing
// the reference DC term prevents a large bias from masking a missing ripple.
function compare(measured,reference){
  const x=measured.a,y=reference.a;
  if(x.length!==y.length||x.length<2)return;
  const mean=y.reduce((s,v)=>s+v,0)/y.length;
  let sum=0,energy=0,max=0,peak=0,diff=0;
  for(let i=0;i<x.length;i++){
    const err=Math.abs(x[i]-y[i]);
    sum+=err**2;
    energy+=(y[i]-mean)**2;
    max=Math.max(max,err);
    peak=Math.max(peak,Math.abs(y[i]));
    if(err)diff++;
  }
  if(!Number.isFinite(sum+energy+peak))return;
  const rms=Math.sqrt(sum/x.length),ac=Math.sqrt(energy/x.length);
  const tolerance=peak*0.05,rmsLimit=ac*0.05,maxLimit=ac*0.10;
  return {rms,max,diff,tolerance,rmsLimit,maxLimit,within:max<=tolerance,
    tracking:reference.span>0&&ac>0&&rms<=rmsLimit&&max<=maxLimit,dynamic:reference.span>0};
}
function describe(m,u){
  return "RMS 误差 "+fmt(m.rms)+" "+u+"，最大 "+fmt(m.max)+" "+u+
    "，"+(m.within?"未超出":"超出")+"容差 "+fmt(m.tolerance)+" "+u+
    (m.dynamic?(m.tracking?"，近似跟踪":"，未达到跟踪阈值"):"，静态参考不评动态跟踪");
}
function verifyOne(c,frames){
  const id=c?.id,f=frames.get(id);
  if(!f)return {error:"Unknown window. Cite only successful captures of this turn."};
  const {data,evidence:e,ms}=f,n=c.signal,v=data.get(n),second=data.get(c.other);
  if(!v||!/^[\w.\[\]]+$/.test(n))return {error:"Window #"+id+" lacks the cited signal. Check coverage."};
  const pair=["equal","different","rms","tracking","within"].includes(c.test);
  if(Object.keys(c).some(k=>!["id","test","signal",...(pair?["other"]:[])].includes(k)))
    return {error:"Unexpected claim field. Values, duration and units are computed locally."};
  const period=e?.periods.find(p=>p.name===n);
  let detail="";
  if(pair){
    if(!second||!unit(n)||unit(n)!==unit(c.other)||n===c.other||!/^[\w.\[\]]+$/.test(c.other))return {error:"Comparison requires two distinct same-unit signals in #"+id};
    if(!phasePair(n,c.other))
      return {error:"Different phase or axis. Use the measured phase and its own command together in #"+id+" or report individual ranges. Phase magnitude differences alone cannot diagnose a fault."};
    const m=compare(v,second);
    if(!m)return {error:"Invalid comparison data."};
    detail="，与 "+c.other+" 不同 "+m.diff+"/"+v.a.length+" 点，"+describe(m,unit(n));
    if((c.test==="equal"&&m.diff)||(c.test==="different"&&!m.diff)||
      (c.test==="within"&&!m.within)||(c.test==="tracking"&&!m.tracking))
      return {error:"Window #"+id+" has "+m.diff+" unequal samples. "+n+" vs "+c.other+
        " RMS="+fmt(m.rms)+", max="+fmt(m.max)+", within="+m.within+", tracking="+m.tracking+". Correct only this comparison.",metrics:m};
  }else if(typeof c.test!=="string"||!Object.hasOwn({constant:1,zero:1,varying:1,periodic:1,step:1,range:1},c.test)||
    c.test==="zero"&&(v.lo!==0||v.hi!==0)||c.test==="constant"&&v.span||
    c.test==="varying"&&!v.span||c.test==="periodic"&&!period||c.test==="step"&&!period?.twoLevel)
    return {error:"Unsupported test for "+n+" in #"+id+". Check actual range and complete intervals."};

  const label="窗口 #"+id+"（"+ms+" ms）";
  const line=label+" "+n+" "+v.lo+(v.span?" 至 "+v.hi:"")+(unit(n)?" "+unit(n):"")+
    (period?"，约 "+fmt(period.hz)+" Hz":"")+detail;
  return {line};
}

// Rebuild from this question's successful waveforms. A gap is closed only
// by a single qualifying window, never by the union of its column names.
const phases=["motor_ia_ma","motor_ib_ma","motor_ic_ma"];
const demands=phases.map(n=>n.replace("_ma","_cmd_ma"));
const trio=[...phases,...demands];
const zero=s=>s?.lo===0&&s.hi===0;
const stationary=f=>zero(f.data.get("motor_rpm"))&&f.data.get("motor_tach_edges")?.span===0;
const motorGroup=f=>f.evidence?.phaseSums.find(g=>g.names.every((n,i)=>n===phases[i]));
const complete=(f,names)=>names.every(n=>f.data.has(n));
function phaseEvidence(f,name){
  const g=motorGroup(f);
  if(!g?.zeroChannels.includes(name)||!complete(f,trio))return;
  const k=g.kcl.find(k=>k.name===name),r=g.response.find(r=>r.name===name);
  if(!r?.commandSpan||g.zeroChannels.length!==1||g.changingChannels.length!==2)return;
  const others=g.response.filter(x=>x.name!==name);
  if(others.length!==2||!others.every(x=>x.commandSpan>0))return;
  // At standstill the vector can have a large DC component. Require
  // consistency of the changing component as well as the total RMS.
  const reference=f.data.get(r.command);
  const inferred={a:reference.a.map((_,i)=>-k.from.reduce((s,n)=>s+f.data.get(n).a[i],0))};
  const match=compare(inferred,reference);
  if(!match)return;
  if(match.tracking&&k.rmsToCommand<r.rmsDifference/5&&others.every(x=>
    x.rmsDifference<r.rmsDifference/5&&compare(f.data.get(x.name),f.data.get(x.command))?.tracking))
    return "feedback";
  if(Math.max(Math.abs(k.expectedMin),Math.abs(k.expectedMax))<r.rmsDifference/5&&
    others.some(x=>x.rmsDifference>r.rmsDifference/5))return "path";
}

function review(frames){
  const all=[...frames.values()],checks=[];
  const stopped=all.filter(f=>zero(f.data.get("motor_rpm")));
  const movement=f=>f.evidence?.motion.some(m=>m.name==="motor_rpm"&&m.zeroThroughout&&m.tachChanged);
  function requireWindow(key,trigger,needed,qualifies,reason){
    if(!trigger)return;
    const witness=all.find(qualifies);
    if(witness){checks.push({key,opened:trigger.id,resolved:witness.id});return}
    const latest=all.at(-1);
    checks.push({key,opened:trigger.id,reason,requiredTogether:needed,
      absentInLatest:needed.filter(n=>!latest.data.has(n))});
  }
  for(const name of phases){
    const first=all.find(f=>zero(f.data.get(name)));
    if(!first)continue;
    const atRest=stopped.length>0&&!all.some(movement);
    const needed=atRest?[...trio,"motor_rpm","motor_tach_edges"]:trio;
    const phase=name[7].toUpperCase();
    const results=new Set(all.map(f=>phaseEvidence(f,name)).filter(Boolean));
    requireWindow("phase-"+phase,first,needed,f=>results.size===1&&(!atRest||stationary(f))&&!!phaseEvidence(f,name),
      "Zero phase "+phase+": verify changing demand and all three measured/command pairs together. "+
      (atRest?"Verify zero speed and unchanged pulse count in that same window. ":"")+
      (results.size>1?"Conflicting evidence. ":"")+"A static vector or ambiguous response is inconclusive.");
  }
  requireWindow("phases",all.find(f=>phases.some(n=>f.data.has(n))||zero(f.data.get("motor_rpm"))),
    phases,f=>!!motorGroup(f),"A single phase cannot establish current balance.");
  const residual=f=>motorGroup(f)&&hasResidual(motorGroup(f));
  requireWindow("residual",all.find(residual),trio,f=>residual(f)&&complete(f,trio),
    "Persistent current-sum residual requires simultaneous measured and commanded phases.");
  requireWindow("motion",stopped[0],["motor_rpm","motor_tach_edges"],f=>stationary(f)||movement(f),
    "Zero speed needs a simultaneous independent motion check.");
  requireWindow("angle",all.find(movement),["motor_rpm","motor_tach_edges","electrical_angle_mdeg"],
    f=>movement(f)&&f.evidence.angles.some(a=>a.increasingSteps>=2),
    "Motion conflict requires angular consistency in the same moving window.");
  // A short capture can contain a large excursion but no complete period.
  // Use span only to request evidence, never to infer a frequency.
  const periodic=(f,n)=>f.evidence?.periods.some(p=>p.name===n);
  const fluctuates=f=>{
    const speed=f.data.get("motor_rpm");
    return speed&&(periodic(f,"motor_rpm")||speed.span>0.05*Math.max(Math.abs(speed.lo),Math.abs(speed.hi)));
  };
  const load=f=>f.data.get("shaft_load_mNm")?.span;
  requireWindow("load",all.find(fluctuates),["motor_rpm","shaft_load_mNm"],
    f=>fluctuates(f)&&f.data.has("shaft_load_mNm"),
    "Speed variation: disturbance input and response not verified together. Include enough time to check recurrence.");
  const concurrent=f=>fluctuates(f)&&load(f);
  requireWindow("recurrence",all.find(concurrent),["motor_rpm","shaft_load_mNm"],
    f=>concurrent(f)&&periodic(f,"shaft_load_mNm")&&periodic(f,"motor_rpm"),
    "Co-varying load and speed lack complete intervals. Seek a longer valid time span; do not infer periodicity from one transition.");
  requireWindow("response",all.find(load),["shaft_load_mNm","motor_rpm"],
    f=>load(f)&&f.evidence?.causal?.varyingResponses.length,"Load variation lacks a simultaneous changing response.");
  const loop=["speed_loop_enabled","speed_loop_feedback_rpm","motor_iq_cmd_ma"];
  requireWindow("control",stopped[0]??all.find(f=>f.data.has(loop[0])),loop,
    f=>complete(f,loop)&&!f.data.get(loop[0]).span&&[0,1].includes(f.data.get(loop[0]).lo),
    "Control mode unverified: selector and actual input/output path not observed together.");
  return checks;
}

// Closing acquisition is stricter than accepting individual claims. A
// short or contradictory series may still support a limited observation.
function canConclude(frames,checks=review(frames)){
  const all=[...frames.values()];
  if(!checks.some(c=>c.key==="phases")||checks.some(c=>c.resolved==null))return false;
  if(all.some(f=>f.ms<100 || f.data.values().next().value.a.length<64))return false;
  const groups=all.map(motorGroup).filter(Boolean);
  if(!groups.length || groups.some(g=>g.changingChannels.length<2))return false;
  // Don't join evidence from different operating states.
  if(new Set(groups.map(g=>g.zeroChannels.join(","))).size>1)return false;
  const speeds=all.filter(f=>f.data.has("motor_rpm"));
  if(!speeds.length)return false;
  const values=speeds.map(f=>f.data.get("motor_rpm"));
  if(Math.max(...values.map(v=>v.lo))>Math.min(...values.map(v=>v.hi)))return false;
  if(values.some(zero)){
    if(!values.every(zero))return false;
    const tach=speeds.map(f=>f.data.get("motor_tach_edges")).filter(Boolean);
    if(!tach.length || new Set(tach.map(t=>!!t.span)).size!==1)return false;
    if(tach[0].span&&!speeds.some(f=>f.evidence?.angles.some(a=>a.constantDespitePulses)))return false;
  }else{
    const aligned=speeds.some(f=>{
      const ref=f.data.get("motor_ref_rpm");
      return ref && compare(f.data.get("motor_rpm"),ref)?.within;
    });
    if(!aligned&&!checks.some(c=>c.key==="load"))return false;
    if(speeds.some(f=>f.data.get("motor_tach_edges")?.span===0))return false;
  }
  if(groups.some(hasResidual)&&!groups.some(g=>g.zeroChannels.length)){
    if(!groups.every(hasResidual))return false;
    const identifiable=groups.some(g=>g.response?.length===3 &&
      g.kcl.filter(k=>k.rmsToCommand<g.response.find(r=>r.name===k.name)?.rmsDifference/5).length===1);
    if(!identifiable)return false;
  }
  return true;
}

function check(text,frames,allowMore=true,previous=[]){
  let doc;
  try{doc=JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i,"$1"))}catch{}
  const accepted=[],rejected=[],lines=new Set(),findings=new Set(),gaps=new Set();
  const keys=new Set();
  function retain(c,index){
    const result=verifyOne(c,frames);
    if(result.error){
      rejected.push({index,error:result.error});
      return;
    }
    const key=JSON.stringify([c.id,c.signal,c.test,c.other]);
    if(keys.has(key))return;
    keys.add(key);
    accepted.push(c);
    lines.add(result.line);
  }
  previous.forEach(retain);
  if(!Array.isArray(doc?.claims)||Object.keys(doc).length!==1||!doc.claims.length||doc.claims.length>12)
    rejected.push({index:0,error:"Expected only a claims array per final contract."});
  else doc.claims.forEach((c,i)=>retain(c,i+1));

  const checks=review(frames);
  // Check omissions independently of the provider's selection. Keep every
  // derived statement local to its source frame, even across retries.
  const paragraphs=[];
  for(const {data,evidence:e,id,ms} of frames.values()){
    const facts=[];
    const note=(s,include=true)=>{
      findings.add("窗口 #"+id+" · "+s);
      if(include)facts.push(s);
    };
    for(const [name,signal] of data){
      if(!/^motor_i[abcq]_ma$/.test(name))continue;
      const reference=data.get(name.replace(/_ma$/,"_cmd_ma"));
      const metrics=reference&&compare(signal,reference);
      if(metrics&&(!metrics.within||(metrics.dynamic&&metrics.diff)))
        note(name+" 对指令 "+describe(metrics,"mA")+"。",false);
    }
    const enabled=data.get("speed_loop_enabled");
    if(data.get("shaft_load_mNm")?.span){
      const p=e?.periods.find(p=>p.name==="shaft_load_mNm");
      const summary=p?.twoLevel?"两级负载阶跃 "+p.twoLevel.levels.join(" / ")+" mNm，平台约 "+
        [...new Set(p.twoLevel.dwellMs.map(fmt))].join("–")+" ms":"负载波动";
      if(e?.causal?.varyingResponses.length)note(summary+(p?"，约 "+fmt(p.hz)+" Hz":"")+"，同窗响应变化支持负载扰动，不能唯一归因。");

    }
    const v=data.get("motor_rpm");
    if(v){
      const period=e?.periods.find(p=>p.name==="motor_rpm");
      const tach=data.get("motor_tach_edges"),feedback=data.get("speed_loop_feedback_rpm");
      const ref=data.get("motor_ref_rpm");
      note((ref?"目标转速 "+range(ref)+" rpm，":"")+"上报转速 "+range(v)+" rpm。");
      if(!v.span&&!v.lo){
        if(tach?.a.at(-1)>tach?.a[0]&&tach.a.every((x,i)=>!i||x>=tach.a[i-1])){
          note("上报零速但测速计数增加 "+(tach.a.at(-1)-tach.a[0])+"，疑似转速遥测异常。");

        }else if(tach&&!tach.span)note("零速且测速计数不变，符合停转表现，机械堵转尚未证实。");
        else note("上报零速，不能单凭该值确认停转。");
      }else if(period)note("转速周期波动，峰峰值 "+v.span+" rpm，约 "+fmt(period.hz)+" Hz。");
      else if(v.span)note("转速峰峰值 "+v.span+" rpm，本窗未核实周期。");
      else if(!v.span&&ref&&!ref.span&&v.lo===ref.lo)note("本窗转速与目标一致。");
      if(feedback){
        const diff=v.a.filter((x,i)=>x!==feedback.a[i]).length;
        if(diff)note("控制反馈 "+range(feedback)+" rpm，上报转速与控制反馈不同 "+diff+"/"+v.a.length+" 点，需考虑读取时差。");
      }
    }
    if(enabled?.lo===1&&!enabled.span&&data.has("speed_loop_feedback_rpm")&&data.has("motor_iq_cmd_ma"))
      note("速度环使能，输入和输出同窗可见，交轴电流指令 "+range(data.get("motor_iq_cmd_ma"))+" mA，不能据此断定动态性能。");
    for(const a of e?.angles??[])if(a.constantDespitePulses)
      note("电角度恒定在 "+a.firstMdeg+" mdeg，测速计数增加 "+a.tachDelta+"，疑似角度遥测冻结，仍需排除同步采样。");
    for(const g of e?.phaseSums??[]){
      if(!g.names.every(n=>/^motor_i[abc]_ma$/.test(n)))continue;
      const residual=hasResidual(g);
      if(!g.zeroChannels.length&&!residual&&stationary({data}))
        note("静止时各相电流幅值可以不同，仅凭幅值差异不能判定相故障。");
      if(!g.zeroChannels.length&&!residual&&v&&!zero(v)&&g.changingChannels.length===3)
        note("三相电流均有变化，三相和均值 "+fmt(g.sumMean)+" mA。");
      if(residual)note("三相电流和均值 "+fmt(g.sumMean)+" mA，存在持续残差，不能仅凭总和定位故障相。");
      const biasCandidates=residual&&!g.zeroChannels.length&&g.response.length===3&&g.response.every(r=>r.commandSpan>0)?
        g.kcl.filter(k=>k.rmsToCommand<g.response.find(r=>r.name===k.name).rmsDifference/5):[];
      for(const k of g.kcl){
        const r=g.response.find(x=>x.name===k.name),phase=k.name[7].toUpperCase();
        if(g.zeroChannels.includes(k.name)){
          note(phase+" 相全零，三线制假设下反推均值 "+fmt(k.expectedMean)+" mA。");
          if(!checks.some(c=>c.key==="phase-"+phase&&c.resolved===id))continue;
          const evidence=phaseEvidence({data,evidence:e},k.name);
          if(evidence)note(phase+" 相指令 "+range(data.get(r.command))+" mA，反推电流与指令的 RMS 误差 "+fmt(k.rmsToCommand)+" mA。");
          if(evidence==="feedback")
            note(phase+" 相反推值及另两相均跟随指令，优先怀疑反馈卡零。");
          else if(evidence==="path")
            note(phase+" 相指令变化而实测和反推均接近零，支持电流通路缺相，开路位置未确定。");
        }else if(biasCandidates.length===1&&biasCandidates[0]===k)
          note(phase+" 相实测相对反推均值偏差 "+fmt(g.sumMean)+" mA，疑似偏置，假设另两相可信。该相实测与指令的 RMS 误差 "+fmt(r.rmsDifference)+" mA。");
      }
    }
    if(facts.length)paragraphs.push("窗口 #"+id+"（"+ms+" ms）"+facts.join(""));
  }
  for(const c of checks)if(c.reason)gaps.add(c.reason+" Needed together: "+c.requiredTogether.join(", ")+".");
  const issues=rejected.map(r=>"[item "+r.index+"] "+r.error);
  if(allowMore)issues.push(...gaps);
  const error=issues.join(" ")||undefined;
  const output=[...findings,...lines];
  if(output.some(line=>line.includes("RMS 误差")))
    output.push("诊断参考值，非设备规格。容差为参考绝对峰值的 5%，跟踪要求 RMS 和最大误差分别不超过参考交流 RMS 的 5% 和 10%。");
  const labels={recurrence:"负载与转速周期",phases:"三相电流同窗覆盖",motion:"零速与脉冲",control:"控制使能与输入输出",load:"扰动与转速",response:"负载响应",angle:"角度与运动",residual:"三相残差"};
  for(const c of checks){
    const label=labels[c.key]??c.key.at(-1)+" 相零电流辨别";
    output.push(c.reason?label+" 证据不完整，未确认相关根因。":label+" 已由窗口 #"+c.resolved+" 核对。");
  }
  if(rejected.length)output.push("本稿有 "+rejected.length+" 项未通过，已排除，仅保留核实结果。");
  output.push("结论限于列出的采样窗口，不推断间隔内状态。");
  const retained=accepted.length?output.join("\n"):insufficient;
  // Only kernel-produced sentences can enter the short Chat response. Each
  // paragraph owns one window, including its values and any qualifications.
  const summary=!accepted.length?insufficient:!paragraphs.length?retained:
    [...paragraphs,...(error?["校验未全部通过，仅列出已核实的观测。"]:[]),output.at(-1)].join("\n\n");
  return {accepted,rejected,checks,error,retained,summary,answer:error?undefined:retained};
}
module.exports={inspect,check,contract,insufficient,compare,review,canConclude};
