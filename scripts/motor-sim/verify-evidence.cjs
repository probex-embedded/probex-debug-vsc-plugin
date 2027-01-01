// Independent recomputation from the archived rows, without plugin statistics.
"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const dir=process.argv[2];
const read=file=>fs.readFileSync(path.join(dir,file),"utf8");
const cases=read("cases.jsonl").trim().split("\n").map(JSON.parse);
const close=(got,want)=>assert(Math.abs(got-want)<=Math.max(Math.abs(want)*0.000006,1e-8),got+" vs "+want);
const lines=[["round","window","signal","intervals","signal_Hz","shaft_Hz","cycles_per_revolution","revolutions_per_cycle"]];
const signed=[["round","window","channel","measured_mean","kcl_mean","command_mean","measured_opposite","measured_pairs","command_opposite","command_pairs","command_rms_error"]];
let windows=0,checks=0,angleChecks=0;
const coverage=[["round","window","channel","min","max","changes","first_change_us"]];
const review=fs.existsSync(path.join(dir,"review.json"))?JSON.parse(read("review.json")):null;
const claims=[["round","window","signal","test","other","min","max","duration_ms","unequal","points"]];
const comparisons=[["round","window","measured","reference","points","different","rms","max_error","peak_tolerance","within","ac_rms","rms_limit","max_limit","tracking"]];
const witnesses=[["round","after_window","check","trigger","witness","missing_in_latest"]];
for(const c of cases){
  const observed=new Map();
  const accepted=review?.[c.round]?.at(-1);
  const selected=accepted?.accepted??(accepted&&!accepted.error?JSON.parse(accepted.draft.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,"$1")).claims:[]);
  const before=claims.length;
  const seen=[];
  for(const m of c.measures){
    const report=JSON.parse(m.split("返回结果\n")[1].replace(/窗口 #\d+$/,""));
    if(report.source!=="periodic_dump")continue;
    const {frame}=JSON.parse(read("capture-"+report.id+".json"));
    windows++;
    observed.set(frame.id,frame);
    for(const item of report.evidenceReview??[]){
      const target=observed.get(item.resolved);
      if(item.reason){
        assert.equal(item.resolved,undefined);
        assert.deepEqual(item.absentInLatest,item.requiredTogether.filter(n=>!frame.channels.includes(n)));
      }else{
        assert(target,"Witness must already exist in this round");
        const values=n=>{
          const index=target.columns.indexOf(n);
          assert(index>0,n+" missing in witness #"+target.id);
          return target.rows.map(row=>row[index]);
        };
        const varying=n=>new Set(values(n)).size>1;
        const stopped=()=>assert(values("motor_rpm").every(x=>x===0));
        if(item.key==="motion"){stopped();values("motor_tach_edges")}
        if(item.key==="angle"){stopped();assert(varying("motor_tach_edges"));values("electrical_angle_mdeg")}
        if(item.key==="recurrence")for(const n of ["shaft_load_mNm","motor_rpm"]){
          const v=values(n),mid=(Math.min(...v)+Math.max(...v))/2;
          assert(v.filter((x,i)=>i>0&&v[i-1]<mid&&x>=mid).length>=2);
        }
        if(item.key==="load"){assert(varying("motor_rpm"));values("shaft_load_mNm")}
        if(item.key==="response"){assert(varying("shaft_load_mNm"));assert(["motor_rpm","speed_loop_feedback_rpm","motor_iq_ma"].some(n=>target.channels.includes(n)&&varying(n)))}
        if(item.key==="control"){
          assert(!varying("speed_loop_enabled"));values("speed_loop_feedback_rpm");values("motor_iq_cmd_ma");
        }
        const names=["motor_ia_ma","motor_ib_ma","motor_ic_ma"];
        if(item.key==="phases")names.forEach(values);
        if(item.key==="residual")names.forEach(n=>{values(n);values(n.replace("_ma","_cmd_ma"))});
        if(item.key.startsWith("phase-")){
          const phase="motor_i"+item.key.at(-1).toLowerCase()+"_ma";
          const others=names.filter(n=>n!==phase);
          names.forEach(n=>assert(varying(n.replace("_ma","_cmd_ma"))));
          assert(values(phase).every(x=>x===0));
          others.forEach(n=>assert(varying(n)));
          const command=n=>values(n.replace("_ma","_cmd_ma"));
          const rms=v=>Math.hypot(...v)/Math.sqrt(v.length);
          const peak=v=>Math.max(...v.map(Math.abs));
          const subtract=(a,b)=>a.map((v,i)=>v-b[i]);
          const follows=(v,ref)=>{
            const err=subtract(v,ref),avg=ref.reduce((s,x)=>s+x,0)/ref.length;
            const ac=rms(ref.map(x=>x-avg));
            return ac>0&&rms(err)<=ac/20&&peak(err)<=ac/10;
          };
          const [a,b]=others.map(values),expected=a.map((v,i)=>-v-b[i]);
          const demand=command(phase),base=rms(demand)/5;
          const errors=others.map(n=>rms(subtract(values(n),command(n))));
          const path=peak(expected)<base&&errors.some(x=>x>base);
          const stuck=rms(subtract(expected,demand))<base&&follows(expected,demand)&&
            others.every((n,i)=>errors[i]<base&&follows(values(n),command(n)));
          assert.notEqual(path,stuck,"Zero-phase result must be discriminating");
          const label=path?"支持电流通路缺相":"优先怀疑反馈卡零";
          if(c.reply.includes("窗口 #"+target.id+" · "+item.key.at(-1)+" 相反推值")||
             c.reply.includes("窗口 #"+target.id+" · "+item.key.at(-1)+" 相指令变化"))
            assert(c.reply.split("\n").some(line=>line.startsWith("窗口 #"+target.id+" · "+item.key.at(-1)+" 相")&&line.includes(label)));

          if([...observed.values()].some(f=>f.channels.includes("motor_rpm")&&f.rows.every(r=>r[f.columns.indexOf("motor_rpm")]===0))){
            stopped();assert(!varying("motor_tach_edges"));
          }
        }
      }
      witnesses.push([c.round+1,frame.id,item.key,item.opened,item.resolved??"",item.absentInLatest?.join(" ")??""]);
    }

    const data=n=>{
      const k=frame.columns.indexOf(n);
      assert(k>0);
      return frame.rows.map(row=>row[k]);
    };
    const pairs=new Map();
    function pair(name,reference){
      const key=JSON.stringify([name,reference]);
      if(pairs.has(key))return pairs.get(key);
      const a=data(name),b=data(reference),errors=a.map((x,i)=>x-b[i]);
      const rms=Math.hypot(...errors)/Math.sqrt(a.length);
      const max=Math.max(...errors.map(Math.abs)),tol=Math.max(...b.map(Math.abs))/20;
      const mean=b.reduce((s,x)=>s+x,0)/b.length;
      const ac=Math.hypot(...b.map(x=>x-mean))/Math.sqrt(b.length);
      const within=max<=tol,tracking=new Set(b).size>1&&rms<=ac/20&&max<=ac/10;
      const result={within,tracking,rms,max,tol};
      pairs.set(key,result);
      comparisons.push([c.round+1,frame.id,name,reference,b.length,errors.filter(Boolean).length,rms,max,tol,within,ac,ac/20,ac/10,tracking]);
      return result;
    }
    for(const n of frame.channels){
      const ref=n.replace(/_ma$/,"_cmd_ma");
      if(/^motor_i[abcq]_ma$/.test(n)&&frame.channels.includes(ref))pair(n,ref);
    }
    for(const claim of selected.filter(x=>x.id===frame.id)){
      const v=data(claim.signal),min=Math.min(...v),max=Math.max(...v);
      const duration=(frame.rows.at(-1)[0]-frame.rows[0][0])/1000;
      const other=claim.other&&data(claim.other);
      const unequal=other?v.reduce((s,x,i)=>s+Number(x!==other[i]),0):null;
      const metric=other&&pair(claim.signal,claim.other);
      if(metric&&accepted?.accepted){
        const label="窗口 #"+frame.id+"（"+Number(duration.toFixed(3))+" ms） "+claim.signal+" ";
        const line=c.reply.split("\n").find(x=>x.startsWith(label)&&x.includes("与 "+claim.other+" 不同 "));
        assert(line&&line.includes("RMS 误差 "+Number(metric.rms.toFixed(3))+" ")&&line.includes("最大 "+Number(metric.max.toFixed(3))+" "));
        assert(line.includes(metric.within?"未超出容差 ":"，超出容差 "));
        assert.equal(line.includes("近似跟踪"),metric.tracking);
      }
      switch(claim.test){
        case "rms":assert(metric);break;
        case "tracking":assert(metric.tracking);break;
        case "within":assert(metric.within);break;
        case "zero":assert(v.every(x=>x===0));break;
        case "constant":assert.equal(min,max);break;
        case "varying":assert(min<max);break;
        case "equal":assert.equal(unequal,0);break;
        case "different":assert(unequal>0);break;
        case "step":
        case "periodic":{
          if(claim.test==="step")assert.equal(new Set(v).size,2);
          const mid=(min+max)/2;
          assert(v.filter((x,i)=>i&&x>=mid&&v[i-1]<mid).length>=2);
          break;
        }
        default:assert.equal(claim.test,"range");
      }
      assert(c.reply.includes("窗口 #"+frame.id+"（"+Number(duration.toFixed(3))+" ms） "+claim.signal+" "+min+(min===max?"":" 至 "+max)));
      claims.push([c.round+1,frame.id,claim.signal,claim.test,claim.other,min,max,duration,unequal,v.length]);
    }
    const avg=a=>a.reduce((s,v)=>s+v,0)/a.length;
    const e=report.evidence;
    seen.push({id:frame.id,channels:frame.channels});
    if(report.coverage)assert.deepEqual(report.coverage,seen);
    for(const name of frame.channels){
      const v=data(name);
      const edges=frame.rows.filter((_,i)=>i && v[i]!==v[i-1]);
      coverage.push([c.round+1,frame.id,name,Math.min(...v),Math.max(...v),edges.length,edges[0]?.[0]]);
    }
    if(!e)continue;
    if(e.causal){
      for(const [field,name] of Object.entries({load_mNm:"shaft_load_mNm",speedLoopEnable:"speed_loop_enabled",
        feedbackRPM:"speed_loop_feedback_rpm",commandMA:"motor_iq_cmd_ma"})){
        const v=frame.channels.includes(name)?data(name):[];
        assert.deepEqual(e.causal[field],v.length?[Math.min(...v),Math.max(...v)]:undefined);
      }
    }
    const ref=e.rpmCandidate;
    const shaft=ref?Math.abs(avg(data(ref.name)))/60:null;
    if(ref)close(ref.rotationsHz,shaft);
    for(const p of e.periods){
      const values=data(p.name);
      // All firmware telemetry is integer valued.
      const level=Math.ceil((Math.max(...values)+Math.min(...values))/2);
      const edges=[];
      for(let i=1;i<values.length;i++){
        if(values[i-1]<level && values[i]>=level)edges.push(frame.rows[i][0]);
      }
      assert.equal(edges.length-1,p.observedIntervals);
      const hz=1e6*(edges.length-1)/(edges.at(-1)-edges[0]);
      close(p.hz,hz);
      if(shaft){
        close(p.cyclesPerRevolution,hz/shaft);
        close(p.revolutionsPerCycle,shaft/hz);
        checks++;
      }else assert.equal(p.cyclesPerRevolution,undefined);
      lines.push([c.round+1,frame.id,p.name,edges.length-1,hz,shaft,shaft?hz/shaft:null,shaft?shaft/hz:null]);
    }
    for(const m of e.motion??[]){
      assert.equal(m.zeroThroughout,data(m.name).every(x=>x===0));
      const base=m.name.slice(0,-3);
      if(m.tachChanged!=null)assert.equal(m.tachChanged,new Set(data(base+"tach_edges")).size>1);
      if(m.previousRPM!=null)assert(data(base+"prior_rpm").every(x=>x===m.previousRPM));
      if(m.transitionAgeMs){
        const ages=data(base+"transition_ms");
        assert.deepEqual(m.transitionAgeMs,[ages[0],ages.at(-1)]);
      }
    }
    for(const a of e.angles??[]){
      const angles=data(a.name).map(x=>((x%360000)+360000)%360000);
      assert.equal(a.changes,angles.slice(1).filter((x,i)=>x!==angles[i]).length);
      if(a.tachName){
        const pulses=data(a.tachName);
        assert.equal(pulses.at(-1)-pulses[0],a.tachDelta);
        assert.equal(new Set(pulses).size-1,a.increasingSteps);
      }
      assert.equal(a.constantDespitePulses,new Set(angles).size===1 && a.increasingSteps>=2);
      angleChecks++;
    }
    for(const g of e.phaseSums){
      if(g.zeroChannels)assert.deepEqual(g.zeroChannels,g.names.filter(n=>data(n).every(x=>x===0)));
      if(g.changingChannels)assert.deepEqual(g.changingChannels,g.names.filter(n=>new Set(data(n)).size>1));
      for(const v of g.response??[]){
        const measured=data(v.name),requested=data(v.command);
        assert.equal(v.commandSpan,Math.max(...requested)-Math.min(...requested));
        close(v.rmsDifference,Math.sqrt(avg(measured.map((x,i)=>(x-requested[i])**2))));
      }
      const [a,b,d]=g.names.map(data);
      const sum=a.map((x,i)=>x+b[i]+d[i]);
      for(const k of g.kcl??[]){
        const measured=data(k.name),expected=measured.map((v,i)=>v-sum[i]);
        close(k.measuredMean,avg(measured));
        close(k.expectedMean,avg(expected));
        assert.equal(k.expectedMin,Math.min(...expected));
        assert.equal(k.expectedMax,Math.max(...expected));
        const signs=(v,pairs,opposite)=>{
          const indices=v.map((_,i)=>i).filter(i=>v[i] && expected[i]);
          assert.equal(pairs,indices.length);
          assert.equal(opposite,indices.filter(i=>Math.sign(v[i])!==Math.sign(expected[i])).length);
        };
        signs(measured,k.measuredNonzeroPairs,k.measuredOppositeSignPairs);
        if(k.commandMean!=null){
          const cmd=data(k.name.replace("_ma","_cmd_ma"));
          close(k.commandMean,avg(cmd));
          close(k.rmsToCommand,Math.sqrt(avg(expected.map((v,i)=>(v-cmd[i])**2))));
          signs(cmd,k.nonzeroPairs,k.oppositeSignPairs);
        }
        signed.push([c.round+1,frame.id,k.name,avg(measured),avg(expected),k.commandMean,k.measuredOppositeSignPairs,k.measuredNonzeroPairs,k.oppositeSignPairs,k.nonzeroPairs,k.rmsToCommand]);
      }
      const mean=avg(sum);
      close(g.sumMean,mean);
      assert.equal(g.sumMin,Math.min(...sum));
      assert.equal(g.sumMax,Math.max(...sum));
      close(g.sumStdDev,Math.sqrt(avg(sum.map(x=>(x-mean)**2))));
    }
  }
  assert.equal(claims.length-before,selected.length);
}
fs.writeFileSync(path.join(dir,"witnesses.csv"),witnesses.map(a=>a.join(",")).join("\n")+"\n");
fs.writeFileSync(path.join(dir,"comparisons.csv"),comparisons.map(a=>a.join(",")).join("\n")+"\n");
if(review)fs.writeFileSync(path.join(dir,"claims.csv"),claims.map(a=>a.join(",")).join("\n")+"\n");
fs.writeFileSync(path.join(dir,"coverage.csv"),coverage.map(a=>a.join(",")).join("\n")+"\n");
fs.writeFileSync(path.join(dir,"frequency.csv"),lines.map(a=>a.join(",")).join("\n")+"\n");
fs.writeFileSync(path.join(dir,"kcl.csv"),signed.map(a=>a.join(",")).join("\n")+"\n");
console.log({windows,frequencies:lines.length-1,checks,kcl:signed.length-1,angleChecks});
