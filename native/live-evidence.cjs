// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {randomBytes}=require("node:crypto");
const verifier=require("./claim-check.cjs");
const {windowSummary}=require("./model.cjs");

// VS Code owns the final prose. Only the verifier's own report is attested.
// Each initial search opens a separate sequence, even on one running board.
function liveEvidence(bind){
  const runs=new Map();
  const remove=key=>runs.delete(key);
  function start(bound){
    const session=bound.session+":"+randomBytes(6).toString("hex");
    const run={session,target:bound.session,frames:new Map(),accepted:[],searches:0,calls:0,revisions:0,time:Date.now()};
    if(runs.size>=8)remove(runs.keys().next().value);
    runs.set(session,run);
    return run;
  }
  function verify(run,args){
    if(!run.frames.size)throw Error("No fresh waveform. Capture before verifying.");
    if(!Array.isArray(args.claims)||!args.claims.length||args.claims.length>12)
      throw Error("verify requires claims: an array of 1 to 12 objects with id, signal, test and optionally other. Keep this session and its captured windows.");
    const result=verifier.check(JSON.stringify(args),run.frames,true,run.accepted);
    run.accepted=result.accepted;
    const gaps=result.checks.filter(c=>c.reason);
    const passed=!!result.accepted.length && !result.rejected.length && !gaps.length;
    // Some providers split one checklist across multiple invocations. Freeze the
    // evidence on success but accept additional checks on those exact windows.
    if(passed)run.sealed=true;
    const exhausted=++run.revisions>=3;
    const closed=passed || exhausted;
    if(exhausted)remove(run.session);
    return {session:run.session,passed,closed,accepted:result.accepted,rejected:result.rejected,gaps,
      report:closed?result.summary:result.retained,details:closed?result.retained:undefined,
      next:closed?"Verification finished. Respond with the exact text of report only. Preserve every window boundary and qualification. Do not add interpretations, causes, advice or any information from earlier calls.":
        "Retain accepted items. Capture missing evidence in a single window per gap, then verify corrected or new claims only."};
  }
  return async function invoke(input,token){
    const {action,session,...args}=input??{};
    if(!["search","read","capture","verify"].includes(action))throw Error("Expected search, read, capture or verify");
    const bound=bind();
    if(!bound?.session)throw Error("No active ProbeX hardware session");
    const now=Date.now();
    for(const [key,r] of runs)if(r.target!==bound.session || now-r.time>600000)remove(key);
    const run=action==="search" && session==null?start(bound):runs.get(session);
    if(!run)throw Error("Search again for the current ProbeX session");
    // Symbol queries don't touch the board. Keep them out of the measurement
    // budget and allow the host to issue them concurrently.
    const execute=async()=>{
      const value=await bound.run(args,token,"probex_"+action);
      if(token.isCancellationRequested || runs.get(run.session)!==run || bind()?.session!==run.target)
        throw Error("Measurement cancelled or session changed");
      return value;
    };
    if(run.busy && action!=="search")throw Error("Wait for the previous measurement");

    if(action==="verify")return verify(run,args);
    if(run.sealed)throw Error("Report complete. Only additional verify checks on these windows are allowed.");
    if(action==="search"){
      if(++run.searches>12)throw Error("Search limit reached. Use names already returned.");
      return {session:run.session,...await execute(),
        next:"For ANY diagnostic or anomaly question, select signals and call capture, then verify. A point read cannot establish normal or abnormal operation."};
    }
    if(!args.names?.length)throw Error("Specify exact ELF names from search");
    if(run.calls>=(run.revisions?12:8))throw Error("Measurement budget exhausted. Use verify with current windows.");
    run.calls++;
    run.busy=true;
    try{
      const value=await execute();
      if(action==="read")return {session:run.session,...value,verified:false,
        next:"Single readings only. For diagnosis, do not answer yet. Call capture and verify, even if the readings appear normal."};
      const frame=verifier.inspect(value);
      if(!frame || run.frames.has(frame.id))throw Error("No new valid waveform");
      run.frames.set(frame.id,frame);
      const claims=[...frame.data.keys()].map(signal=>({id:frame.id,signal,test:"range"}));
      const {checks,retained}=verifier.check(JSON.stringify({claims}),run.frames);
      const gaps=checks.filter(c=>c.reason);
      const ready=verifier.canConclude(run.frames,checks);
      const availableChecks=gaps.filter(c=>bound.sampleable?.(c.requiredTogether)).map(c=>c.key);
      const motor=Array.from(run.frames.values()).some(f=>f.data.has("motor_rpm")||f.data.has("motor_ia_ma"));
      const followUp=motor&&!ready?
        "Full motor status is not established. For general diagnosis independently check missing motion or phase response evidence where possible, otherwise limit conclusions. ":"";
      return {session:run.session,source:"periodic_dump",...windowSummary(value),
        rate:value.rate,adjustment:value.adjustment,attempts:value.attempts,evidence:frame.evidence,
        coverage:Array.from(run.frames.values(),f=>({id:f.id,channels:[...f.data.keys()]})),
        evidenceReview:checks,availableChecks,ready:motor?ready:undefined,checkedObservations:retained,next:gaps.length?
          "Resolve missing evidence. Each availableChecks group was found in the ELF. Capture its requiredTogether signals in a single fresh window. Then verify all claims in one request.":
          followUp+"Before answering call verify with all claims in one array. Cite only successful window IDs from this search."};
    }finally{run.busy=false}
  };
}
module.exports={liveEvidence};
