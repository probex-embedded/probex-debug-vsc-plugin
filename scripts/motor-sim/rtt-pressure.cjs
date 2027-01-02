// Exercise the extension adapter directly, without measuring renderer latency.
// Use only the original RAM-only motor demo. One probe session, one RTT writer.
"use strict";
const fs=require("node:fs"),assert=require("node:assert/strict"),path=require("node:path");
const {HardwareAdapter}=require("../../native/hardware-adapter.cjs");
const {prepareHardwareTarget}=require("../../native/targets.cjs");
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const probe=process.env.PROBEX_HIL_PROBE;
assert.match(probe??"",/^PXETH-[A-Za-z0-9]+$/);
const spread=process.argv[2]==="three-spans";
assert(!process.argv[2] || spread);
const rate=spread?2000:5000;
const channels=["motor_ia_ma","motor_ib_ma","motor_ic_ma","motor_ia_cmd_ma","motor_ib_cmd_ma",
  "motor_ic_cmd_ma","motor_tach_edges",spread?"motor_iq_ma":"motor_transition_ms"];
const elfPath=path.resolve(__dirname,"../../outputs/motor-sim/motor-5151.elf");
const duration=Number(process.env.PROBEX_BURST_SECONDS??60);
assert(Number.isInteger(duration) && duration>0 && duration<=3600);

async function run(){
  const t=await prepareHardwareTarget({request:"launch",probe,board:"hpm5100evk",clockMHz:20,stopAt:"main",elfPath},null,1);
  assert(t.plan.ranges.every(r=>r.type==="ram") && t.image.fingerprint==="b2e02d38432a");
  const api={EventEmitter:class{fire(m){
    if(m.event==="output" && m.body?.category==="stderr")console.error(m.body.output);
  }},window:{showErrorMessage:console.error}};
  const adapter=new HardwareAdapter(api,t,()=>{});
  try{
    for(const cmd of ["initialize","launch","configurationDone","continue"])
      await adapter.request(cmd,{},()=>{});
    await wait(400);
    assert(t.rvSampling.wideSlots && adapter.session.phase==="running");
    const send=(type,extra)=>adapter.instrument({type,generation:t.generation,...extra});
    await adapter.setSignals(channels);
    const d=adapter.live.data;
    assert.equal(d.sampling.regions,spread?3:1);
    assert.equal(d.rtt.down,64);
    await send("sample",{rate,count:256,continuous:true});
    const check=()=>{
      const p=d.protocol;
      assert(d.stream && !d.error && p.scopeSlots && !p.lateFrames && p.boundaries?.gaps===0,
        JSON.stringify([p.boundaries,d.error,p.captures]));
      assert.equal(p.boundaries.count,p.captures-1);
    };
    await wait(350);
    check();
    const tx=d.rtt.tx,rx=d.rtt.rx,sent=[];
    const start=performance.now();
    do {
      const id=sent.length+1,mode=id%2?2:0;
      const before=performance.now();
      await send("sendRtt",{channel:0,id,text:"PROBEX-MOTOR-".padEnd(57,"X")+"MODE="+mode});
      check();
      assert.equal(d.rtt.tx,tx+id*63);
      const commit=performance.now();
      while(d.rtt.rx<rx+id*7){
        assert(performance.now()-before<1500,"Missing RTT echo for write "+id);
        await wait(2);
        check();
      }
      assert.equal(d.rtt.rx,rx+id*7);
      const echo=d.rtt.entries.filter(e=>e.dir==="rx").slice(-7).map(e=>e.text).join("").slice(-7);
      assert.equal(echo,"mode="+mode+"\n");
      sent.push({id,mode,echo,commitMs:commit-before,echoMs:performance.now()-before,window:d.protocol.captures});
    }while(sent.length%2 || performance.now()-start<duration*1000);
    const elapsedMs=performance.now()-start;
    await wait(300);
    check();
    assert.deepEqual(d.capture.channels,channels);
    assert(d.capture.rows.some(row=>row[2]!==0));
    const stats={probe,session:adapter.id,elf:t.image.fingerprint,elapsedMs,channels,rate,clock:t.clock,
      commands:sent.length,tx:d.rtt.tx-tx,rx:d.rtt.rx-rx,windows:d.protocol.captures,
      late:d.protocol.lateFrames,bounds:d.protocol.boundaries};
    const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"probex-rtt-pressure-"));
    fs.writeFileSync(path.join(dir,"pressure.json"),JSON.stringify({stats,sent}));
    console.log(dir,stats);
  }finally{await adapter.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
