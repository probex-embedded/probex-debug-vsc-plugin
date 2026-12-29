// SPDX-License-Identifier: BSD-3-Clause
"use strict";
var pxText=typeof module==="object" && module.exports?require("../prototype/i18n.js").text:globalThis.pxText;

// Both the overview and this inspector consume the same stopped CPU packet.
// Nothing in this view requests a read or pauses the target.
const RegisterDetails=(()=>{
  const banks=typeof module==="undefined"?CpuRegisters:require("./cpu-registers.js");
  function compare(packet,requested){
    const now=packet?.reading;
    if(!now)return;
    const {target,current,previous}=packet;
    const bank=banks.forMachine(target.image.machine);
    if(!bank || now.session!==current.session || now.stop!==current.stop)return;
    const before=previous?.session===now.session && previous.stop<now.stop?previous:null;
    const changes=before?Object.keys(now.registers).filter(key=>
      Object.hasOwn(before.registers,key)&&before.registers[key]!==now.registers[key]):[];
    const key=Object.hasOwn(now.registers,requested)?requested:changes[0]??Object.keys(now.registers)[0];
    if(!key)return;
    const value=now.registers[key];
    const old=before && Object.hasOwn(before.registers,key)?before.registers[key]:undefined;
    const delta=old==null?undefined:(value^old)>>>0;
    const title=name=>[name,...bank.aliases(name)].join(" ");
    const annotations=banks.annotations(now.csr,key)??{};
    const prior=old==null?[]:bank.bitFields(key,old);
    const fields=bank.bitFields(key,value).map(f=>{
      const old=prior.find(p=>p.name===f.name)?.value;
      const [hi,lo=hi]=f.bitRange.split(":").map(Number);
      return {...f,lo,hi,old,meaning:annotations[f.name],changed:old!=null && f.value!==old};
    }).sort((a,b)=>b.hi-a.hi);
    const notes=Object.entries(annotations).filter(([name])=>!fields.some(f=>f.name===name));
    const bits=Array.from({length:bank.width},(_,i)=>{
      const bit=bank.width-1-i;
      const field=fields.find(f=>bit>=f.lo && bit<=f.hi);
      return {bit,name:field?.name,now:value>>>bit&1,old:old==null?undefined:old>>>bit&1,changed:!!(delta>>>bit&1)};
    });
    return {key,before,now,bank,value,old,delta,fields,changes,title,notes,bits,running:current.running};
  }
  return {compare};
})();
if(typeof module!=="undefined")module.exports=RegisterDetails;
else window.registerDetails=(()=>{
  const hex=n=>scalarFormat.hex(undefined,n);
  let selected,returnTab,svd;
  const reset=()=>{selected=returnTab=svd=undefined;window.peripheralTools.reset()};
  function peripheral(packet){
    if(packet.activate){
      if(tab!=="details")returnTab=tab;
      selected=undefined;
      svd=packet;
      return showTab("details");
    }
    if(!svd)return;
    if(!packet.register){
      if(tab==="details")return close();
      reset();
      return renderPanel();
    }
    if(packet.version!==svd.version || packet.register.id!==svd.register.id)return;
    svd=packet;
    if(tab==="details")probeXLocale.refresh($("#panel-content"),()=>{
      $("#panel-content").innerHTML=render();
      mount();
    });
  }
  function choose(name){
    if(tab!=="details")returnTab=tab;
    svd=undefined;
    selected=RegisterDetails.compare(state.cpu,name)?.key;
    if(selected)showTab("details");
  }
  function notify(name,reveal){
    host.postMessage({type:"selectedRegister",generation:session.generation,name,reveal});
  }
  function close(){
    const previous=returnTab;
    reset();
    notify();
    showTab(previous??"scope");
  }
  function render(){
    if(svd)return window.peripheralTools.render(svd);
    const view=RegisterDetails.compare(state.cpu,selected);
    if(!view)return `<div class="idle">${pxText("尚无停机记录。")}</div>`;
    const {key,now,before,bank,value,old,delta,fields,changes,title,notes,bits,running}=view;
    selected=key;
    const alias=title(key);
    const caption=(running || state.cpu?.target.archived?pxText("上次停机"):pxText("当前"))+" #"+now.stop;
    const prior=before?pxText("对照 #{0}",before.stop):"";
    const previous=old!=null;
    const parts=[pxText.message("寄存器 #{0}",now.stop),alias+" = "+hex(value)+" ("+value+")",
      previous?pxText.message("对照 #{0} {1}",before.stop,hex(old)):null,
      ...fields.map(f=>pxText.message("{0}={1}",f.name,now.csr?.annotations?.[key]?.[f.name]??f.meaning??f.value))].filter(Boolean);
    const quote=parts.map(pxText.render).join(" · ");
    const badge=(cls,text)=>`<span class="${cls}">${esc(text)}</span>`;
    const readings=`<header class="cpu-caption"><b>${esc(alias)}</b>
        <span class="cpu-description">${esc(bank.description(key))}</span>
        <span>${caption}</span><code>${hex(value)}</code>
        ${previous?`<span>${prior}</span><code class="cpu-old">${hex(old)}</code>`:""}
        ${delta?badge("cpu-xor",pxText("变化位 XOR {0}",hex(delta))):""}
        <div class="cpu-actions">
          <button class="tool" data-action="reg-copy" data-value="${hex(value)}" title="${pxText("复制当前值")}" aria-label="${pxText("复制当前值")}">${icon("Copy",14)}</button>
          <button class="tool" data-action="cite" data-value="${esc(quote)}" data-parts="${esc(JSON.stringify(parts))}" title="${pxText("加入调试记录")}" aria-label="${pxText("将 {0} 加入调试记录",esc(alias))}">${icon("Pin",14)}</button>
          <button class="tool" data-close-detail title="${pxText("关闭位域与对比")}" aria-label="${pxText("关闭位域与对比")}">${icon("X",14)}</button>
        </div></header>`;
    const list=!before?"":`<aside id="cpu-diff" aria-label="${pxText("变化的寄存器")}">
      <header><span>${pxText("变化 {0}",changes.length)}</span><span>#${before.stop}</span><span>#${now.stop}</span></header>
      ${changes.map(name=>`<button data-change="${esc(name)}" aria-pressed="${key===name}">
        <span>${esc(title(name))}</span><span>${hex(before.registers[name])}</span><b>${hex(now.registers[name])}</b>
      </button>`).join("")||`<p>${pxText("寄存器没有变化。")}</p>`}
    </aside>`;
    const legend=i=>`<div class="cpu-key" data-first="${i}"><small>${pxText("位")}</small><div>#${now.stop}</div>${previous?`<div>#${before.stop}</div>`:""}</div>`;
    const bitmap=`<div class="cpu-bits" aria-label="${pxText("位图 · {0}",esc(alias))}">
      ${bits.map(({bit,name,now,old,changed},i)=>`${i%8===0?legend(i):""}<span data-bit="${bit}" class="${i%4===0?"nibble ":""}${changed?"changed":now?"one":""}"
          title="${esc([name,pxText("位 {0}",bit),changed?old+" → "+now:now].filter(v=>v!=null).join(" · "))}">
        <small>${bit}</small><b>${now}</b>${previous?`<em>${old}</em>`:""}</span>`).join("")}
      </div>`;
    const keys=fields.map(f=>`<span class="cpu-field${f.changed?" changed":""}" data-field="${esc(f.name)}" title="${esc(f.description??f.name)}">
      <small>[${esc(f.bitRange)}]</small> ${esc(f.name)} ${f.changed?`<s>${f.old}</s> → `:""}<b>${f.value}</b>${f.meaning!=null && String(f.meaning)!==String(f.value)?" · "+esc(f.meaning):""}</span>`);
    return `<section id="cpu-detail" aria-label="${pxText("寄存器位域与变化")}">
      ${list}<div id="cpu-reading">${readings}
      <div class="cpu-data">${bitmap}
        <div class="cpu-fields">${keys.join("")}${notes.map(([name,text])=>badge("cpu-field",name+" "+text)).join("")}</div>
        ${window.registerTools.trapLine(now,bank.group(key))}
        </div></div>
      </section>`;
  }
  function mount(reveal=false){
    if(svd)return window.peripheralTools.mount(svd,close);
    const root=$("#cpu-detail");
    if(!root)return;
    notify(selected,reveal);
    const list=root.querySelector("#cpu-diff");
    list?.querySelector('[aria-pressed=true]')?.scrollIntoView({block:"nearest"});
    root.onclick=event=>{
      if(event.target.closest("[data-close-detail]"))return close();
      const button=event.target.closest("[data-change]");
      if(!button)return;
      const scroll=list.scrollTop;
      selected=button.dataset.change;
      $("#panel-content").innerHTML=render();
      mount(true);
      $("#cpu-diff").scrollTop=scroll;
      $('#cpu-diff [aria-pressed=true]')?.focus({preventScroll:true});
    };
  }
  return {choose,peripheral,render,mount,reset,get active(){return !!svd || !!(selected && state?.cpu?.reading)}};
})();
