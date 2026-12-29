// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const locale=require("../prototype/i18n.js");
const {text}=locale;
const choices=["auto","zh-CN","en"];
function languageFor(value,editor){
  if(value==="en" || value==="zh-CN")return value;
  return /^zh(?:$|[-_])/i.test(editor)?"zh-CN":"en";
}
function attributes(){
  return `lang="${locale.language}" data-language="${locale.preference}"`;
}
function bind(view,title){
  const update=()=>{
    if(title)view.title=title();
    view.webview.postMessage({type:"probex.locale",language:locale.language,preference:locale.preference});
  };
  if(title)view.title=title();
  const sub=locale.onChange(update);
  view.onDidDispose(()=>sub.dispose());
}
function activate(vscode,context){
  const {commands,workspace,window,env,ConfigurationTarget,StatusBarAlignment}=vscode;
  const bag=context.subscriptions;
  const status=window.createStatusBarItem("probex.language",StatusBarAlignment.Right,5);
  const sync=()=>{
    const value=workspace.getConfiguration("probex").get("language","auto");
    const mode=choices.includes(value)?value:"auto";
    const language=languageFor(mode,env.language);
    locale.apply(language,mode);
    status.name=text("ProbeX 界面语言");
    status.text=language==="en"?"$(globe) EN":"$(globe) 中";
    status.tooltip=language==="en"?"ProbeX · 切换到简体中文":"ProbeX · Switch to English";

  };
  async function choose(next){
    if(!choices.includes(next)){
      const picked=await window.showQuickPick(choices.map((value,i)=>({
        label:[text("跟随 VS Code"),"简体中文","English"][i],
        description:value===locale.preference?"$(check) "+text("当前设置"):undefined,
        value
      })),{title:"ProbeX · Language / 语言",placeHolder:text("立即切换 ProbeX 界面语言")});
      next=picked?.value;
    }
    if(!choices.includes(next))return;
    await workspace.getConfiguration("probex").update("language",next,ConfigurationTarget.Global);
    sync();
  }
  // Native contributions are static. Mutually exclusive menu entries dispatch
  // to the original command IDs, preserving keybindings and extension callers.
  for(const {command:id} of context.extension.packageJSON.contributes.commands){
    if(!/\.(en|zh)$/.test(id))continue;
    const original=id.slice(0,-3);
    bag.push(commands.registerCommand(id,(...args)=>commands.executeCommand(original,...args)));
  }
  status.command="probex.toggleLanguage";
  bag.push(status,commands.registerCommand("probex.language",choose),
    commands.registerCommand("probex.toggleLanguage",()=>choose(locale.language==="en"?"zh-CN":"en")),
    workspace.onDidChangeConfiguration(e=>{if(e.affectsConfiguration("probex.language"))sync()}));
  sync();
  return status;
}
// Only the client owns the native Variables tree. Re-resolve names from this
// stop's cache. Never synthesize a stop or refresh the target on live attach.
function refreshScopes(adapter){
  if(adapter?.ready && adapter.supportsInvalidatedEvent && adapter.session.phase==="paused")
    adapter.event("invalidated",{areas:["variables"]});
}
module.exports={activate,attributes,bind,languageFor,refreshScopes,onChange:locale.onChange};

