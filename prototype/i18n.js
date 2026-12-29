// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Shared by the extension host, webviews and offline workbench. Only application
// messages passed explicitly to text() are translated. Values never become keys.
(function(root) {
  const node=typeof module==="object" && module.exports;
  const english=node?require("./messages.en.js"):root.probeXEnglish;
  const page=node?null:document.documentElement;
  let language=page?.lang==="en"?"en":"zh-CN", preference=page?.dataset.language??"auto";
  const listeners=new Set();
  function text(key,...values){
    const s=language==="en" && Object.hasOwn(english,key)?english[key]:key;
    return values.length?s.replace(/\{(\d+)\}/g,(_,i)=>String(values[i])):s;
  }
  // Persist the message and its arguments separately for diagnostics and
  // status labels that cross the extension / webview boundary.
  text.message=(key,...values)=>({key,values});
  text.render=item=>item && typeof item.key==="string" && Array.isArray(item.values)
    ? text(item.key,...item.values.map(text.render)) : item;
  text.sentences=items=>items.map(text.render).join(language==="en"?" ":"。");
  // Keep a plain string for logs, API consumers and saved recordings. A live
  // view can reformat this field independently of the device sample.
  text.field=(name,item)=>({
    [name]:text.render(item),[name+"Diagnostic"]:item?.key?item:undefined
  });
  text.value=(object,name)=>text.render(object?.[name+"Diagnostic"])??object?.[name];
  text.error=(key,...values)=>{
    const diagnostic=typeof key==="string"?text.message(key,...values):key;
    return Object.assign(new Error(text.render(diagnostic)),{diagnostic});
  };
  text.label=(key,context)=>language==="en"?english[context+"."+key]??text(key):key;
  function apply(next,mode=next){
    if(!["zh-CN","en"].includes(next)||!["auto","zh-CN","en"].includes(mode))return;
    if(next===language && mode===preference)return;
    const previous=language;
    language=next;
    preference=mode;
    if(page){page.lang=language;page.dataset.language=mode}
    for(const changed of [...listeners])changed(language,mode,previous);
  }
  function onChange(callback){
    listeners.add(callback);
    return {dispose(){listeners.delete(callback)}};
  }
  // Bind the static chrome before any session data is inserted. Update only
  // these exact nodes, leaving editors, chat messages and event listeners intact.
  function mount(container,template){
    const messages=[];
    container.innerHTML=template((key,...args)=>"__PX_LABEL_"+(messages.push([key,...args])-1)+"__");
    const fields=[];
    const marker=/__PX_LABEL_(\d+)__/g;
    function bind(node){
      const pattern=node.nodeValue;
      if(pattern?.includes("__PX_LABEL_"))fields.push(()=>{node.nodeValue=pattern.replace(marker,(_,i)=>text(...messages[i]))});
    }
    const walker=document.createTreeWalker(container,NodeFilter.SHOW_ELEMENT|NodeFilter.SHOW_TEXT);
    for(let n=walker.nextNode();n;n=walker.nextNode()){
      if(n.attributes)for(const attr of n.attributes)bind(attr);else bind(n);
    }
    const update=()=>fields.forEach(apply=>apply());
    update();
    return onChange(update);
  }
  // Rerender only the presentation. Do not reload the document or dispatch
  // synthetic change/input events into controls that issue device commands.
  function refresh(container,draw){
    const key=el=>el.id?"#"+el.id:el.name?"name:"+el.name:null;
    const active=document.activeElement;
    const state=new Map();
    for(const el of [container,...container.querySelectorAll("[id],[name]")]){
      if(!key(el))continue;
      const editable=el.matches('textarea,input:not([type=button],[type=submit],[type=checkbox],[type=radio],[type=range],[type=hidden])');
      if(!editable && !el.scrollLeft && !el.scrollTop && el!==active && el.tagName!=="DETAILS")continue;
      state.set(key(el),{left:el.scrollLeft,top:el.scrollTop,focused:el===active,open:el.open,
        ...(editable?{value:el.value,start:el.selectionStart,end:el.selectionEnd}:{})});
    }
    draw();
    for(const el of [container,...container.querySelectorAll("[id],[name]")]){
      const s=state.get(key(el));if(!s)continue;
      if(s.value!==undefined && el.value!==s.value)el.value=s.value;
      if(s.open!==undefined && el.tagName==="DETAILS")el.open=s.open;
      if(s.focused)el.focus({preventScroll:true});
      if(s.start!=null)el.setSelectionRange(s.start,s.end);
      if(s.top || s.left){el.scrollTop=s.top;el.scrollLeft=s.left}
    }
  }
  const api={text,apply,onChange,refresh,mount,get language(){return language},get preference(){return preference}};
  if(node)module.exports=api;
  else{
    root.pxText=text;
    root.probeXLocale=api;
    root.addEventListener("message",({data})=>{
      if(data?.type==="probex.locale")apply(data.language,data.preference);
    });
  }
})(globalThis);

