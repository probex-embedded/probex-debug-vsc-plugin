// Build an offline replay from one HIL run, never from stitched case files.
"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const dir=process.argv[2], out=path.resolve(process.argv[3]??"outputs/motor-session");
const read=f=>fs.readFileSync(path.join(dir,f));
const lines=f=>read(f).toString().trim().split("\n").map(x=>JSON.parse(x));
const run=JSON.parse(read("run.json")),cases=lines("cases.jsonl"),calls=lines("provider.jsonl");
const dap=lines("dap-events.jsonl").filter(e=>e.type==="request");
assert.deepEqual(dap.filter(e=>["attach","launch","restart"].includes(e.command)).map(e=>e.command),["launch"]);
assert.equal(new Set(dap.map(e=>e.elf)).size,1);
assert.equal(dap[0].elf,run.elf);
const compound=run.suite==="compound";
assert.equal(cases.length,compound?4:6);
assert.deepEqual(cases.map(c=>c.mode),run.order);
if(compound)assert.deepEqual(run.order,[4,6,7,8]);
else assert.deepEqual([...run.order].sort(),[0,1,2,3,4,5]);
const hasObservations=fs.existsSync(path.join(dir,"observation.jsonl"));
const rx=hasObservations
  ?lines("observation.jsonl").filter(o=>o.session===run.sessionId && o.status==="running").flatMap(o=>o.rx??[])
  :JSON.parse(read("current.json")).instruments.rtt.entries.filter(e=>e.dir==="rx").map(e=>[e.time,e.text]);
const assets=["failures.txt","run.json","cases.jsonl","results.txt","dap-events.jsonl","provider.jsonl","lifecycle.jsonl","observation.jsonl","setup.png","launch.png","running.png"];
const numbers=new Set(),models=new Set(),questions=new Set();
for(const [idx,c] of cases.entries()){
  assert.equal(c.sessionId,run.sessionId);
  assert(require("./blind.cjs").validAnswer(c.reply),"No model answer");
  assert.equal(idx,c.round);
  if(idx)assert(c.start>cases[idx-1].end);
  const receipt=rx.find(([time,text])=>time<c.start && time>(cases[idx-1]?.end??0) && text.trim()==="mode="+c.mode);
  assert(receipt,"Missing RTT receipt");
  c.receipt=receipt[0];
  c.calls=calls.filter(x=>x.time>=c.start && x.time<=c.end);
  if(c.calls.some(x=>x.configured)&&run.effort==="adaptive"){
    for(const x of c.calls){
      assert(["low","high"].includes(x.configured));
      assert.equal(x.effort,x.attempt?"low":x.configured);
    }
    assert(c.calls.filter(x=>x.effort==="high").length<=2*c.attempts);
  }
  const first=c.calls.find(x=>x.input);
  assert(first);
  assert.deepEqual(first.input.history,[]);
  // The Chat renderer strips heading, bold and inline code markers.
  const plain=text=>text.replace(/^\x60{3}json\s*$/gm,"").replace(/^#{1,6} +/gm,"").replace(/[*\x60\s]/g,"");
  const verifier=require("../../native/claim-check.cjs");
  const drafts=c.calls.filter(x=>x.answer&&!x.call);
  const last=drafts.at(-1);
  if(last?.system.includes(verifier.contract)){
    c.review=[];
    let kept=[];
    for(const [i,draft] of drafts.entries()){
      const frames=new Map();
      for(const h of draft.input.history.filter(h=>h.source==="periodic_dump")){
        const raw=JSON.parse(read("capture-"+h.id+".json"));
        assert.equal(raw.sessionId,run.sessionId);
        assert(raw.frame.time>=c.start&&raw.frame.time<=draft.time);
        frames.set(h.id,verifier.inspect(raw.frame));
      }
      const revisions=draft.input.repairs??[];
      assert.equal(revisions.length,i);
      const used=draft.input.history.filter(h=>h.tool).length;
      const checked=verifier.check(draft.answer,frames,!draft.input.conclusion&&i<2&&used<12,kept);
      const previous=kept.length;
      kept=checked.accepted;
      const published=checked.answer??(i===2?checked.retained:undefined);
      if(draft===last){
        assert(published);
        assert.equal(plain(published),plain(c.reply));
      }else{
        assert(!published);
        const next=drafts[i+1].input.repairs[i];
        assert(next.startsWith("ProbeX verification: "+checked.error));
        assert(next.trimEnd().endsWith("Rejected draft: "+draft.answer.slice(0,3000)));
      }
      c.review.push({previous,checks:checked.checks,accepted:kept,rejected:checked.rejected,draft:draft.answer,windows:[...frames.keys()],error:checked.error,
        additionalTools:draft===last?[]:drafts[i+1].input.history.slice(draft.input.history.length).filter(h=>h.tool)});
    }
  }else assert.equal(plain(last.answer),plain(c.reply));
  for(const x of c.calls.filter(x=>x.input)){
    questions.add(x.input.question);
    for(const m of x.models)models.add(m);
    assert(!x.input.history.some(h=>h.tool==="probex_ram" || h.tool==="probex_rtt"));
    assert(!JSON.stringify(x.input).includes("mode="));
  }
  const reports=c.measures.map(text=>JSON.parse(text.split("返回结果\n")[1].replace(/窗口 #\d+$/,"")));
  const frames=reports.filter(v=>v.source==="periodic_dump");
  c.reads=reports.filter(v=>v.rows && !v.columns).length;
  c.retries=reports.filter(v=>v.attempts?.length).map(v=>v.attempts);
  // Match the canonical requests in the provider history with the operations
  // actually displayed by the extension, not just the model's intended calls.
  const history=c.calls.filter(x=>x.input).at(-1).input.history;
  c.actions=history.filter(item=>item.tool);
  assert.equal(history.length,2*reports.length);
  assert.equal(c.actions.length,reports.length);
  for(const [i,action] of c.actions.entries()){
    assert.deepEqual(history[i*2],action);
    const {tool,...args}=action;
    assert.deepEqual(args,JSON.parse(c.measures[i].split("调用参数\n")[1].split("\n返回结果")[0]));
    const expected=run.compact&&reports[i].source==="periodic_dump"?
      require("../../native/model.cjs").motorObservation(reports[i]):reports[i];
    assert.deepEqual(history[i*2+1],expected);
  }
  const requested=c.calls.filter(x=>x.call).map(x=>x.call);
  if(requested.length && c.attempts===1)assert.deepEqual(c.actions,requested);
  c.wrapped=c.calls.filter(x=>x.call && !x.answer.trim().startsWith("{")).length;
  c.nested=c.calls.filter(x=>x.call && /"(?:args|arguments)"\s*:/.test(x.answer)).length;
  assert.equal(first.input.question,"这台电机现在有什么异常？");
  assert(!JSON.stringify(first.input).includes("motor_"));
  c.failed=reports.filter(v=>v.error).length;
  c.windows=[];
  const coverage=[],observed=new Map();

  for(const result of frames){
    const file="capture-"+result.id+".json", {sessionId,frame}=JSON.parse(read(file));
    assert.equal(sessionId,run.sessionId);
    assert(frame.time>=c.start && frame.time<=c.end);
    assert(!numbers.has(frame.id));
    numbers.add(frame.id);
    for(const k of ["id","time","hz","count","columns","stats"])assert.deepEqual(frame[k],result[k]);
    assert.equal(frame.rows.length,frame.count);
    assert.deepEqual(frame.attempts,result.attempts);
    assert.deepEqual(frame.adjustment,result.adjustment);
    if(result.adjustment){
      const action=c.actions[reports.indexOf(result)];
      const {requestedHz,plannedHz,supportedHz}=result.adjustment;
      assert.equal(requestedHz,action.rate);
      assert.equal(frame.count,action.count??256);
      assert.notEqual(plannedHz,requestedHz);
      assert.equal(plannedHz,frame.attempts?.[0]?.rate??frame.rate);
      assert(supportedHz.includes(plannedHz) && plannedHz>=frame.count);
      for(const hz of supportedHz.filter(n=>n>=frame.count))
        assert(Math.abs(hz-requestedHz)>=Math.abs(plannedHz-requestedHz));
    }
    if(frame.attempts){
      assert.equal(frame.attempts.at(-1).rate,frame.rate);
      assert(frame.attempts.every((a,i)=>!i || a.rate<frame.attempts[i-1].rate));
    }
    assert.deepEqual(frame.rows[0],result.first);
    assert.deepEqual(frame.rows.at(-1),result.last);
    coverage.push({id:frame.id,channels:frame.channels});
    if(result.coverage)assert.deepEqual(result.coverage,coverage);
    if(result.evidence){
      const computed=require("../../native/diagnosis.cjs").windowEvidence(frame);
      assert.deepEqual(JSON.parse(JSON.stringify(computed)),result.evidence);
    }
    observed.set(frame.id,verifier.inspect(frame));
    const checks=verifier.review(observed);
    if(c.review)assert.deepEqual(result.evidenceReview??[],checks);
    if(run.compact){
      assert.equal(!!result.conclusion,verifier.canConclude(observed,checks));
      if(result.conclusion){
        assert.equal(result,frames.at(-1));
        assert.equal(last.input.conclusion,result.conclusion);
        assert.deepEqual(last.input.tools,[]);
        c.converged=frame.id;
      }
    }
    c.windows.push({checks:result.evidenceReview,evidence:result.evidence,id:frame.id,hz:frame.hz,adjustment:result.adjustment,count:frame.count,columns:frame.columns,rows:frame.rows});
    assets.push(file);
  }
  assert.equal(c.displayed,frames.at(-1)?.id??null);
  const png="mode-"+c.mode+".png";
  assets.push(png);
  c.img="data:image/png;base64,"+read(png).toString("base64");
  console.log(c.round+1,c.expected,c.reads,c.windows.map(f=>f.id),c.failed);
}
assert.equal(questions.size,1);
fs.mkdirSync(out,{recursive:true});
for(const name of assets)if(fs.existsSync(path.join(dir,name)))fs.copyFileSync(path.join(dir,name),path.join(out,name));
if(!hasObservations)fs.writeFileSync(path.join(out,"current.json"),JSON.stringify({instruments:{rtt:{entries:rx.map(([time,text])=>({dir:"rx",time,text}))}}}));
if(cases.every(c=>c.review))fs.writeFileSync(path.join(out,"review.json"),JSON.stringify(cases.map(c=>c.review),null,2));
const trail=cases.map(c=>({round:c.round+1,windows:c.windows.map(w=>({id:w.id,checks:w.checks??[]}))}));
fs.writeFileSync(path.join(out,"evidence-review.json"),JSON.stringify(trail,null,2));
const meta={...run,models:[...models],question:[...questions][0],windows:numbers.size};
if(process.argv[4])meta.replay=JSON.parse(fs.readFileSync(process.argv[4],"utf8"));
const data=JSON.stringify({meta,cases}).replaceAll("<","\\u003c");
let template=fs.readFileSync(path.join(__dirname,"session.html"),"utf8");
if(compound)template=template.replace("六轮电机盲测","静止与复合工况 · 四轮专项对照");
if(cases.some(c=>c.windows.some(w=>w.evidence))){
  const panel=fs.readFileSync(path.join(__dirname,"evidence.html"),"utf8");
  template=template.replace('<details id="waves">',()=>panel+'<details id="waves">')
    .replace('pic.src=c.img;', 'renderEvidence(c.windows);pic.src=c.img;');
}
fs.writeFileSync(path.join(out,"demo.html"),template.replace("/*RUN_DATA*/",()=>data));
console.log(meta);
