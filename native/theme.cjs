// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text}=require("../prototype/i18n.js");
const names={
  auto:["跟随 VS Code","使用编辑器配色"],
  dusk:["深海","深色 · 蓝灰背景"],
  pine:["松林","深色 · 松绿色背景"],
  paper:["暖纸","浅色 · 暖米色背景"],
  mist:["云雾","浅色 · 冷灰背景"]
};
const views=new Set();
let current="auto";

function bind(view){
  views.add(view);
  view.onDidDispose(()=>views.delete(view));
  return 'data-probex-theme="'+current+'"';
}

function apply(value){
  const theme=typeof value==="string" && Object.hasOwn(names,value)?value:"auto";
  if(current===theme)return;
  current=theme;
  for(const view of views)view.webview.postMessage({type:"probex.theme",theme});
}

function activate({workspace,window,commands,ConfigurationTarget},context){
  const config=()=>workspace.getConfiguration("probex");
  const sync=()=>apply(config().get("theme","auto"));
  sync();
  context.subscriptions.push(workspace.onDidChangeConfiguration(e=>{
    if(e.affectsConfiguration("probex.theme"))sync();
  }),commands.registerCommand("probex.theme",async()=>{
    // Keep focus on the saved setting. Preview never writes settings.
    const entries=[current,...Object.keys(names).filter(key=>key!==current)].map(value=>({
      label:text(names[value][0]),detail:text(names[value][1]),value,
      description:value===current?"$(check) "+text("当前设置"):undefined
    }));
    try {
      const next=await window.showQuickPick(entries,{
        title:"ProbeX · "+text("界面主题"),
        placeHolder:text("上下键预览，回车保存，Esc 取消"),
        onDidSelectItem:item=>apply(item.value)
      });
      if(next)await config().update("theme",next.value,ConfigurationTarget.Global);
    }finally{sync()}
  }),{dispose(){views.clear();current="auto"}});
}
module.exports={activate,bind};
