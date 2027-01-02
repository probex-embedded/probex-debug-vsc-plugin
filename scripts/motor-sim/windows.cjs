// Live HPM6E80 or HPM5151 RAM demo. Use an explicit Lite or Ethernet probe serial, never a saved launch.
"use strict";
const fs=require("node:fs"),assert=require("node:assert/strict");
const probe=process.env.PROBEX_HIL_PROBE;
assert.match(probe??"",/^PX(?:LITE|ETH)-[A-Za-z0-9]+$/);
const eth=probe.startsWith("PXETH-");
const board=eth?"hpm5100evk":"hpm6e00evk",chip=eth?"HPM5151":"HPM6E80";
const elf=__dirname+"/../../outputs/motor-sim/"+(eth?"motor-5151":"motor")+".elf";
const image=require("../../native/targets.cjs").hardwareImage(elf,board);
assert.deepEqual([...new Set(image.plan.ranges.map(r=>r.type))],["ram"]);
const wide=process.env.PROBEX_WIDE==="1";
const seconds=Number(process.env.PROBEX_SOAK_SECONDS??0);
const interval=Number(process.env.PROBEX_COMMAND_INTERVAL_MS??1000);
assert(Number.isInteger(interval) && interval>=0 && interval<=1000);
assert(Number.isSafeInteger(seconds) && seconds>=0 && seconds<=86400 && (!seconds || wide));
if(wide)assert(eth && image.fingerprint==="b2e02d38432a","Use the unchanged HPM5151 motor RAM image");
const channels=wide?"motor_ia_ma,motor_ib_ma,motor_ic_ma,motor_ia_cmd_ma,motor_ib_cmd_ma,motor_ic_cmd_ma,motor_tach_edges,motor_transition_ms".split(","):
  eth?["motor_ib_ma"]:["motor_tick","motor_ia_ma","motor_ib_ma"];
// Only the last byte is a mode. The unmodified target ignores all preceding letters.
const command=mode=>wide?"PROBEX-MOTOR-".padEnd(57,"X")+"MODE="+mode:String(mode);
const ending=wide?"none":"crlf";
const desktop=process.env.PROBEX_HIL_DESKTOP==="1";
require("../hil-fixture.cjs").runCase({name:"windows",observe:true,timeout:155000+seconds*1000,project:"MotorBench",open:"main.c",prepare(project){
  fs.mkdirSync(project+"/.vscode",{recursive:true});
  fs.copyFileSync(elf,project+"/motor.elf");
  fs.copyFileSync(__dirname+"/main.c",project+"/main.c");
  fs.writeFileSync(project+"/.vscode/launch.json",JSON.stringify({version:"0.2.0",configurations:[
    {type:"probex",name:"MotorBench RAM",request:"launch",probe,board}]}));
},settings:{"window.title":"ProbeX Debug · 0.1.5 · "+chip+" · MotorBench RAM","git.enabled":false,
  "debug.toolBarLocation":"commandCenter","window.zoomLevel":desktop?-1:0}},async({app,project,page,frame,click,delay,key,openSetup,shot,data,chooseChannels})=>{
  const current=()=>JSON.parse(fs.readFileSync(data+"/current.json","utf8"));
  async function place(win,bounds){
    const browser=await app.browserWindow(win);
    await browser.evaluate((w,b)=>{if(w.isMaximized())w.unmaximize();w.setBounds(b);w.show();w.focus()},bounds);
    await win.bringToFront();
  }
  const area=await app.evaluate(({screen})=>screen.getPrimaryDisplay().workArea);
  const {x,y,width,height}=area;
  const left=Math.floor(width*.51),top=Math.floor(height*(wide ? .63 : .54));
  const full={x:x+10,y:y+10,width:Math.min(width-20,1840),height:Math.min(height-20,1450)};
  const main={...full,width:left-20,height:height-20};
  const right={x:x+left+8,y:y+10,width:width-left-18,height:top-16};
  const bottom={...right,y:y+top+6,height:height-top-16};
  console.log("work area",area);
  await place(page,full);
  const setup=await openSetup({manual:true,request:"launch"});
  if(!(await setup.locator(".target-heading").innerText()).includes(chip)){
    await click(setup,"#catalog");
    const picker=page.locator(".quick-input-widget:visible");
    await picker.locator("input:visible").first().fill(board);
    await picker.locator(".monaco-list-row").filter({hasText:new RegExp(board,"i")}).first().click();
    await delay(500);
  }
  const sel='[data-probe="'+probe+'"]';
  if(await setup.locator(sel).getAttribute("aria-pressed")!=="true")await click(setup,sel);
  await setup.locator("#image").selectOption("file://"+project+"/motor.elf");
  await setup.locator("#stopAt").selectOption("main");
  if(eth)await setup.locator("#clock").selectOption(process.env.PROBEX_JTAG_MHZ??"20");
  await shot("setup");
  await click(setup,"#start");
  const tools=await frame("#panel");
  await delay(2200);
  await shot("launch");
  await key("F5",1300);
  const tab=async id=>click(tools,'.panel-tabs [data-value="'+id+'"]');
  await tab("rtt");
  await tools.locator("#rttInput").fill("0");
  await tools.locator("#rttInput").press("Enter");
  await tools.locator("#rttLog").filter({hasText:"mode=0"}).waitFor();
  await tab("scope");
  await chooseChannels(tools,channels);
  await tools.locator("#ls-rate").selectOption("5000");
  await tools.locator("#ls-count").selectOption("256");
  await tools.evaluate(()=>{
    window.trace=[];
    window.addEventListener("message",({data})=>{
      const d=data.instruments,f=d?.capture;
      if(!f || window.trace.at(-1)?.id===f.id)return;
      const {id,cycles,rate,probe_hz,late,time,deadline_origin_cycles}=f;
      const dt=cycles.slice(1).map((c,i)=>(c-cycles[i])*1e6/probe_hz);
      const ib=f.channels.indexOf("motor_ib_ma")+1;
      const bNonzero=ib?f.rows.filter(row=>row[ib]!==0).length:null;
      const acActive=f.rows.some(row=>row[1]!==0 && row[3]!==0);
      window.trace.push({id,time,bNonzero,acActive,channels:f.channels.length,minUs:Math.min(...dt),maxUs:Math.max(...dt),phaseUs:f.max_phase_error_us,
        slots:d.protocol.scopeSlots,first:cycles[0],last:cycles.at(-1),n:cycles.length,rate,probe_hz,late,
        generation:d.generation,stream:d.stream,deadline_origin_cycles,stop:f.after_stop});
    });
  });
  const marks=[];
  async function mark(stage){
    const {session_id,status,probe_id,instruments:d}=current();
    assert.equal(status,"running");
    assert.equal(probe_id,probe);
    assert(d.stream);
    assert.equal(session_id,marks[0]?.session_id??session_id);
    marks.push({stage,time:Date.now(),session_id,probe_id,window:d.capture.id,samples:d.protocol.samples,late:d.protocol.lateFrames});
    console.log(stage,d.capture.id,d.protocol.samples,d.protocol.lateFrames);
    fs.writeFileSync(data+"/marks.json",JSON.stringify(marks,null,2));
    fs.writeFileSync(data+"/trace.json",JSON.stringify(await tools.evaluate(()=>window.trace)));
  }
  await click(tools,'[data-ls="stream"]');
  await delay(2400);
  const initial=current().instruments;
  console.log("scope",initial.protocol.clockMHz,initial.protocol.scopeSlots,initial.error,initial.samplingError);
  assert(initial.stream && initial.capture);
  assert.deepEqual(initial.capture.channels,channels);
  if(wide)assert(initial.protocol.scopeSlots && initial.rtt.down===64);
  console.log("stream",current().instruments?.capture?.id,await tools.locator("#ls-meta").innerText());
  await shot("baseline");
  await mark("baseline");
  await click(tools,'[data-ls="lock"]');
  const ref=await tools.locator("#ls-history option").filter({hasText:"参考"}).first().getAttribute("value");
  await click(tools,'[data-ls="relative"]');
  async function detach(tab){
    await mark(tab+"-detach");
    const existing=app.windows();
    await click(tools,'[data-action="floatTool"]');
    for(let i=0;i<70;i++){
      await delay(120);
      const win=app.windows().find(w=>!existing.includes(w)&&!w.isClosed());
      if(!win)continue;
      for(const f of win.frames()){
        if(!f.url().startsWith("vscode-webview:")||!await f.locator('[data-action="dockTool"]').count().catch(()=>0))continue;
        await place(win,tab==="scope"?right:bottom);
        await delay(900);
        await mark(tab+"-out");
        await win.screenshot({path:data+"/"+tab+".png"});
        return {win,f};
      }
    }
    console.log("windows",app.windows().length,await tools.locator(".panel-head").innerText());
    throw Error("No independent "+tab+" window");
  }
  const aux=page.locator(".part.auxiliarybar").first();
  if(width<2500 && await aux.isVisible())await key("Control+Alt+b",500);
  await place(page,main);
  await delay(500);
  const scope=await detach("scope");
  assert.equal(await scope.f.locator('[data-ls="relative"]').getAttribute("aria-pressed"),"true");
  assert.equal(await scope.f.locator("#ls-history option").filter({hasText:"参考"}).first().getAttribute("value"),ref);
  await place(page,main);
  await tab("rtt");
  await tools.locator("#rttFilter").fill("mode");
  await tools.locator("#rttEnding").selectOption(ending);
  await tools.locator("#rttInput").fill(command(2));
  const rtt=await detach("rtt");
  assert.equal(await rtt.f.locator("#rttInput").inputValue(),command(2));
  assert.equal(await rtt.f.locator("#rttEnding").inputValue(),ending);
  assert.equal(await rtt.f.locator("#rttFilter").inputValue(),"mode");
  await place(page,main);
  await tab("protocol");
  const bounds=[];
  for(const win of [page,scope.win,rtt.win]){
    const browser=await app.browserWindow(win);
    bounds.push(await browser.evaluate(w=>({...w.getBounds(),visible:w.isVisible()&&!w.isMinimized()})));
  }
  fs.writeFileSync(data+"/layout.json",JSON.stringify({area,bounds},null,2));
  console.log("layout",bounds);
  await shot("both-out");
  if(desktop)await delay(2200);
  await rtt.win.bringToFront();
  await mark("before-tx");
  await rtt.f.locator("#rttInput").press("Enter");
  await rtt.f.locator("#rttLog").filter({hasText:"mode=2"}).waitFor({timeout:5500});
  await delay(650);
  await mark("mode-2");
  const b=channels.indexOf("motor_ib_ma")+1;
  if(eth)assert(current().instruments.capture.rows.every(row=>row[b]===0));
  if(wide)assert.equal(current().instruments.rtt.tx-initial.rtt.tx,63);
  await page.screenshot({path:data+"/diagnostics.png"});
  await rtt.win.screenshot({path:data+"/mode2.png"});
  await scope.win.screenshot({path:data+"/phase-loss.png"});
  await delay(desktop?4100:1100);
  let sent=0;
  if(seconds){
    await mark("load-start");
    const start=performance.now();
    const input=rtt.f.locator("#rttInput");
    while(performance.now()-start<seconds*1000){
      const before=current();
      assert.equal(before.session_id,marks[0].session_id);
      const prev=before.instruments.rtt,mode=sent%2?2:0;
      const message=command(mode);
      const t=performance.now();
      await input.fill(message);
      await input.press("Enter");
      let d;
      do {
        await delay(50);
        d=current().instruments;
        assert(d.stream && !d.error,d.error||"sampling stopped");
        if(performance.now()-t>3500)throw Error("Missing echo for write "+sent);
      }while(d.rtt.rx<prev.rx+7);
      assert.equal(d.rtt.rx,prev.rx+7);
      assert.equal(d.rtt.tx,prev.tx+63);
      assert.equal(d.rtt.entries.filter(e=>e.dir==="tx").at(-1).text,message);
      const echo=d.rtt.entries.filter(e=>e.dir==="rx").slice(-7).map(e=>e.text).join("").slice(-7);
      assert.equal(echo,"mode="+mode+"\n");
      const received=performance.now(),ms=received-t;
      // An RTT receipt may be delivered while an older sample window is
      // still filling. Inspect completed windows after it, on the probe timeline.
      const after=d.capture.id;
      let settled;
      do {
        await delay(60);
        settled=await tools.evaluate(({after,mode})=>{
          const recent=window.trace.slice(-2);
          return recent.length===2 && recent[0].id>after && recent[1].id===recent[0].id+1 &&
            recent.every(w=>w.acActive && (w.bNonzero===0)===(mode===2)) && recent[1].id;
        },{after,mode});
        if(!settled && performance.now()-received>3000)throw Error("Waveform did not settle for command "+(sent+1));
      }while(!settled);
      const {capture:f,protocol:p}=current().instruments;
      assert(!p.lateFrames && !p.boundaries.gaps && p.scopeSlots && p.boundaries.count===f.id-1);
      fs.appendFileSync(data+"/commands.jsonl",JSON.stringify({seq:++sent,ms,after,window:settled,mode,echo,tx:d.rtt.tx,rx:d.rtt.rx,
        maxUs:p.boundaries.maxUs,elapsed:performance.now()-start})+"\n");
      if(sent%60===0){
        console.log("load",sent,f.id,p.boundaries);
        fs.writeFileSync(data+"/trace.json",JSON.stringify(await tools.evaluate(()=>window.trace)));
      }
      await delay(Math.max(0,interval-(performance.now()-t)));
    }
    await mark("load-end");
  }
  await click(scope.f,'[data-ls="freeze"]');
  const frozen=await scope.f.locator("#ls-history").inputValue();
  const plot=scope.f.locator(".ls-plot");
  await plot.click({position:{x:345,y:76}});
  const cursor=await plot.getAttribute("aria-valuenow");
  assert(cursor);
  await mark("freeze");
  await rtt.f.locator("#rttInput").fill("3");
  await mark("rtt-close");
  if(desktop)await delay(1700);
  await rtt.win.close();
  await tools.locator("#rttInput").waitFor();
  assert.equal(await tools.locator("#rttInput").inputValue(),"3");
  await mark("rtt-in");
  assert.equal(await tools.locator("#rttFilter").inputValue(),"mode");
  await shot("rtt-in");
  await mark("scope-dock");
  await click(scope.f,'[data-action="dockTool"]');
  await tools.locator("#ls-meta").waitFor();
  await place(page,full);
  await delay(1200);
  assert.equal(await tools.locator("#ls-history").inputValue(),frozen);
  assert.equal(await tools.locator("#ls-history option").filter({hasText:"参考"}).first().getAttribute("value"),ref);
  assert.equal(await tools.locator(".ls-plot").getAttribute("aria-valuenow"),cursor);
  await mark("scope-in");
  await shot("frozen");
  await click(tools,'[data-ls="freeze"]');
  await delay(1700);
  assert(+await tools.locator("#ls-history").inputValue()>+frozen);
  await mark("live");
  console.log({ref,frozen,cursor});
  await shot("docked");
  await tab("rtt");
  await mark("before-restore");
  const rx=current().instruments.rtt.rx;
  await tools.locator("#rttInput").fill(command(0));
  await tools.locator("#rttInput").press("Enter");
  for(let n=0;n<80 && current().instruments.rtt.rx<rx+7;n++)await delay(50);
  assert.equal(current().instruments.rtt.rx,rx+7);
  assert(current().instruments.rtt.entries.filter(e=>e.dir==="rx").map(e=>e.text).join("").endsWith("mode=0\n"));
  await tab("scope");
  await delay(1300);
  await mark("restored");
  assert(current().instruments.capture.rows.some(row=>row[eth?b:1]!==0));
  await shot("restored");
  const trace=JSON.parse(fs.readFileSync(data+"/trace.json"));
  const gaps=trace.slice(1).map((r,i)=>(r.first-trace[i].last)*1e6/r.probe_hz);
  const stats=(start,end)=>{
    const values=gaps.slice(start-1,end-1).sort((a,b)=>a-b);
    return {boundaries:values.length,min:values[0],median:values[values.length>>1],max:values.at(-1)};
  };
  const id=stage=>marks.find(m=>m.stage===stage).window;
  const intervals={baseline:stats(1,id("baseline")),switches:[],tx:stats(id("before-tx"),id("mode-2"))};
  for(const [start,end] of [["scope-detach","scope-out"],["rtt-detach","rtt-out"],["rtt-close","rtt-in"],["scope-dock","scope-in"]]){
    intervals.switches.push({start,end,...stats(id(start),id(end))});
  }
  intervals.restore=stats(id("before-restore"),id("restored"));
  intervals.all=stats(1,trace.length);
  const timing={minUs:Math.min(...trace.map(r=>r.minUs),intervals.all.min),
    maxUs:Math.max(...trace.map(r=>r.maxUs),intervals.all.max),maxPhaseUs:Math.max(...trace.map(r=>r.phaseUs))};
  const summary={probe,channels,seconds,interval,sent,clockMHz:initial.protocol.clockMHz,slots:initial.protocol.scopeSlots,timing,ref,frozen,cursor,windows:trace.length,samples:trace.reduce((n,r)=>n+r.n,0),intervals};
  fs.writeFileSync(data+"/result.json",JSON.stringify(summary,null,2));
  assert(trace.every((r,i)=>r.id===i+1 && r.generation===trace[0].generation && r.stream && !r.late && r.stop===trace[0].stop));
  console.log(summary);
  if(wide || initial.protocol.scopeSlots || process.env.PROBEX_REQUIRE_SLOTS==="1"){
    assert(trace.every(r=>r.slots && r.rate===5000 && r.n===250 && r.channels===channels.length));
    assert(timing.minUs>=180 && timing.maxUs<=220 && timing.maxPhaseUs<=10);
    assert.equal(current().instruments.protocol.boundaries.gaps,0);
  }
  assert(intervals.switches.every(r=>r.boundaries>0));
  assert.equal(current().instruments.protocol.rttWrites,sent+3);
  if(wide)assert.equal(current().instruments.rtt.tx-initial.rtt.tx,(sent+2)*63);
});
