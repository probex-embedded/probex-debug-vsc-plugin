// Compare complete Chat turns, not just the successful provider request.
// Keep failed attempts in the denominator. Never join captures across sessions.
"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
function summarize(dir){
  const read=f=>fs.readFileSync(path.join(dir,f),"utf8");
  const logs=f=>read(f+".jsonl").trim().split("\n").map(JSON.parse);
  const meta=JSON.parse(read("run.json")),turns=logs("cases"),calls=logs("provider");
  assert.deepEqual(turns.map(t=>t.mode),meta.order);
  return turns.map(t=>{
    assert.equal(t.sessionId,meta.sessionId);
    const requests=calls.filter(p=>p.time>=t.start&&p.time<=t.end);
    if(meta.effort)assert(requests.every(p=>meta.effort==="adaptive"?["low","high"].includes(p.effort):p.effort===meta.effort));
    const windows=t.measures.map(m=>JSON.parse(m.split("返回结果\n")[1].replace(/窗口 #\d+$/,"")));
    const reads=windows.filter(w=>w.rows&&!w.columns);
    return {session:meta.sessionId,build:meta.build,suite:meta.suite??"random",round:t.round+1,mode:t.mode,
      requested_effort:meta.effort??"low",turn_ms:t.end-t.start,submissions:t.attempts,
      provider_ms:requests.every(p=>Number.isFinite(p.elapsedMs))?requests.reduce((s,p)=>s+p.elapsedMs,0):"",
      provider_requests:requests.length,high_requests:requests.filter(p=>p.effort==="high").length,provider_errors:requests.filter(p=>p.error).length,
      tools:windows.length,tool_errors:windows.filter(w=>w.error).length,
      reads:reads.length,max_read:Math.max(0,...reads.map(r=>r.rows.length)),
      rate_adjustments:windows.filter(w=>w.adjustment).length,deadline_retries:windows.reduce((n,w)=>n+(w.attempts?.filter(a=>!a.ok).length??0),0),
      early_window:windows.find(w=>w.conclusion)?.id??"",
      searches:windows.filter(w=>w.variables&&w.total!=null).length,
      drafts:requests.filter(p=>p.answer&&!p.call).length,
      timeouts:requests.filter(p=>p.error==="Timeout").length,
      windows:windows.filter(w=>w.source==="periodic_dump").length};
  });
}
const rows=process.argv.slice(2).flatMap(summarize);
const fields=Object.keys(rows[0]);
console.log(fields.join(","));
for(const row of rows)console.log(fields.map(k=>row[k]).join(","));
