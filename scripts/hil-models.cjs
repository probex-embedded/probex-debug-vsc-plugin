"use strict";
const fs=require("node:fs");
const assert=require("node:assert/strict");
const {runCase}=require("./hil-fixture.cjs");
assert.equal(process.env.PROBEX_HIL_PROBE,"plus");
assert.equal(process.env.PROBEX_HIL_LM,"1");
assert.equal(process.env.PROBEX_HIL_ACP,"1");
function prepare(project){
  fs.cpSync("motor-control",project,{recursive:true});
  const file=project+"/.vscode/launch.json";
  const config=JSON.parse(fs.readFileSync(file));
  config.configurations=config.configurations.filter(c=>c.profile==="cm4" && c.probe==="plus" && !c.hardware);
  assert.equal(config.configurations.length,1);
  fs.writeFileSync(file,JSON.stringify(config));
}
runCase({name:"models",simulation:true,project:"motor-control",open:"src/control/motor_control.c",prepare,settings:{
 'probex.acpCommand':[process.execPath,require.resolve("./lm-fixture/stdio.cjs"),"ok"],
 'window.title':'ProbeX · 本地模型接口 · 模拟工程',
 'workbench.colorTheme':'ProbeX Midnight','git.enabled':false,
 'debug.openDebug':'neverOpen','debug.toolBarLocation':'commandCenter'
}},async({page,key,shot,frame,click,delay,data,expectText})=>{
  await key("F5",1100);
  const trust=page.getByText('Trust Folder & Continue',{exact:true});
  if(await trust.count())await trust.first().click();
  const ai=await frame('#prompt');
  await click(ai,'[data-action="models"]');
  await delay(1450);
  const ids=await ai.locator('[data-model]').evaluateAll(els=>els.map(e=>e.dataset.model));
  console.log("Providers",ids);
  await shot("providers");
  assert.deepEqual(ids.slice(0,3),["","vscode:probex-hil:probe-tools","vscode:probex-hil:probe-echo"]);
  await expectText(ai,'[data-model=""]',"工具接口测试");
  await expectText(ai,'[data-model="vscode:probex-hil:probe-echo"]',"仅文本");
  await click(ai,'[data-model=""]');
  await ai.locator('#prompt').fill("自动选择模型");
  await ai.locator('#prompt').press("Enter");
  await expectText(ai,"#messages .answer","工具接口测试 · 流式 1/2");
  await ai.locator('.turn .model[title="vscode:probex-hil:probe-tools"]').waitFor();
  await shot("native-auto");
  await click(ai,'[data-action="models"]');
  const id=ids.find(id=>id.startsWith("acp:test:"));
  assert(id);
  await click(ai,'[data-model="'+id+'"]');
  await ai.locator('#prompt').fill("回显当前波形窗口");
  await ai.locator('#prompt').press("Enter");
  await expectText(ai,"#messages","ACP 转接测试");
  await shot("response");
  await click(ai,'[data-action="models"]');
  await click(ai,'[data-action="query-stdio"]');
  const deep='[data-model^="acp:stdio:"][data-model$=":pick:deep"]';
  await ai.locator(deep).waitFor();
  await shot("stdio-models");
  await click(ai,deep);
  await ai.locator('#prompt').fill("验证所选模型");
  await ai.locator('#prompt').press("Enter");
  await expectText(ai,"#messages","ACP fixture · deep · low");
  await ai.locator('.turn .model[title="deep"]').waitFor();
  assert.match(await ai.locator('.turn .model').last().innerText(),/ACP · stdio · Fixture Deep/);
  await shot("stdio-selected");
  fs.writeFileSync(data+"/providers.json",JSON.stringify({ids},null,2));
  return n=>assert.equal(n,1);
});
