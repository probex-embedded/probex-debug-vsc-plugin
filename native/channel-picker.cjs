// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");
const {typeOf}=require("./signals.cjs");

// Keep the user's channel order when a filter hides previous selections.
// Expand large arrays on exact index entry instead of creating thousands
// of QuickPick rows for every firmware buffer.
function selectNames(win,target,names,title,limit,allowStopped=false) {
  const info=target.image.bindingInfo;
  const picker=win.createQuickPick();
  const items=new Map();
  function item(v){
    const description=hex(v.address)+"  ·  "+(v.typeName??typeOf(v))+
      (v.typed===false?pxText("  ·  按字宽显示"):"");
    return {label:v.name,description:description+(v.haltOnly?pxText("  ·  仅暂停时可读"):""),haltOnly:v.haltOnly};
  }
  for(const name of names){
    const v=info.resolve?.(name);
    if(v)items.set(name,item(v));
  }
  for(const v of [...info.sampleCandidates].sort((a,b)=>a.name.localeCompare(b.name)))
    if(!items.has(v.name))items.set(v.name,item(v));
  let selected=names.filter(n=>items.has(n));
  // A dynamic item insertion may produce an empty selection followed by
  // checked items sorted by label. Keep the user's order across those events.
  const order=[...selected];
  picker.canSelectMany=true;
  picker.matchOnDescription=true;
  picker.placeholder=pxText("搜索变量、成员、数组下标或地址");
  const status=()=>picker.title=title+" · "+target.image.name+"    "+selected.length+" / "+limit;
  const sync=()=>{
    updating=true;
    picker.items=[...items.values()];
    picker.selectedItems=selected.map(k=>items.get(k));
    updating=false;
    status();
  };
  let updating=false;
  sync();
  return new Promise(resolve=>{
    let accepted;
    picker.onDidChangeValue(value=>{
      const name=value.trim();
      if(items.has(name) || !name.includes("["))return;
      const v=info.resolve?.(name);
      if(!v)return;
      items.set(name,item(v));
      sync();
    });
    picker.onDidChangeSelection(values=>{
      if(updating)return;
      const halted=!allowStopped && values.find(v=>v.haltOnly);
      const next=values.filter(v=>allowStopped||!v.haltOnly).map(v=>v.label);
      for(const k of next)if(!order.includes(k) && order.length<items.size)order.push(k);
      selected=order.filter(k=>next.includes(k));
      if(halted || selected.length>limit){
        selected=selected.slice(0,limit);
        updating=true;
        picker.selectedItems=selected.map(k=>items.get(k));
        updating=false;
        picker.title=halted?halted.label+pxText(" 位于可缓存 RAM，请在暂停后使用 VS Code 监视窗口"):title+pxText(" · 最多 ")+limit+pxText(" 项，请先取消一项");
      }else status();
    });
    picker.onDidAccept(()=>{accepted=selected;picker.hide()});
    picker.onDidHide(()=>{picker.dispose();resolve(accepted)});
    picker.show();
  });
}
module.exports={selectNames};
