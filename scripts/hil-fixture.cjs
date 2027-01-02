"use strict";
// Each HIL case owns one temporary VS Code profile and workspace. The
// extension host acknowledges termination before we release the window.
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {execFileSync}=require("node:child_process");
const pkg=require("../package.json");
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const root=path.resolve(__dirname,"..");
const settings={
 'probex.language':'zh-CN',
 'workbench.startupEditor':'none','workbench.tips.enabled':false,
 'workbench.welcomePage.walkthroughs.openOnInstall':false,
 'workbench.activityBar.location':'default','update.mode':'none',
 'telemetry.telemetryLevel':'off','extensions.autoCheckUpdates':false,'extensions.autoUpdate':false,
 'extensions.ignoreRecommendations':true,'chat.disableAIFeatures':false,
 'security.workspace.trust.startupPrompt':'never','workbench.layoutControl.enabled':false,
 'workbench.colorTheme':'ProbeX Midnight','editor.minimap.enabled':false,'editor.fontSize':13,'editor.lineHeight':21,'editor.cursorBlinking':'solid',
 'debug.openDebug':'openOnSessionStart','debug.internalConsoleOptions':'neverOpen',
 'workbench.view.alwaysShowHeaderActions':true,
 'debug.toolBarLocation':'docked','workbench.secondarySideBar.defaultVisibility':'hidden'
};

async function waitFor(file,match,ms) {
  const end=Date.now()+ms;
  do {
    if(fs.existsSync(file)){
      const value=JSON.parse(fs.readFileSync(file,'utf8'));
      if(match(value))return value;
    }
    await delay(80);
  }while(Date.now()<end);
  throw Error("Timed out waiting for "+file);
}

function controlChannel(dir) {
  let id=0, pending;
  return async ()=>{
    if(pending)return pending;
    pending=(async()=>{
      const request=++id;
      fs.writeFileSync(dir+'/stop.tmp',JSON.stringify({id:request}));
      fs.renameSync(dir+'/stop.tmp',dir+'/stop.json');
      const ack=await waitFor(dir+'/stopped.json',r=>r.id===request,75000);
      if(!ack.ok)throw Error(ack.error||'Debug session teardown failed');
      return ack.stopped;
    })();
    try {return await pending}finally{pending=null}
  };
}

async function setup(ctx,options) {
  const {data,scratch,project,control}=ctx;
  const { _electron:electron }=require("playwright");
  const code=process.env.VSCODE_HOME||"/snap/code/current/usr/share/code";
  const profile=scratch+'/profile',extensions=scratch+'/extensions';
  fs.mkdirSync(profile+'/User',{recursive:true});
  fs.writeFileSync(profile+'/User/settings.json',JSON.stringify({...settings,...options.settings}));
  const review=options.review===true;
  const desktop=process.env.PROBEX_HIL_DESKTOP==="1";
  const pace=process.env.PROBEX_HIL_PACE==="live"?0.18:process.env.PROBEX_HIL_PACE==="brisk"?0.55:1;
  const lmTest=!review && process.env.PROBEX_HIL_LM==="1";
  const env={...process.env,PROBEX_HIL_CONTROL:control,PROBEX_HIL_ARTIFACTS:data,
    ...(!review && !desktop && {DBUS_SESSION_BUS_ADDRESS:'unix:path='+scratch+'/isolated-dbus'})};
  delete env.PROBEX_OBSERVE_OUT;
  if(!lmTest)delete env.PROBEX_HIL_LM;
  if(options.observe)env.PROBEX_OBSERVE_OUT=data;
  for(const name of ['HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_RUNTIME_DIR']){
    env[name]=scratch+'/'+name;
    fs.mkdirSync(env[name],{mode:0o700});
  }
  if(options.prepare) await options.prepare(project);
  else fs.cpSync(path.join(root,options.project),project,{recursive:true});
  const profileArgs=['--user-data-dir',profile,'--extensions-dir',extensions];
  const run=(...args)=>execFileSync(code+'/bin/code',[...profileArgs,...args],{env,encoding:'utf8',timeout:25000});
  const bundle=require("../outputs/dev/latest.json");
  const vsix=path.join(root,"outputs","dev",bundle.file);
  const digest=require("node:crypto").createHash("sha256").update(fs.readFileSync(vsix)).digest("hex");
  if(pkg.version!==bundle.version || digest!==bundle.sha256)throw Error("请重新打包当前开发预览");
  run('--install-extension',vsix);
  const installed=run('--list-extensions','--show-versions').trim();
  if(!installed.toLowerCase().includes((pkg.publisher+'.'+pkg.name+'@'+pkg.version).toLowerCase()))throw Error('Missing packaged VSIX: '+installed);
  ctx.app=await electron.launch({executablePath:code+'/code',env,timeout:20000,
    args:['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--ozone-platform=x11',
      '--skip-welcome','--skip-release-notes','--disable-updates','--disable-telemetry',
      '--disable-sync',...(review?[]:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost','--password-store=basic']),
      '--new-window','--extensionDevelopmentPath='+__dirname+'/hil-tool',
      // The simulation profile and standalone commands exist only in source.
      ...(options.simulation&&lmTest?['--extensionDevelopmentPath='+root]:[]),
      ...(lmTest?['--extensionDevelopmentPath='+__dirname+'/lm-fixture']:[]),
      ...profileArgs,project,...(options.open?[path.join(project,options.open)]:[])]});
  const app=ctx.app;
  // Playwright releases the Electron handle when the user closes the window.
  // Retain the child so teardown can still wait for its exit.
  ctx.child=app.process();
  ctx.record('opened',{pid:ctx.child.pid,installed,build:bundle.build,desktop});
  const page=ctx.page=await app.firstWindow({timeout:18000});
  page.setDefaultTimeout(9500);
  page.on('pageerror',e=>console.error('page error',e.message));
  const window=await app.browserWindow(page);
  await window.evaluate((w,bounds)=>w.setBounds(bounds),{x:10,y:10,width:1720,height:1010});
  if(desktop) {
    await window.evaluate(w=>{w.show();w.focus()});
    await page.bringToFront();
  }
  await page.locator('.monaco-workbench').first().waitFor({timeout:16000});
  await waitFor(control+'/ready.json',r=>r.ok,20000);
  ctx.stop=controlChannel(control);
  const key=async(k,wait=400)=>{
    if(desktop && k!=="Escape")await delay(800*pace);
    await page.keyboard.press(k);await delay(wait);
  };
  const shot=async(name,{keepPointer=false}={})=>{
    if(!keepPointer)await page.mouse.move(5,960);
    await delay(350);
    await page.screenshot({path:data+'/'+name+'.png',scale:'css'});
    if(desktop){
      ctx.record("view",{name,visible:await window.evaluate(w=>w.isVisible()&&!w.isMinimized())});
      console.log("VS Code",name);
      await delay(3800*pace);
    }
  };
  const frame=async selector=>{
    for(let i=0;i<36;i++){
      for(const f of page.frames())if(f!==page.mainFrame()&&await f.locator(selector).count().catch(()=>0))return f;
      await delay(240);
    }
    const trace=path.join(data,"test-log.jsonl");
    if(fs.existsSync(trace)){
      const row=fs.readFileSync(trace,"utf8").trim().split("\n").reverse()
        .find(line=>/"failed":"(attach|launch)"/.test(line));
      if(row){
        const {failed,message}=JSON.parse(row);
        throw Error(failed+" · "+message);
      }
    }
    throw Error('missing webview '+selector);
  };
  const openSetup=async({manual=false,request}={})=>{
    await key("F5",750);
    const trust=page.getByText('Trust Folder & Continue',{exact:true});
    if(await trust.count()){await trust.first().click();await delay(750)}
    const setup=await frame('#setup #start');
    await setup.locator('#start').waitFor();
    if(desktop)await delay(3100*pace);
    await setup.locator("#image:enabled").waitFor();
    if(request){
      const mode=setup.locator('[data-request="'+request+'"]');
      if(await mode.getAttribute("aria-pressed")!=="true")await mode.click();
      await setup.locator('[data-request="'+request+'"][aria-pressed="true"]').waitFor();
    }
    // The bench chooses its physical board, not the extension.
    if(!manual && !(await setup.locator("#board").inputValue())){
      if(desktop)await shot("unbound");
      await setup.locator("#board").selectOption("hpm5100evk");
      await setup.locator("#clock:enabled").waitFor();
    }
    return setup;
  };
  // Operate the native picker exactly where the user sees the instrument.
  // Add in order so a particular test may specify which signal is channel A.
  const chooseChannels=async(tools,names)=>{
    const tab=await tools.locator(".panel-tabs .chosen").getAttribute("data-value");
    if(!["scope","sampling"].includes(tab))throw Error("Open a measurement tab first");
    const chooser=page.locator('.quick-input-widget:visible');
    for(const name of names){
      await ctx.click(tools,'[data-ls="chooseSignals"]');
      const filter=chooser.locator("input:visible").first();
      await filter.fill(name);
      const label=page.getByText(name,{exact:true});
      const item=chooser.locator('.monaco-list-row').filter({has:label}).first();
      const box=item.locator(".monaco-checkbox").first();
      await item.locator('.monaco-checkbox[aria-checked="false"]').first().waitFor();
      await box.click();
      await item.locator('.monaco-checkbox[aria-checked="true"]').first().waitFor();
      if(desktop)await delay(1350*pace);
      await chooser.getByRole("button",{name:"OK",exact:true}).click();
      await chooser.waitFor({state:"hidden"});
      await tools.locator("#ls-rate").waitFor();
      await delay(350);
      await tools.locator('.panel-tabs .chosen[data-value="'+tab+'"]').waitFor();
    }
  };
  Object.assign(ctx,{key,shot,frame,openSetup,delay,chooseChannels,
    expectText:(f,s,text)=>f.locator(s).filter({hasText:text}).first().waitFor({state:'visible'}),
    click:async(f,s)=>{
      const el=f.locator(s).first();
      if(desktop){await el.hover();await delay(680*pace)}
      await el.click();
    }});
}

async function teardown(ctx) {
  const errors=[];
  let closed=!ctx.app;
  if(ctx.stop && !ctx.page?.isClosed()){
    try {
      const stopped=await ctx.stop();
      ctx.record("sessions-ended",{stopped});
      if(ctx.afterStop) await ctx.afterStop(stopped);
    } catch(e){ errors.push(e) }
  }
  if(ctx.app) {
    try {
      const child=ctx.child??ctx.app.process();
      if(child.exitCode===null && child.signalCode===null && !ctx.page?.isClosed()) await ctx.app.close();
      if(child.exitCode===null && child.signalCode===null)
        await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>reject(Error("VS Code did not exit")),10000);
          child.once("exit",()=>{clearTimeout(timer);resolve()});
        });
      closed=true;
      ctx.record("closed",{pid:child.pid});
    } catch(e){errors.push(e)}
  }
  if(closed) {
    fs.rmSync(ctx.scratch,{recursive:true,force:true,maxRetries:4,retryDelay:100});
    ctx.record("clean");
  }
  if(errors.length)throw new AggregateError(errors,"HIL teardown failed");
}

async function runCase(options,body,initialize=setup) {
  const signals=options.signals??process;
  const data=fs.mkdtempSync(path.join(os.tmpdir(),"probex-hil-"+options.name+"-"));
  const scratch=fs.mkdtempSync(path.join(data,"work-"));
  const ctx={data,scratch,project:path.join(scratch,options.project),control:scratch+'/control',
    record:(phase,extra)=>fs.appendFileSync(data+'/lifecycle.jsonl',JSON.stringify({time:new Date(),phase,...extra})+'\n')};
  console.log("HIL",options.name,data);
  let timer,interrupted,cancelled;
  const cancel=new Promise((_,reject)=>{interrupted=reject});
  cancel.catch(()=>{});
  const interrupt=signal=>{
    cancelled=Error("HIL interrupted: "+signal);
    interrupted(cancelled);
  };
  signals.on("SIGINT",interrupt);
  signals.on("SIGTERM",interrupt);
  const errors=[];
  try {
    ctx.record("setup");
    fs.mkdirSync(ctx.control);
    await initialize(ctx,options);
    if(cancelled)throw cancelled;
    ctx.record("test");
    timer=setTimeout(()=>interrupt("timeout"),options.timeout??(process.env.PROBEX_HIL_DESKTOP==="1"?480000:180000));
    if(options.review)ctx.waitForReview=async()=>{
      clearTimeout(timer);
      ctx.record("interactive");
      while(!cancelled && !ctx.page?.isClosed() && !fs.existsSync(data+"/finish"))await delay(750);
    };
    // Optional assertions run only after VS Code acknowledges the disconnect.
    ctx.afterStop=await Promise.race([cancel,Promise.resolve().then(()=>body(ctx))]);
  } catch(e) {
    errors.push(e);
    ctx.record("failure",{message:e.message});
    if(ctx.page)await ctx.page.screenshot({path:data+'/failure.png',scale:'css',timeout:2000}).catch(()=>{});
  } finally {
    clearTimeout(timer);
    ctx.record("teardown");
    try {await teardown(ctx)}catch(e){ctx.record("cleanup-error",{message:e.message});errors.push(e)}
    signals.off("SIGINT",interrupt);
    signals.off("SIGTERM",interrupt);
  }
  if(errors.length===1)throw errors[0];
  if(errors.length)throw new AggregateError(errors,"HIL case and teardown failed");
  console.log("HIL",options.name,"· teardown complete",data);
  return data;
}

// Show the actual keyboard events with VS Code's own screencast overlay.
// The setting and the command are confined to this case's disposable window.
async function screencast(page,key){
  await key("F1");
  const picker=page.locator(".quick-input-widget:visible");
  await picker.locator("input:visible").first().fill(">Toggle Screencast Mode");
  await picker.locator(".monaco-list-row").filter({hasText:/Toggle Screencast Mode/i}).first().click();
  await page.locator(".screencast-keyboard").waitFor({state:"attached"});
}


module.exports={runCase,screencast};
