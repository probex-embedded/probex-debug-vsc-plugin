"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const deepseek=process.argv.includes("--deepseek");
const nativeTools=process.argv.includes("--native-tools");
const series=process.argv.includes("--series");
assert(!series || deepseek,"--series requires --deepseek");
const probe=process.argv[2],blind=deepseek||process.argv.includes("--blind");
if(nativeTools)assert(!blind);
process.env.PROBEX_HIL_CHAT_LIVE=nativeTools?"1":"0";
let liveCommand;
if(deepseek){
  const home=require("node:os").homedir();
  const agent=home+"/.local/share/probex/acp/deepseek-acp.cjs";
  assert(fs.readFileSync(agent).equals(fs.readFileSync(require.resolve("../../native/deepseek-acp.cjs"))));
  const settings=JSON.parse(fs.readFileSync(home+"/.config/Code/User/settings.json","utf8"));
  assert.deepEqual(settings["probex.acpCommand"],[process.execPath,agent,"/usr/bin/claude"]);
  process.env.CLAUDE_CONFIG_DIR=home+"/.claude";
  liveCommand=[...settings["probex.acpCommand"],"--bench"];
}
assert.match(probe??"",/^PXLITE-[A-Za-z0-9]+$/);
Object.assign(process.env,{PROBEX_HIL_PROBE:probe,PROBEX_HIL_DESKTOP:"1",PROBEX_HIL_PACE:"brisk"});
const effort=process.argv.find(x=>x.startsWith("--effort="))?.slice(9)??"low";
assert(["low","medium","high","adaptive"].includes(effort));
const model=process.argv.find(x=>x.startsWith("--model="))?.slice(8);
if(model)assert(blind && /^gpt-[a-z0-9.-]+$/.test(model));
const elf=path.resolve("outputs/motor-sim/motor.elf");
const image=require("../../native/targets.cjs").hardwareImage(elf,"hpm6e00evk");
assert(image.plan.ranges.length && image.plan.ranges.every(r=>r.type==="ram"));
const labels=["正常","负载阶跃","B 相缺相","转速振荡","堵转","A 相传感器偏置"];
const compound=process.argv.includes("--compound");
assert(!compound || blind);
const isolation=process.argv.includes("--isolation");
assert(!isolation || (blind && !compound));
if(deepseek)assert(!compound && !isolation && !model);
const order=deepseek&&!series?[2]:compound?[4,6,7,8]:isolation?[4,2,1,3,5,0]:labels.map((_,i)=>i);
labels.push("堵转与 B 相开路","堵转与 B 相采样卡零","速度及角度遥测冻结");
assert(!process.argv.some(a=>a.startsWith("--resume")),"This test requires one uninterrupted session");
if(blind && !compound && !isolation)for(let i=order.length-1;i>0;i--){
  const j=require("node:crypto").randomInt(i+1);
  [order[i],order[j]]=[order[j],order[i]];
}
if(series)order.push(4,6,7,8);
require("../hil-fixture.cjs").runCase({name:deepseek?"deepseek":blind?"unguided":"motor",observe:true,timeout:5400000,project:"MotorSim",open:"main.c",prepare(project){
  fs.mkdirSync(project+"/.vscode",{recursive:true});
  fs.copyFileSync(elf,project+"/motor.elf");
  fs.copyFileSync(__dirname+"/main.c",project+"/main.c");
  fs.writeFileSync(project+"/.vscode/launch.json",JSON.stringify({version:"0.2.0",configurations:[
    {type:"probex",name:"MotorSim · RAM",request:"launch",probe,board:"hpm6e00evk"}]}));
},settings:{"window.title":"ProbeX Debug · HPM6E80 RAM 电机仿真 · "+(nativeTools?"VS Code #probeXLive 接口测试":blind?"ACP 模型盲测":"ACP 规则测试"),"git.enabled":false,
  "debug.openDebug":"neverOpen","debug.toolBarLocation":"commandCenter",
  "probex.acpCommand":nativeTools?[]:liveCommand??(blind?[process.execPath,__dirname+"/blind.cjs",require("node:os").homedir(),model??"",effort]:[process.execPath,__dirname+"/diagnostic.cjs"])}},async({project,page,frame,click,delay,key,openSetup,shot,data})=>{
  const current=()=>JSON.parse(fs.readFileSync(data+"/current.json","utf8"));
  let sessionId,latest=0,previous;
  const save=()=>{
    if(!fs.existsSync(data+"/current.json"))return;
    const state=current(),frame=state.instruments?.capture;
    const rx=state.instruments?.rtt?.entries?.filter(e=>e.dir==="rx").map(e=>[e.time,e.text])??[];
    const snapshot={session:state.session_id,status:state.status,elf:image.fingerprint,rx,window:frame?.id};
    const key=JSON.stringify(snapshot);
    if(key!==previous){
      fs.appendFileSync(data+"/observation.jsonl",JSON.stringify({time:Date.now(),...snapshot})+"\n");
      previous=key;
    }
    if(!frame?.valid || frame.id<=latest)return;
    fs.writeFileSync(data+"/capture-"+frame.id+".json",JSON.stringify({sessionId:state.session_id,frame}));
    latest=frame.id;
  };
  const monitor=setInterval(save,120);
  monitor.unref();
  try{
    const setup=await openSetup({manual:true,request:"launch"});
    if(!(await setup.locator(".target-heading").innerText()).includes("HPM6E80")){
      await click(setup,"#catalog");
      const picker=page.locator(".quick-input-widget:visible");
      await picker.locator("input:visible").first().fill("hpm6e00evk");
      await picker.locator(".monaco-list-row").filter({hasText:/hpm6e00evk/i}).first().click();
      await delay(500);
    }
    const sel='[data-probe="'+probe+'"]';
    if(await setup.locator(sel).getAttribute("aria-pressed")!=="true")await click(setup,sel);
    await setup.locator("#image").selectOption("file://"+project+"/motor.elf");
    await setup.locator("#stopAt").selectOption("main");
    await shot("setup");
    await click(setup,"#start");
    const tools=await frame("#panel");
    await delay(2200);
    await shot("launch");
    await key("F5",1300);
    const tab=async id=>click(tools,'.panel-tabs [data-value="'+id+'"]');
    await tab("rtt");
    await key("Control+b");
    const registers=page.locator(".pane-header").filter({hasText:"寄存器"}).first();
    if(await registers.isVisible())await registers.click();
    const bounds=await page.locator(".part.panel").first().boundingBox();
    if(bounds){
      await page.mouse.move(bounds.x+150,bounds.y);
      await page.mouse.down();
      await page.mouse.move(bounds.x+150,bounds.y-150,{steps:15});
      await page.mouse.up();
    }
    if(series){
      const sidebar=await page.locator(".part.auxiliarybar").first().boundingBox();
      if(sidebar && sidebar.x>900 && sidebar.width<460){
        await page.mouse.move(sidebar.x,sidebar.y+300);
        await page.mouse.down();
        await page.mouse.move(sidebar.x-185,sidebar.y+300,{steps:16});
        await page.mouse.up();
      }
    }
    await shot("running");
    sessionId=current().session_id;
    assert(sessionId);
    if(nativeTools){
      await tab("scope");
      for(let n=0;n<100&&!fs.existsSync(data+"/native.json");n++)await delay(100);
      const report=JSON.parse(fs.readFileSync(data+"/native.json","utf8"));
      assert(!report.error,report.error);
      const {search,read,capture,stale}=report;
      assert(search.session.startsWith(sessionId+":"));
      assert.match(stale.error,/Search again/);
      assert.equal(read.rows.length,4);
      assert.equal(capture.session,search.session);
      assert.equal(capture.source,"periodic_dump");
      assert.equal(capture.valid,true);
      assert.equal(capture.count,256);
      assert.equal(current().session_id,sessionId);
      assert.equal(current().instruments.capture.id,capture.id);
      console.log("VS Code native tool",sessionId,search.total,capture.id,capture.rate,capture.count);
      const ai=await frame("#ai #prompt");
      await click(ai,'[data-action="models"]');
      await ai.locator('[data-action="open-chat"]').filter({hasText:"#probeXLive"}).waitFor();
      await shot("native-live");
      await key("Escape");
      await key("F6",800);
      return n=>assert.equal(n,1);
    }
    fs.writeFileSync(data+"/run.json",JSON.stringify({sessionId,order,effort:deepseek?"adaptive":effort,compact:true,isolation,...(deepseek?{probe,model:"deepseek-v4.1-flash"}:{}),...(compound?{suite:"compound"}:{}),elf:image.fingerprint,build:require("../../outputs/dev/latest.json").build}));
    const ai=await frame("#ai #prompt");
    await click(ai,'[data-action="models"]');
    await delay(800);
    if(deepseek){
      await shot("providers");
      await click(ai,'[data-action="query-stdio"]');
      const choice='[data-model^="acp:stdio:"][data-model$=":pick:deepseek-v4.1-flash"]';
      await ai.locator(choice).waitFor();
      await shot("models");
      await click(ai,choice);
      await shot("selected");
    }else await click(ai,'[data-model^="acp:stdio:"]');
    for(const [round,i] of order.entries()){
      const prefix=series?String(round+1).padStart(2,"0")+"-":"";
      if(round)await tab("rtt");
      await tools.locator("#rttInput").fill(String(i));
      const injected=Date.now();
      await tools.locator("#rttInput").press("Enter");
      await tools.locator("#rttLog").filter({hasText:"mode="+i}).waitFor();
      if(series){
        const acknowledged=()=>current().instruments?.rtt?.entries?.some(e=>e.dir==="rx" && e.time>=injected && e.text.trim()==="mode="+i);
        for(let n=0;n<100&&!acknowledged();n++)await delay(100);
        assert(acknowledged(),"Missing new RTT acknowledgement");
      }
      if(deepseek)await shot(prefix+"injection");
      await delay(1000);
      await tab("scope");
      assert.equal(current().session_id,sessionId);
      assert.equal(current().status,"running");
      const start=Date.now();
      const before=latest;
      let attempts=0;
      for(;;){
        attempts++;
        const turns=await ai.locator(".turn").count();
        await ai.locator("#prompt").fill(blind?"这台电机现在有什么异常？":"工况 "+i+"，查找电机变量，实测三相电流和转速，复测并诊断。");
        if(deepseek)await shot(prefix+"question");
        const submitted=Date.now();
        if(series)fs.appendFileSync(data+"/questions.jsonl",JSON.stringify({round,attempts,injected,submitted,sessionId,before})+"\n");
        await ai.locator("#prompt").press("Enter");
        const answer=ai.locator(".turn .answer").last();
        await ai.locator(".turn").nth(turns).waitFor();
        if(deepseek){
          const measurement=ai.locator(".turn").last().locator(".measurement").first();
          await measurement.or(ai.locator('[data-action="send"][title*="Enter"]')).first().waitFor({timeout:180000});
          if(await measurement.count())await shot(prefix+"measuring");
        }
        await ai.locator('[data-action="send"][title*="Enter"]').waitFor({timeout:900000});
        const answered=Date.now();
        const turn=ai.locator(".turn").last();
        if(!await answer.innerText()){
          if(!blind)throw Error(await turn.innerText());
          fs.appendFileSync(data+"/failures.txt",await turn.innerText()+"\n");
          if(attempts<3){
            console.log("Provider unavailable, same-session retry");
            continue;
          }
          if(!series)throw Error("Provider failed three times");
        }
        const reply=await answer.innerText();
        console.log(reply);
        fs.appendFileSync(data+"/results.txt",reply+"\n");
        // A previous Chat link can leave the scope displaying a frozen window.
        // Compare the actual picker to this turn's last successful acquisition.
        const capture=turn.locator(".measurement:not(.failed)").filter({hasText:"采集波形"}).last();
        const frozen=tools.locator('[data-ls="freeze"][aria-pressed="true"]');
        if(await frozen.isVisible())await frozen.click();
        let displayed=null,archive=false;
        if(await capture.count()){
          const windowId=await capture.locator("[data-window-id]").getAttribute("data-window-id");
          displayed=Number(await tools.locator("#ls-history").inputValue());
          if(!series && displayed!==Number(windowId)){
            // A later failed acquisition can clear the live channel selection.
            // Recall the actual successful frame through its Chat link.
            await capture.locator("[data-window-id]").click();
            await delay(700);
            const dialog=tools.locator("#dialog[open]");
            archive=await dialog.isVisible();
            if(archive){
              const title=await dialog.innerText();
              assert.equal(title.match(/窗口 #(\d+)/)?.[1],windowId,"Archive mismatch");
              displayed=Number(windowId);
            }else displayed=Number(await tools.locator("#panel-content #ls-history").inputValue());
          }
          assert.equal(displayed,Number(windowId),"Scope window mismatch");
          assert(displayed>before);
        }else if(!series)await tab("rtt");
        save();
        assert.equal(current().session_id,sessionId);
        if(series)assert.equal(current().status,"running");
        await shot(prefix+"mode-"+i);
        if(archive)await key("Escape");
        const measures=await turn.locator(".measurement").allTextContents();
        const result={sessionId,round,mode:i,expected:labels[i],start,end:Date.now(),attempts,displayed,archive,reply,measures,
          ...(series?{injected,submitted,answered,before,group:round<6?"blind":"compound"}:{})};
        fs.appendFileSync(data+"/cases.jsonl",JSON.stringify(result)+"\n");
        console.log("Completed",round+1,"of",order.length,"window",displayed);
        if(!blind)assert(reply.includes("规则诊断 · "+labels[i]));
        if(series){
          await delay(round===order.length-1?20000:3000);
        }else if(deepseek){
          assert(displayed && !archive,"Expected live scope window");
          await delay(30000);
        }else if(!round && displayed){
          const first=turn.locator(".measurement:has([data-window-id])").first();
          await first.locator("summary").click();
          assert.match(await first.locator("pre").innerText(),/count|rate|names/);
          await shot("details");
          await first.locator("summary").click();
          await first.locator("[data-window-id]").click();
          await delay(500);
          const expected=await first.locator("[data-window-id]").getAttribute("data-window-id");
          const modal=tools.locator("#dialog[open]");
          if(await modal.count())assert((await modal.innerText()).includes("#"+expected));
          else assert.equal(await tools.locator("#ls-history").inputValue(),expected);
          await shot("recall");
          if(await modal.count())await key("Escape");
          else if(await frozen.isVisible())await frozen.click();
        }
        break;
      }
    }
    await tab("rtt");
    await tools.locator("#rttInput").fill("0");
    await tools.locator("#rttInput").press("Enter");
    await delay(600);
    await key("F6",800);
  }finally{clearInterval(monitor)}
});
