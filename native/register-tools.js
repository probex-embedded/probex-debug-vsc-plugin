// SPDX-License-Identifier: BSD-3-Clause
"use strict";

// Both layouts are views of the same CPU bank at one stop. Neither opens a
// target connection. The adapter and the archive determine the register set.
window.registerTools=(()=>{
  const sidebar=document.body.classList.contains("native-registers");
  const layouts=["table","compact"];
  const radixNames=["HEX","DEC","BIN"];
  const hex=n=>scalarFormat.hex(undefined,n);
  const bits=n=>BigInt(hex(n)).toString(2).padStart(32,"0").match(/.{4}/g).join(" ");
  const expanded=new Set();
  let selected;
  const collapsed=new Set();
  const pinned=()=>host.getState()?.pins?.[activeTarget.image.machine]??[];
  function pin(name){
    const names=new Set(pinned());
    if(!names.delete(name))names.add(name);
    const state=host.getState()??{};
    host.setState({...state,pins:{...state.pins,[activeTarget.image.machine]:[...names]}});
    matchRegisters();
  }
  function select(name,reveal=false){
    selected=name;
    if(!$("#regRows"))return;
    if(reveal && name && ![...document.querySelectorAll("#regRows [data-register]")].some(b=>b.dataset.register===name)){
      const group=registerBank().group(name);
      [...document.querySelectorAll("#regMode [data-group]")].find(b=>b.dataset.group===group)?.click();
    }
    for(const button of document.querySelectorAll("#regRows [data-register]")){
      button.setAttribute("aria-pressed",button.dataset.register===name);
      if(reveal && button.dataset.register===name)button.scrollIntoView({block:"nearest"});
    }
  }
  let registerFilter="",regMode="gpr",layout="table",radix="HEX",compare=true,scrollTop=0;
  const registerBank=()=>CpuRegisters.forMachine(activeTarget.image.machine);
  const reading=()=>current.running?lastPause:current.registers?current:null;
  const compact=()=>layout==="compact" && radix!=="BIN";
  function reset(){
    selected=undefined;expanded.clear();registerFilter="";regMode="gpr";scrollTop=0;
  }
  function loadPreferences(){
    const prefs=host.getState()?.registers;
    layout=layouts.includes(prefs?.layout)?prefs.layout:sidebar?"compact":"table";
    radix=radixNames.includes(prefs?.radix)?prefs.radix:"HEX";
    compare=!sidebar && (prefs?.compare??true);
  }
  function savePreferences(){
    host.setState({...host.getState(),registers:{layout,radix,compare}});
  }
  function priorStop(c){
    return previous && previous.session===c.session && previous.stop!==c.stop ? previous : null;
  }
  function trapLine(c,group=regMode){
    const trap=c.csr?.trap;
    if(!trap || group!=="csr")return "";
    const {mepc,mtval}=trap;
    const cause=pxText.value(trap,"name");
    const file=mepc.file && mepc.line?mepc.file+":"+mepc.line:mepc.region;
    const label="mepc "+mepc.address+(file?" · "+file:"");
    const value="mtval "+mtval.value+(mtval.region?" · "+mtval.region:"");
    const quote=pxText("陷阱寄存器 #{0} · {1} · mcause {2} · {3} · {4}",c.stop,cause,trap.mcause,label,value);
    const hint=[pxText(trap.hint),pxText("寄存器可能保留先前的中断或异常，停机原因请看调试器。")].filter(Boolean).join(" ");
    return `<div class="csr-summary">
      <span title="${esc(hint)}">${pxText("陷阱记录 ·")} <b>${esc(cause)}</b></span>
      ${mepc.in_elf?`<button class="link" data-action="trap-pc" data-value="${esc(mepc.address)}" title="${pxText("查看当前 ELF 中的 {0}",esc(mepc.instruction))}">${esc(label)} ${icon("ArrowUpRight",12)}</button>`:
        `<span title="${pxText("当前 ELF 没有该地址的指令")}">${esc(label)}</span>`}
      <span title="${esc(pxText.value(mtval,"meaning"))}">${esc(value)}</span>
      <button class="tool" data-action="cite" data-value="${esc(quote)}" title="${pxText("将陷阱寄存器加入调试记录")}" aria-label="${pxText("记录陷阱寄存器")}">${icon("Pin",14)}</button></div>`;
  }


  function render(){
    const c=reading();
    if(!c)return `<section class="pxi li-reg"><div class="pxi-empty" id="cpu-idle">${pxText("尚无停机记录。暂停后可查看 CPU 寄存器。")}</div></section>`;
    loadPreferences();
    const bank=registerBank(),names=Object.keys(c.registers);
    const groups=bank.groups.filter(([id])=>names.some(key=>bank.group(key)===id));
    const prior=priorStop(c);
    if(groups.length>1)groups.push(["all",pxText("全部")]);
    if(prior)groups.push(["diff",pxText("仅变化")]);
    if(!groups.some(([key])=>key===regMode))regMode=groups[0]?.[0]??"all";
    return `<section class="pxi li-reg">
      <header class="pxi-bar">
        <div id="regMode" role="group" aria-label="${pxText("寄存器组")}" class="pxi-segments">
          ${groups.map(([key,label])=>`<button data-group="${key}" aria-pressed="${regMode===key}">${label}</button>`).join("")}
        </div>
        <div id="regBase" class="pxi-segments" role="group" aria-label="${pxText("数值进制")}">
          ${radixNames.map(base=>`<button data-base="${base}" aria-pressed="${base===radix}">${base}</button>`).join("")}
        </div>
        <label class="pxi-search">${icon("Search",14)}<input id="regSearch" type="search" placeholder="${pxText("筛选寄存器")}" title="${pxText("名称、别名、值或位域 (Ctrl+F)")}" aria-label="${pxText("筛选寄存器或别名")}" value="${esc(registerFilter)}"></label>
        <div class="reg-actions">
          <button id="regLayout" title="${pxText("切换紧凑网格和详细列表")}" aria-pressed="${compact()}" aria-label="${pxText("紧凑布局")}">${pxText("紧凑")}</button>
          ${prior?sidebar?`<button id="regCompare" title="${pxText("在底部对比两次停机")}" aria-label="${pxText("查看寄存器变化")}">${icon("GitCompareArrows",14)}<span>${pxText("对比")}</span></button>`:
            `<button id="regCompare" aria-pressed="${compare}" title="${pxText("对照上一次停机 #{0}",esc(prior.stop))}" aria-label="${pxText("对比上次停机")}">${icon("GitCompareArrows",14)}<span>${pxText("对比")}</span></button>`:""}
        </div>
      </header>
      <div class="pxi-scroll" id="regRows"></div></section>`;
  }
  function fmt(n,name){
    if(radix==="DEC" && registerBank().isSingle?.(name)){
      const value=registerBank().floatValue(n);
      return Object.is(value,-0)?"-0":String(value);
    }
    return radix==="BIN"?bits(n):radix==="DEC"?String(n):hex(n);
  }
  function flags(values,old){
    return Object.entries(values).map(([name,value])=>{
      const changed=old && Object.hasOwn(old,name) && old[name]!==value;
      return `<span class="reg-flag${changed?" flag-delta":""}"${changed?` title="${pxText("上次 {0}",esc(old[name]))}"`:""}>${esc(name)}=<strong>${esc(value)}</strong></span>`;
    }).join(" ");
  }
  function record(c,prior,entry){
    const {name,alias,label,n,old,desc,fields,changed}=entry;
    const pair=alias && compact() && registerBank().compactNames?.(name);
    const comparison=compare&&prior;
    const quote=pxText("寄存器 #{0} · {1} = {2} ({3}){4}",c.stop,label,hex(n),registerBank().isSingle?.(name)?registerBank().floatValue(n):n,changed?" · #"+prior.stop+" "+hex(old):"");
    const diff=changed?`<span>${pxText("变化位 XOR {0}",hex(BigInt(hex(n))^BigInt(hex(old))))}</span>`:"";
    const open=expanded.has(name);
    const actions=sidebar?"":`<div class="li-actions">
        <button class="tool" data-action="reg-copy" data-value="${esc(fmt(n,name))}" aria-label="${pxText("复制当前值")}" title="${pxText("复制当前值")}">${icon("Copy",14)}</button>
        <button class="tool" data-action="cite" data-value="${esc(quote)}" title="${pxText("加入调试记录")}" aria-label="${pxText("将 {0} 加入调试记录",esc(name))}">${icon("Pin",14)}</button>
      </div>`;
    const decoded=!sidebar && fields?`<div class="csr-fields">${flags(fields,CpuRegisters.annotations(prior?.csr,name))}</div>`:"";
    const info=desc+(fields?" · "+Object.entries(fields).map(([k,v])=>k+"="+v).join("  "):"");
    const state=sidebar?`aria-pressed="${name===selected}"`:`aria-expanded="${open}"`;
    const fixed=sidebar && entry.itemPinned;
    const hint=sidebar?pxText(" · 点击查看位域与变化，Ctrl+C 复制")+(activeTarget.archived?"":pxText(" · Shift+点击加入调试记录")):"";
    const item=`<div class="pxi-record reg-item${name==="pc"?" reg-pc":""}${changed?" reg-changed":""}">
      <button class="pxi-grid" data-register="${esc(name)}" ${state} title="${esc(quote+" · "+info+hint)}">
        <span class="reg-label">${sidebar?`<span class="reg-pin" data-pin title="${pxText("固定或取消固定寄存器")}">${fixed?"★":"☆"}</span>`:icon("ChevronRight",12)}<span class="reg-name${alias?" has-alias":""}${pair?" numbered":""}">${esc(pair?.[0]??name)}${alias?` <em>${esc(pair?.[1]??alias)}</em>`:""}</span>${name==="pc"&&sidebar&&compact()&&!comparison&&c.location?`<span class="reg-location">${esc(c.location)}</span>`:""}</span>
        <b class="${changed?"pxi-delta":""}">${esc(fmt(n,name))}</b>
        ${comparison?`<span class="reg-old">${old===undefined?"—":esc(fmt(old,name))}</span>`:""}
        <span class="reg-desc" title="${esc(info)}">${esc(info)}</span>
      </button>
      ${compact()||sidebar?"":actions}
    </div>`;
    if(sidebar)return item;
    return item+`<div class="pxi-bits" ${open?"":"hidden"}>
      ${compact()?actions:""}
      <span class="reg-detail-name">${esc(name)} · ${esc(desc)}</span>
      <span>${esc(radix==="DEC"?hex(n):n)}</span><code>${bits(n)}</code>
      ${changed?`<span>${pxText("对照 #{0} · {1}",esc(prior.stop),hex(old))}</span>`:""}${diff}${decoded}</div>`;
  }

  function matchRegisters(){
    const c=reading(),prior=priorStop(c),comparison=compare&&prior;
    const text=registerFilter.trim().toLowerCase();
    const explicit=text.startsWith("$"),query=explicit?text.slice(1):text;
    const entries=[],bank=registerBank();
    const unknown=bank.unknownArgument(query);
    let count=0;
    for(const [name,n] of Object.entries(c.registers)){
      const group=bank.group(name);
      const old=prior && Object.hasOwn(prior.registers,name)?prior.registers[name]:undefined;
      const changed=old!==undefined && old!==n;
      if(changed)count++;
      if(unknown)continue;
      if(regMode==="diff"?!changed:!query&&regMode!=="all"&&regMode!==group)continue;
      const alias=bank.alias(name),desc=bank.description(name)??"";
      const label=[name,...bank.aliases(name)].join(" ");
      const fields=CpuRegisters.annotations(c.csr,name);
      const decoded=!sidebar && fields?Object.entries(fields).map(([k,v])=>k+"="+v).join(" "):"";
      if(query){
        if(explicit){
          if(bank.normalize(query)!==bank.normalize(name))continue;
        }else if(bank.has(bank.normalize(query))?bank.normalize(query)!==name:
          ![label,desc,decoded,hex(n),n,hex(old),old,fmt(n,name)].join(" ").toLowerCase().includes(query))continue;
      }
      entries.push({name,alias,label,n,old,changed,fields,desc,group});
    }
    const diffButton=$('#regMode [data-group="diff"]');
    if(diffButton){
      diffButton.textContent=(sidebar?"Δ ":pxText("仅变化 "))+count;
      diffButton.title=pxText("仅显示变化的寄存器 · {0}",count);
      diffButton.setAttribute("aria-label",diffButton.title);
    }
    const rows=$("#regRows");
    rows.dataset.radix=radix;
    rows.classList.toggle("compact",compact());
    const button=$("#regLayout");
    button.disabled=radix==="BIN";
    button.setAttribute("aria-pressed",compact());
    button.title=button.disabled?pxText("二进制使用单列"):pxText("切换紧凑网格和详细列表");
    const stamp=(current.running || activeTarget.archived?pxText("上次停机"):pxText("当前"))+" #"+c.stop;
    const prev=comparison?pxText("对照 #{0}",prior.stop):"";
    const target=[activeTarget.simulated?pxText("模拟"):null,activeTarget.core,activeTarget.access].filter(Boolean).join(" · ");
    const names=query&&regMode!=="diff"?pxText("全部 · {0}",entries.length):
      [regMode==="gpr"?bank.abi:null,activeTarget.simulated?pxText("模拟"):null,activeTarget.access||activeTarget.core].filter(Boolean).join(" · ");
    const heading=`<div class="pxi-record pxi-sticky"><div class="pxi-grid">
      <span title="${esc(target+"\n"+bank.argumentHint())}">${esc(names)}</span><span>${esc(stamp)}</span>${comparison?`<span>${esc(prev)}</span>`:""}<span class="reg-desc">${pxText("说明")}</span>
    </div></div>`;
    if(!entries.length){
      const message=unknown??(regMode==="diff"&&!count?pxText("与上次停机相比，寄存器没有变化。"):pxText("无符合条件的寄存器"));
      rows.innerHTML=`<div class="pxi-empty">${esc(message)}</div>`;
      return;
    }
    const groups=bank.groups.map(([id,label])=>({id,label,list:entries.filter(r=>r.group===id)})).filter(g=>g.list.length);
    const favorites=sidebar?new Set(pinned()):new Set();
    for(const item of entries)item.itemPinned=favorites.has(item.name);
    const sections=groups.map(g=>{
      g.list.sort((a,b)=>Number(favorites.has(b.name))-Number(favorites.has(a.name)));
      const body=`<div class="reg-bank">${g.list.map(item=>record(c,prior,item)).join("")}</div>`;
      if(groups.length===1)return body;
      return `<details data-bank="${esc(g.id)}" ${query||!collapsed.has(g.id)?"open":""}><summary class="reg-section">${esc(g.label)} <small>${g.list.length}</small></summary>${body}</details>`;
    });
    rows.innerHTML=`${sidebar?"":trapLine(c)}<div class="pxi-regs ${comparison?"pxi-compare":""}">${heading}${sections.join("")}</div>`;
    rows.scrollTop=scrollTop;
  }
  function mount(inspect){
    const rows=$("#regRows");
    rows.onscroll=()=>{if(rows.isConnected)scrollTop=rows.scrollTop};
    $("#regMode").onclick=e=>{
      const button=e.target.closest("[data-group]");
      if(!button || button.disabled)return;
      regMode=button.dataset.group;
      registerFilter=$("#regSearch").value="";
      scrollTop=0;
      for(const b of $("#regMode").querySelectorAll("button"))b.setAttribute("aria-pressed",b===button);
      matchRegisters();
    };
    $("#regSearch").oninput=e=>{registerFilter=e.target.value;scrollTop=0;matchRegisters()};
    $("#regSearch").onkeydown=e=>{
      if(e.key==="Enter")$('#regRows [data-register]')?.focus();
    };
    $("#regBase").onclick=e=>{
      const button=e.target.closest("[data-base]");
      if(!button)return;
      radix=button.dataset.base;
      for(const b of e.currentTarget.querySelectorAll("button"))b.setAttribute("aria-pressed",b===button);
      savePreferences();matchRegisters();
    };
    $("#regLayout").onclick=()=>{
      layout=compact()?"table":"compact";
      scrollTop=0;
      savePreferences();matchRegisters();
    };
    if($("#regCompare"))$("#regCompare").onclick=e=>{
      if(sidebar)return inspect();
      compare=!compare;
      e.currentTarget.setAttribute("aria-pressed",compare);
      savePreferences();matchRegisters();
    };
    rows.onclick=e=>{
      const heading=e.target.closest("summary");
      if(heading){
        const group=heading.parentElement;
        if(group.open)collapsed.add(group.dataset.bank);else collapsed.delete(group.dataset.bank);
        return;
      }
      const button=e.target.closest("[data-register]");
      if(!button)return;
      const name=button.dataset.register;
      if(sidebar && (e.altKey || e.target.closest("[data-pin]")))return pin(name);
      if(sidebar && e.shiftKey && !activeTarget.archived){
        const c=reading();
        host.postMessage({type:"evidence",generation:c.session,stop:c.stop,
          text:pxText("寄存器 #{0} · {1} = {2} ({3}){4}",c.stop,name,hex(c.registers[name]),c.registers[name],"")});
        return;
      }
      if(sidebar)return inspect(name);
      if(!expanded.delete(name))expanded.add(name);
      const detail=button.parentElement.nextElementSibling;
      detail.hidden=!expanded.has(name);
      button.setAttribute("aria-expanded",!detail.hidden);
      if(!detail.hidden)detail.scrollIntoView({block:"nearest"});
    };
    matchRegisters();
  }
  return {render,mount,reset,select,trapLine};
})();
