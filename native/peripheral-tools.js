// SPDX-License-Identifier: BSD-3-Clause
"use strict";
window.peripheralTools=(()=>{
  const address=n=>n==null?"—":assistant.address(n);
  const clock=t=>new Date(t).toTimeString().slice(0,8)+"."+String(t%1000).padStart(3,"0");
  let key,focusField,activated;

  // Never substitute a reset value for a reading. A bus-wide description
  // describes individual wires and does not imply whole-register choices.
  function bitStrip(r,item){
    if(!Number.isInteger(r.size)||r.size<1||r.size>32)return "";
    return `<div class="svd-bits" aria-label="${pxText("寄存器位图")}">${Array.from({length:r.size},(_,i)=>{
      const bit=r.size-1-i;
      const field=r.fields?.findIndex(f=>bit>=f.lsb&&bit<=f.msb)??-1;
      const owner=r.fields?.[field];
      const title=owner?[owner.name+" ["+owner.bits+"]",SvdDisplay.access(owner.access),owner.description].filter(Boolean).join(" · "):pxText("位 {0}",bit);
      const value=item?(item.value>>>bit)&1:"–";
      const delta=item?.previous!=null&&((item.previous^item.value)>>>bit&1);
      const action=owner?`role="button" tabindex="${bit===owner.msb?0:-1}" aria-label="${esc(title)}"`:"";
      return `<span data-field="${field}" ${action} title="${esc(title)}" class="${delta?"changed":value===1?"one":""}"><small>${bit}</small>${value}</span>`;
    }).join("")}</div>`;
  }
  function prose(text,id){
    if(!text)return "";
    const lines=text.split("\n");
    if(lines.length<=3 && text.length<=200)return `<div class="svd-prose">${esc(text)}</div>`;
    const preview=lines.slice(0,3).join("\n").slice(0,200).trimEnd();
    return `<details class="svd-long" id="svd-doc-${id}">
      <summary><span class="svd-prose">${esc(preview)}…</span>
        <span class="svd-more">${pxText("展开全文")}</span><span class="svd-less">${pxText("收起")}</span></summary>
      <div class="svd-prose">${esc(text)}</div></details>`;
  }
  function choices(values,observed,i){
    if(!values?.length)return "";
    const current=SvdDisplay.forReading(values,observed?.value);
    const groups=[];
    for(const usage of ["read-write","read","write"]){
      const list=values.filter(v=>(["read","write"].includes(v.usage)?v.usage:"read-write")===usage);
      if(!list.length)continue;
      const title=usage==="read"?pxText("读取含义（{0}）",list.length):usage==="write"?pxText("写入含义（{0}）",list.length):pxText("取值含义（{0}）",list.length);
      const rows=list.map(v=>{
        const text=v.description;
        const code=v.isDefault?pxText("默认"):v.rawValue??v.value;
        return `<div class="svd-option" aria-current="${v===current}">
          <code>${esc(code)}</code><div><strong>${esc(v.name)}</strong>${text && text!==v.name?`<span class="svd-prose">${esc(text)}</span>`:""}</div></div>`;
      }).join("");
      if(list.length<=3 && list.every(v=>v.name.length+(v.description?.length??0)<=24)){
        const caption=usage==="read-write"?"":`<span class="svd-usage">${usage==="read"?pxText("读取时"):pxText("写入时")}</span>`;
        groups.push(`<div class="svd-compact" aria-label="${title}">${caption}${rows}</div>`);
      }else groups.push(`<details id="svd-options-${i}-${usage}" class="svd-options" ${list.length<=4?"open":""}>
        <summary>${title}</summary>${rows}</details>`);
    }
    return groups.join("");
  }
  function badge(access){
    const label=SvdDisplay.access(access);
    return `<span class="svd-access" title="${esc(label)}" aria-label="${esc(label)}">${esc(access)}</span>`;
  }
  function fieldRow(f,i,item){
    const observed=item?.fields?.[i],width=f.msb-f.lsb+1;
    const number=n=>InsightMemory.formatFieldRawValue(n,width);
    const label=observed && SvdDisplay.label(f,observed);
    const old=item?.previous==null?undefined:(item.previous>>>f.lsb)%(2**width);
    const changed=old!=null && observed && old!==observed.value;
    // Inferred options are already present in the vendor description.
    const description=f.description,values=f.enumeratedValues?.filter(v=>!v.inferred);
    const doc=prose(description,i)+choices(values,observed,i);
    return `<div class="svd-field" id="svd-field-${i}" tabindex="-1" data-field="${i}">
      <code>[${esc(f.bits)}]</code><strong>${esc(f.name)}</strong>
      <div class="svd-reading"><b class="${changed?"delta":""}">${observed?esc(number(observed.value)):"—"}</b>
        ${label?`<span title="${esc(label)}">${esc(label)}</span>`:""}
        ${changed?`<small>${pxText("上次 {0}",esc(number(old)))}</small>`:""}</div>
      ${badge(f.access)}
      <div class="svd-doc">${doc||`<span class="svd-empty">${pxText("SVD 未提供位域说明")}</span>`}</div>
    </div>`;
  }
  function render(packet){
    const {register:r,reading:item,simulated,generation,version}=packet;
    const identity=[generation,version,r.id].join("/");
    if(key!==identity){key=identity;focusField=undefined}
    const previous=item?.previous;
    const changed=previous!=null && previous!==item.value;
    const age=item?(item.phase==="paused"?pxText("停机 #{0}",item.stop):pxText("运行时读取"))+" · "+clock(item.time):pxText("尚未读取");
    const reason=r.blockedKey && !simulated?pxText(r.blockedKey):"";
    const description=simulated?pxText(item?.description??""):r.description;
    return `<section id="svd-detail"><header>
      <b>${esc(item?.name??r.name)}</b><code>${address(r.address)}</code>
      <strong>${address(item?.value)}</strong><span>${esc(age)}</span>
      ${previous!=null?`<code>${pxText("上次 {0}",address(previous))}</code>`:""}
      ${changed?`<code class="delta">${pxText("变化位 XOR {0}",address((previous^item.value)>>>0))}</code>`:""}
      <div class="actions">
      ${item?`<button class="tool" data-action="reg-copy" data-value="${address(item.value)}" title="${pxText("复制当前值")}" aria-label="${pxText("复制当前值")}">${icon("Copy",14)}</button>
      <button class="tool" data-svd="cite" title="${pxText("将读数加入调试记录")}" aria-label="${pxText("将读数加入调试记录")}">${icon("Pin",14)}</button>`:""}
      <button class="tool" data-close-detail title="${pxText("关闭位域与对比")}" aria-label="${pxText("关闭位域与对比")}">${icon("X",14)}</button></div>
      </header>
      <div id="svd-data">
        <div class="svd-intro"><div class="svd-summary">${prose(description,"reg")||`<span class="svd-empty">${pxText("SVD 未提供寄存器说明")}</span>`}</div>
          <div class="svd-meta">${r.size}${pxText(" 位")} · ${badge(r.access)}${r.reset!=null?" · "+pxText("复位值 {0}",address(r.reset)):""}${reason?` · <span class="delta">${esc(reason)}</span>`:""}</div></div>
        ${bitStrip(r,item)}
        ${r.fields?.length?`<div class="svd-head"><span>${pxText("位")}</span><span>${pxText("位域")}</span><span>${pxText("当前值")}</span><span>${pxText("访问")}</span><span>${pxText("位域说明")}</span></div>
        ${r.fields.map((f,i)=>fieldRow(f,i,item)).join("")}`:`<span class="svd-empty">${pxText("SVD 未定义位域")}</span>`}</div></section>`;
  }
  function mount(packet,close){
    const {register:r,version,generation}=packet;
    const root=$("#svd-detail");
    root.querySelector("[data-close-detail]").onclick=close;
    const pin=root.querySelector('[data-svd="cite"]');
    if(pin)pin.onclick=()=>host.postMessage({type:"citePeripheral",id:r.id,version,generation});
    const mark=(field,cls)=>root.querySelectorAll("[data-field]").forEach(el=>el.classList.toggle(cls,+el.dataset.field===field));
    function select(index,jump){
      focusField=index;
      mark(index,"selected");
      if(jump){
        const el=root.querySelector("#svd-field-"+index);
        el?.scrollIntoView({block:"nearest"});
      }
    }
    if(packet.activate && activated!==packet){
      activated=packet;
      select(packet.fieldIndex,packet.fieldIndex!=null);
    }else select(focusField,false);
    root.onpointerover=e=>{
      const el=e.target.closest("[data-field]");
      if(el && !el.contains(e.relatedTarget))mark(+el.dataset.field<0?undefined:+el.dataset.field,"related");
    };
    root.onpointerout=e=>{
      const el=e.target.closest("[data-field]");
      if(el && !el.contains(e.relatedTarget))mark(undefined,"related");
    };
    root.onclick=e=>{
      const el=e.target.closest("[data-field]");
      if(el && +el.dataset.field>=0){
        const changed=+el.dataset.field!==focusField;
        select(+el.dataset.field,el.getAttribute("role")==="button");
        if(changed)host.postMessage({type:"selectedPeripheralField",generation,version,id:r.id,fieldIndex:focusField});
      }
    };
    root.onkeydown=e=>{
      if((e.key==="Enter" || e.key===" ") && e.target.matches(".svd-bits [role=button]")){
        e.preventDefault();
        e.target.click();
        root.querySelector("#svd-field-"+focusField)?.focus({preventScroll:true});
      }
    };
  }
  function reset(){key=activated=focusField=undefined}
  return {render,mount,reset};
})();
