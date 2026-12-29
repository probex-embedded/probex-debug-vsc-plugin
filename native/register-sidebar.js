// SPDX-License-Identifier: BSD-3-Clause
"use strict";

const host=acquireVsCodeApi();
const $=selector=>document.querySelector(selector);
const esc=value=>String(value??"").replace(/[&<>"']/g,c=>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const root=$("#cpu-registers");
let activeTarget,current,previous,lastPause,toastTimer;
document.body.classList.add("native-tools");

function update(packet){
  const next=packet.current;
  const same=current && current.session===next.session;
  // An edit refreshes the snapshot without advancing the stop counter.
  if(same && activeTarget.archived===packet.target.archived && current.stop===next.stop && current.running===next.running && current.identity===next.identity)return;
  const focus=same && root.contains(document.activeElement)?document.activeElement:null;
  const selection=focus?.id==="regSearch"?[focus.selectionStart,focus.selectionEnd]:null;
  if(!same)window.registerTools.reset();
  activeTarget=packet.target;
  previous=packet.previous;
  if(same && previous?.stop===lastPause?.stop)previous=lastPause;
  lastPause=packet.reading;
  current=next.running?next:{...next,...lastPause};
  draw(focus,selection);
}
probeXLocale.onChange(()=>{
  root.setAttribute("aria-label",pxText("CPU 寄存器"));
  if(current)probeXLocale.refresh(root,()=>draw());
});
function draw(focus,selection){
  root.innerHTML=window.registerTools.render();
  if(!$("#regRows"))return;
  window.registerTools.mount(name=>host.postMessage({
    type:"inspectRegister",name,generation:current.session,stop:current.stop
  }));
  // A native step can arrive while the user is typing into the filter.
  if(focus){
    const replacement=focus.id?document.getElementById(focus.id):
      [...root.querySelectorAll("[data-register],[data-group]")].find(el=>
        el.dataset.register===focus.dataset.register && el.dataset.group===focus.dataset.group);
    if(replacement){
      replacement.focus({preventScroll:true});
      if(selection)replacement.setSelectionRange(...selection);
    }
  }
}
window.addEventListener("message",({data})=>{
  if(data.type==="end"){
    current=activeTarget=lastPause=previous=null;
    root.replaceChildren();
    window.registerTools.reset();
  }else if(data.type==="cpu")update(data);
  else if(data.type==="selectedRegister" && data.generation===current?.session)
    window.registerTools.select(data.name,data.reveal);
});
function copyRegister(button){
  const text=button.querySelector("b").textContent;
  host.postMessage({type:"copy",text,generation:current.session,stop:current.stop});
  const toast=$("#toast");
  toast.textContent=pxText("已复制 {0}",text);
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>toast.classList.remove("show"),1400);
}
document.addEventListener("keydown",event=>{
  if((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==="c" && event.target.matches("[data-register]")){
    event.preventDefault();
    copyRegister(event.target);
  }
  if((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==="f" && $("#regSearch")){
    event.preventDefault();
    $("#regSearch").select();
  }
});
host.postMessage({type:"ready"});
