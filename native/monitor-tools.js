// SPDX-License-Identifier: BSD-3-Clause
"use strict";
window.monitorTools=(()=>{
  const btn=(action,glyph,text,hint=text,cls="")=>`<button type="button" data-watch="${action}" title="${hint}" aria-label="${hint}" class="${cls}">${icon(glyph,14)}${text}</button>`;
  const action=key=>document.querySelector('[data-watch="'+key+'"]');
  const format=x=>x==null?"—":String(x);
  let mode,filter,asHex,onlyChanges;
  function reset(){
    mode="live";filter="";asHex=false;onlyChanges=undefined;
  }
  reset();
  const stop=()=>current.running?lastPause:current;
  const prior=c=>previous && previous.session===c.session && previous.stop!==c.stop?previous:null;
  const source=()=>(activeTarget.archived || mode==="stop" && stop())?"stop":"live";
  const changedOnly=()=>onlyChanges??!activeTarget.archived;
  function sourcePicker(value){
    if(activeTarget.archived || !stop())return "";
    return `<div class="pxi-segments mw-source" role="group" aria-label="${pxText("变量监测")}">
      <button data-mode="live" aria-pressed="${value==="live"}">${pxText("实时变量")}</button>
      <button data-mode="stop" aria-pressed="${value==="stop"}">${pxText("停机对比")}</button></div>`;
  }
  function render(tab,data){
    if(source()==="live")return live(data);
    const c=stop(), before=prior(c);
    if(!before && !activeTarget.archived)return `<section class="mw mw-stop">
      <div class="mw-bar">${sourcePicker("stop")}</div>
      <div class="empty"><span>${pxText("已记录停机 #{0}。再次停机后可对比全局变量的变化。",esc(c.stop))}</span>
      ${btn("debug","Debug",pxText("打开运行和调试"),pxText("在 VS Code 的变量视图中查看当前值"))}</div></section>`;
    return `<section class="mw mw-stop">
      <div class="mw-bar">${sourcePicker("stop")}
        <label class="pxi-search">${icon("Search",14)}<input id="varSearch" type="search" placeholder="${pxText("变量、类型或地址")}" aria-label="${pxText("筛选停机变量")}" value="${esc(filter)}"></label>
        <button id="varBase" title="${pxText("切换进制")}">${asHex?"HEX":"DEC"}</button>
        ${before?`<button id="varChanges" aria-pressed="${changedOnly()}">${pxText("仅变化")}</button>`:""}
      </div>
      <div class="mw-rows"><table><thead><tr><th>${pxText("全局变量")}</th><th>${before?(current.running?pxText("上次停机"):pxText("当前"))+" #"+esc(c.stop):pxText("值")}</th>
        ${before?`<th>${pxText("对照 #{0}",esc(before.stop))}</th>`:""}<th>${pxText("类型")}</th><th>${pxText("地址")}</th><th></th></tr></thead>
        <tbody id="varRows"></tbody></table><div id="varEmpty" hidden></div></div></section>`;
  }
  function stoppedRows(data){
    const c=stop(), before=prior(c);
    const types=new Map([...data.variables,...data.sampleVariables,...(data.watch?.variables??[])].map(v=>[v.name,v]));
    const query=filter.trim().toLowerCase(), rows=[];
    let changes=0;
    for(const [name,n] of Object.entries(c.variables)){
      const v=types.get(name);
      const old=before && Object.hasOwn(before.variables,name)?before.variables[name]:undefined;
      const changed=old!==undefined && !Object.is(old,n);
      if(changed)changes++;
      if(before && changedOnly() && !changed)continue;
      const address=assistant.address(v?.address);
      const type=v?.typeName||v?.type;
      const value=scalarFormat.valueText(v,n,asHex);
      const last=old===undefined?"—":scalarFormat.valueText(v,old,asHex);
      if(query && ![name,address,type,value,last].join(" ").toLowerCase().includes(query))continue;
      const text=pxText("变量 #{0} · {1} = {2}{3}{4}",c.stop,name,value,address?" @ "+address:"",changed?" · #"+before.stop+" "+last:"");
      rows.push(`<tr data-variable="${esc(name)}">
        <td title="${esc(name)}">${esc(name)}</td>
        <td class="mw-value${changed?" changed":""}" title="${esc(scalarFormat.valueText(v,n,!asHex))}">${esc(value)}</td>
        ${before?`<td>${esc(last)}</td>`:""}<td>${esc(type||"—")}</td><td>${esc(address||"—")}</td>
        <td>${activeTarget.archived?"":`${v && !v.haltOnly?btn("scope","Activity","",pxText("添加到示波器")):""}
          ${address?btn("memory","MemoryStick","",pxText("在内存中查看")):""}
          <button data-action="cite" data-value="${esc(text)}" title="${pxText("记录此变量")}" aria-label="${pxText("记录此变量")}">${icon("Pin",14)}</button>`}</td>
        </tr>`);
    }
    if(before)$("#varChanges").textContent=pxText("仅变化 {0}",changes);
    $("#varRows").innerHTML=rows.join("");
    $("#varEmpty").hidden=!!rows.length;
    $("#varEmpty").textContent=!Object.keys(c.variables).length?pxText("本次停机没有可用的全局变量"):
      before && changedOnly() && !changes?pxText("与上次停机相比，变量没有变化。"):pxText("没有匹配的全局变量");
  }
  function live(data){
    const {watch:w}=data;
    if(!w.variables.length)return `<div class="mw">${stop()?`<div class="mw-bar">${sourcePicker("live")}</div>`:""}<div class="empty">
        ${btn("choose","Plus",pxText("添加实时变量"),pxText("添加实时变量"),"primary")}
        <span>${pxText("选择全局变量、数组元素或结构体成员。开始刷新后，在运行中观察数值变化。")}</span></div></div>`;
    return `<section class="mw">
      <div class="mw-bar">${sourcePicker("live")}${btn("once","RefreshCw",pxText("读取一次"))}${btn("start","Radio",pxText("开始刷新"),pxText("按设定间隔读取内存，保持处理器运行"))}${btn("stop","CircleStop",pxText("停止刷新"))}
        <select id="mw-rate" aria-label="${pxText("刷新间隔")}" title="${pxText("刷新间隔")}">${[100,250,500,1000,2000].map(v=>`<option value="${v}" ${w.interval===v?"selected":""}>${v>=1000?v/1e3+" s":v+" ms"}</option>`).join("")}</select>
        ${btn("choose","Settings2",pxText("选择变量"))}${btn("reset","RotateCcw","",pxText("重置最小值、最大值和变化次数"))}
        <span id="mw-meta"></span>
      </div>
      <div id="mw-error" role="alert" hidden></div>
      <div class="mw-rows"><table><thead><tr><th>${pxText("名称")}</th><th>${pxText("最近读数")}</th><th>${pxText("最小值")}</th><th>${pxText("最大值")}</th><th title="${pxText("相邻两次读取的值不同时记一次")}">${pxText("变化次数")}</th><th>${pxText("类型")}</th><th>${pxText("地址")}</th><th></th></tr></thead>
      <tbody>${w.variables.map((v,i)=>`<tr data-watch-index="${i}">
        <td title="${esc(v.name)}">${esc(v.name)}</td><td class="mw-value">—</td><td>—</td><td>—</td><td>—</td>
        <td title="${esc(v.typeName)}">${esc(v.type)}</td><td>${assistant.address(v.address)}</td>
        <td>${btn("scope","Activity","",pxText("添加到示波器"))}${btn("memory","MemoryStick","",pxText("在内存中查看"))}${btn("cite","Pin","",pxText("记录此读数"))}</td></tr>`).join("")}</tbody></table></div>
    </section>`;
  }
  const clock=t=>new Date(t).toTimeString().slice(0,8)+"."+String(t%1000).padStart(3,"0");
  function update(data){
    const root=$("#panel-content .mw");
    if(!root)return;
    if(root.key!==keyOf(data)){renderPanel();return}
    if(root.classList.contains("mw-stop"))return;
    const {watch:w}=data;
    if(!w.variables.length)return;
    const paused=session.scene.phase==="paused",hasLive=w.variables.some(v=>!v.haltOnly);
    action("once").disabled=w.active||!paused&&!hasLive;
    action("start").hidden=w.active;
    action("stop").hidden=!w.active;
    action("start").disabled=paused||!hasLive;
    action("start").title=paused?pxText("暂停时可读取一次，继续运行后可定时刷新"):pxText("按设定间隔读取内存，保持处理器运行");
    action("reset").disabled=!w.rows.length;
    $("#mw-rate").disabled=w.active;
    $("#mw-meta").textContent=w.time?(w.valid===false?pxText("上次有效值 · "):"")+(w.active?pxText("刷新中"):w.phase==="paused"?pxText("暂停时读取"):pxText("上次读取"))+" · "+clock(w.time)+" · "+w.count+pxText(" 次"):pxText("未读取");
    $("#mw-meta").title=w.period!=null?pxText("最近两次读取间隔 {0} ms",w.period):"";
    $("#mw-error").hidden=!w.error;
    $("#mw-error").textContent=pxText.value(w,"error")??"";
    for(const [i,tr] of [...root.querySelectorAll("tbody tr")].entries()){
      const row=w.rows[i],v=w.variables[i];
      tr.querySelector('[data-watch="cite"]').disabled=!row||!!row.unavailable;
      tr.querySelector('[data-watch="scope"]').disabled=!!v.haltOnly;
      if(v.haltOnly)tr.querySelector('[data-watch="scope"]').title=pxText("可缓存 RAM 无法用于运行中的波形采集");
      if(!row || row.unavailable){
        tr.cells[1].textContent=v.haltOnly?(paused?pxText("待读取"):pxText("仅暂停时可读")):"—";
        tr.cells[1].classList.remove("changed");
        tr.cells[1].title=v.haltOnly?pxText("可缓存 RAM · 暂停后点击读取一次"):"";
        for(let j=2;j<=4;j++)tr.cells[j].textContent="—";
        continue;
      }
      tr.cells[1].title=row.hex+(row.coherence==="unknown"?" · "+pxText("此区域可能使用数据缓存。总线值可能与 CPU 当前看到的值不同。"):"")+(row.window?pxText(" · 采样窗口 #{0} 最后一点",row.window):row.access==="progbuf"?" · CPU":row.access==="mem-ap"?" · MEM-AP":" · SBA");
      tr.cells[1].classList.toggle("changed",row.changed);
      for(const [j,value] of [row.text,row.min,row.max,row.changes].entries()){
        const text=format(value);
        if(tr.cells[j+1].textContent!==text)tr.cells[j+1].textContent=text;
      }
    }
  }
  function keyOf(data){
    const c=stop();
    return source()==="stop"?JSON.stringify([c.stop,current.running,c.variables,prior(c)?.stop]):
      JSON.stringify([!!c,data.watch.variables.map(v=>[v.name,v.address])]);
  }
  function mount(data){
    const root=$("#panel-content .mw");
    root.key=keyOf(data);
    if($("#varRows")){
      const refresh=()=>stoppedRows(state.instruments);
      $("#varSearch").oninput=e=>{filter=e.target.value;refresh()};
      $("#varBase").onclick=e=>{asHex=!asHex;e.currentTarget.textContent=asHex?"HEX":"DEC";refresh()};
      if($("#varChanges"))$("#varChanges").onclick=e=>{
        onlyChanges=!changedOnly();
        e.currentTarget.setAttribute("aria-pressed",onlyChanges);
        refresh();
      };
      root.onkeydown=e=>{
        if((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==="f"){
          e.preventDefault();$("#varSearch").focus();$("#varSearch").select();
        }
      };
      refresh();
    }
    const intervalPicker=$("#mw-rate");
    if(intervalPicker)intervalPicker.onchange=()=>window.sendLive({type:"watchInterval",interval:Number(intervalPicker.value)});
    root.onclick=e=>{
      const picker=e.target.closest("[data-mode]");
      if(picker){
        mode=picker.dataset.mode;
        renderPanel();
        $('.mw [data-mode="'+mode+'"]')?.focus();
        return;
      }
      const el=e.target.closest("[data-watch]");
      if(!el)return;
      const variable=el.closest("[data-variable]");
      if(variable)return window.sendLive({type:el.dataset.watch==="scope"?"plotWatch":"viewWatch",name:variable.dataset.variable});
      const w=state.instruments.watch;
      const i=Number(el.closest("tr")?.dataset.watchIndex);
      const row=w.rows[i],v=w.variables[i];
      const interval=Number($("#mw-rate")?.value);
      switch(el.dataset.watch){
        case "debug":return host.postMessage({type:"nativeDebug"});
        case "choose":return window.sendLive({type:"chooseWatch"});
        case "once":return window.sendLive({type:"watchOnce",interval});
        case "start":return window.sendLive({type:"watchStart",interval});
        case "stop":return window.sendLive({type:"watchStop"});
        case "reset":return window.sendLive({type:"watchReset"});
        case "scope":return window.sendLive({type:"plotWatch",name:v.name});
        case "memory":return window.sendLive({type:"viewWatch",name:v.name});
        case "cite":if(row)return window.citeLive(pxText("实时变量 · {0} · {1} = {2} · {3} @ {4} · 范围 {5}…{6} · 变化 {7} 次",clock(w.time),v.name,row.text,v.type,assistant.address(v.address),format(row.min),format(row.max),row.changes));
      }
    };
    update(data);
  }
  return {render,mount,update,reset,select:value=>{mode=value}};
})();
