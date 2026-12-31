// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const locale=require("../prototype/i18n.js");
const english=require("../prototype/messages.en.js");
const {text}=locale;
const lang=require("../native/language.cjs");
const TaskView=require("../native/task-view.js");
const {contributes}=require("../package.json");
test.afterEach(()=>locale.apply("zh-CN","auto"));

test("the editor language is consulted only in automatic mode",()=>{
  for(const value of ["zh","zh-cn","zh_CN","zh-hans","zh-TW","ZH"])assert.equal(lang.languageFor("auto",value),"zh-CN");
  assert.equal(lang.languageFor("auto","en-GB"),"en");
  assert.equal(lang.languageFor("auto","fr"),"en");
  assert.equal(lang.languageFor("en","zh-cn"),"en");
  assert.equal(lang.languageFor("zh-CN","en"),"zh-CN");
  assert.equal(contributes.configuration.properties["probex.language"].default,"auto");
});

test("UI messages keep the same parameters across both languages",()=>{
  const parameters=s=>[...new Set(s.match(/\{\d+\}/g))].sort();
  for(const [key,value] of Object.entries(english)){
    assert.equal(typeof value,"string",key);
    assert.doesNotMatch(value,/\p{Script=Han}/u,key);
    assert.deepEqual(parameters(value),parameters(key),key);
  }
  const symbol="$a.$&.{0}.任务<1> · memory";
  const diagnostic=text.error("请选择与 {0} 目标匹配的 ELF 文件",symbol);
  const saved=JSON.parse(JSON.stringify(text.field("error",diagnostic.diagnostic)));
  assert.equal(text.value(saved,"error"),diagnostic.message);
  locale.apply("en");
  assert(text.value(saved,"error").includes(symbol));
  assert.notEqual(text.value(saved,"error"),diagnostic.message);
  assert.equal(text.value({error:"线程"},"error"),"线程");
  assert.equal(text("constructor"),"constructor");
  assert.equal(text.message("寄存器").key,"寄存器");
  locale.apply("zh-CN");
  assert.equal(text.value(saved,"error"),diagnostic.message);
});

test("localised command palette entries delegate to the same public IDs and arguments",async t=>{
  const labels=require("../package.nls.json"),zh=require("../package.nls.zh.json");
  assert.deepEqual(Object.keys(labels).sort(),Object.keys(zh).sort());
  const pkg=require("../package.json");
  const keys=[...JSON.stringify(pkg).matchAll(/"%([.\w-]+)%"/g)].map(m=>m[1]);
  for(const key of keys)assert(labels[key] && zh[key],key);
  const commands=new Map(),executions=[],updates=[],listeners=[];
  const disposable={dispose(){}};
  const status={...disposable};
  let mode="auto";
  const context={subscriptions:[],extension:{packageJSON:pkg}};
  const vscode={StatusBarAlignment:{Right:2},ConfigurationTarget:{Global:1},env:{language:"en"},
    commands:{registerCommand:(id,run)=>{assert(!commands.has(id));commands.set(id,run);return disposable},
      executeCommand:(...args)=>executions.push(args)},
    workspace:{getConfiguration:()=>({get:()=>mode,update:async(k,v,g)=>{updates.push([k,v,g]);mode=v}}),
      onDidChangeConfiguration:fn=>{listeners.push(fn);return disposable}},
    window:{createStatusBarItem:()=>status,showQuickPick:()=>undefined}};
  lang.activate(vscode,context);
  t.after(()=>context.subscriptions.forEach(item=>item.dispose()));
  assert.equal(locale.language,"en");
  assert.equal(locale.preference,"auto");
  assert.match(status.text,/EN/);
  for(const cmd of contributes.commands.filter(c=>c.title.startsWith("%cmd."))){
    const aliases=contributes.commands.filter(c=>c.command.startsWith(cmd.command+"."));
    assert.equal(aliases.length,2,cmd.command);
    for(const alias of aliases){
      const [suffix,key]=[alias.command.slice(-2),cmd.title.slice(1,-1)];
      assert.equal(alias.title,(suffix==="zh"?zh:labels)[key]);
      const arg={resource:"/tmp/source.c",text:"寄存器"};
      await commands.get(alias.command)(arg,5);
      assert.deepEqual(executions.pop(),[cmd.command,arg,5]);
    }
    const palette=contributes.menus.commandPalette.filter(item=>[cmd.command,...aliases.map(a=>a.command)].includes(item.command));
    for(const v of ["zh-CN","en","auto"])
      assert.equal(palette.filter(item=>item.when.includes("config.probex.language == "+v)).length,1,cmd.command);
  }
  await commands.get("probex.language")();
  assert.deepEqual(updates,[]);
  await commands.get("probex.toggleLanguage")();
  assert.deepEqual(updates,[["language","zh-CN",1]]);
  assert.match(status.text,/中/);
  mode="en";
  listeners[0]({affectsConfiguration:key=>key==="probex.language"});
  assert.equal(locale.language,"en");
  assert.deepEqual(executions,[]);
});

test("open views switch in place, release listeners, and receive no synthetic device operation",()=>{
  const posts=[];
  let close;
  const view={webview:{postMessage:message=>posts.push(message)},onDidDispose:fn=>{close=fn}};
  lang.bind(view,()=>text("外设"));
  locale.apply("en");
  locale.apply("en");
  assert.equal(view.title,"Peripherals");
  assert.deepEqual(posts,[{type:"probex.locale",language:"en",preference:"en"}]);
  close();
  locale.apply("zh-CN");
  assert.equal(posts.length,1);
  const events=[];
  const adapter={ready:true,supportsInvalidatedEvent:true,session:{phase:"attached"},event:(...e)=>events.push(e)};
  for(const phase of ["attached","running","connecting","detached"]){
    adapter.session.phase=phase;
    lang.refreshScopes(adapter);
  }
  adapter.session.phase="paused";
  adapter.supportsInvalidatedEvent=false;
  lang.refreshScopes(adapter);
  assert.deepEqual(events,[]);
  adapter.supportsInvalidatedEvent=true;
  lang.refreshScopes(adapter);
  assert.deepEqual(events,[["invalidated",{areas:["variables"]}]]);
});

test("an RTOS note retains the scheduler sample when the list and language change",()=>{
  const t={name:"线程A.{0}",tcb:0x4400,priority:3,stackUsed:120,stackSize:400,state:"Running"};
  const os={phase:"paused",stop:2,label:"RTOS",unit:"thread",tasks:[t]};
  const s=TaskView.capture(os,"tasks",t,"12:00:00");
  const first=TaskView.note(s);
  assert.match(first,/线程 · RTOS/);
  os.unit="task";os.stop=8;t.name="different";t.tcb=0x3300;
  locale.apply("en");
  const result=TaskView.note(s);
  assert.match(result,/Threads · RTOS/);
  assert.match(result,/Stop #2/);
  assert.match(result,/线程A\.\{0\}/);
  assert.match(result,/0x00004400/);
  assert.doesNotMatch(result,/different|Stop #8/);
  locale.apply("zh-CN");
  assert.equal(TaskView.note(s),first);
});
