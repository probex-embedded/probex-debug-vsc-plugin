// SPDX-License-Identifier: BSD-3-Clause
"use strict";
window.rtosTools=(()=>{
  const clock=t=>new Date(t).toTimeString().slice(0,8)+"."+String(t%1000).padStart(3,"0");
  const address=n=>Number.isInteger(n)?assistant.address(n):"—";
  const memory=(n,title)=>n?`<button class="task-address" data-ram="${n}" title="${pxText("在内存中查看{0}",title)}">${address(n)}</button>`:"—";
  const jump=(pc,label,title)=>`<button class="task-link" data-instruction="${pc}" title="${esc(title)}">${esc(label)}${icon("ArrowUpRight",11)}</button>`;
  const nameOf=f=>f?.file?.split(/[\\/]/).at(-1);
  const position=f=>f?.file && f.line?nameOf(f)+":"+f.line:"";
  const unit=TaskView.noun;
  const pin=(i,name)=>`<button data-pin="${i}" aria-label="${pxText("引用 {0}",esc(name))}" title="${pxText("加入调试记录")}">${icon("Pin",14)}</button>`;
  const rowState=(value,cls)=>`<span class="task-state ${cls}">${esc(value)}</span>`;
  const label=(t,os)=>t.source==="hart"?pxText("CPU 当前现场"):t.source==="saved"?pxText("保存的现场"):t.state==="Interrupted"?pxText("中断前的{0}",unit(os)):pxText("{0}信息",unit(os));
  const spText=t=>t.sp!=null?"SP":t.savedSp!=null?pxText("保存的 SP"):"SP";
  let selected,mode="tasks",query="",sort="",reverse=false,follow=true,lastRequested;
  function reset(){
    selected=lastRequested=undefined;mode="tasks";query=sort="";reverse=false;
  }
  function render(){
    return `<section id="rtos" aria-label="RTOS Awareness">
      <div class="tasks-bar">
        <strong></strong><button id="task-read"></button>
        <div id="task-tabs" class="pxi-segments" role="group" aria-label="${pxText("内核信息")}"></div>
        <span id="task-stats"></span>
        <button id="task-follow" title="${pxText("RTOS 面板可见时随停机刷新，运行中只手动读取。")}">${pxText("{0} 停机更新",icon("Crosshair",13))}</button>
        <label id="task-search" class="pxi-search">${icon("Search",13)}<input id="task-filter" type="search" aria-label="${pxText("筛选 RTOS 数据")}" placeholder="${pxText("名称 / 地址")}" value="${esc(query)}"></label>
      </div>
      <div id="task-note" role="status" hidden></div>
      <div class="task-content"><div class="tasks-body"></div><aside class="task-extra" hidden></aside></div>
    </section>`;
  }
  function details(t,os){
    const s=TaskView.stack(t);
    const info=[
      ["TCB",memory(t.tcb,pxText("{0}控制块",unit(os)))],[pxText("栈底"),memory(t.stackBase,pxText("栈底"))],
      ...(t.pc!=null?[["PC",address(t.pc)]]:[]),
      ...(t.sp!=null?[["SP",memory(t.sp,pxText("栈指针"))]]:[]),
      ...(t.savedSp!=null?[[pxText("保存的 SP"),memory(t.savedSp,pxText("保存的栈帧"))]]:[]),
      ...(t.stackUsed==null?[]:[[pxText("当前已用"),t.stackUsed+" B"]]),
      ...(t.estimatedPeak==null?[]:[[pxText("估算峰值"),t.estimatedPeak+" B"]]),
      ...(s.size?[[pxText("栈容量"),s.size+" B"]]:[])
    ];
    const objects=(os.objects??[]).filter(o=>o.ownerTcb===t.tcb || o.waitingTcbs?.includes(t.tcb));
    const frameList=(t.frames??[]).map((f,i)=>{
      const text=position(f)||address(f.address);
      const tooltip=[f.name,address(f.address),position(f),f.sp!=null?"SP "+address(f.sp):null].filter(Boolean).join(" · ");
      return `<button class="task-frame" data-instruction="${f.address}" title="${esc(tooltip)}">
        <small>#${i}</small><b>${esc(f.name||address(f.address))}</b><span>${esc(text)}</span>${icon("ArrowUpRight",11)}</button>`;
    });
    return `<header><strong>${esc(t.name)}</strong><small>${label(t,os)}</small>
      <button data-close aria-label="${pxText("收起{0}详情",unit(os))}">${icon("X",14)}</button></header>
      ${s.warning?`<div class="task-alert">${esc(s.warning)}</div>`:""}
      <div class="task-frames">${frameList.join("")}</div>
      <div class="task-properties">${info.map(([key,val])=>`<span>${key} ${val}</span>`).join("")}</div>
      ${objects.map(o=>`<button class="task-link" data-object="${o.address}">${o.ownerTcb===t.tcb?pxText("持有"):pxText("等待")} · ${esc(o.name)}${icon("ArrowUpRight",11)}</button>`).join("")}`;
  }
  function stack(t){
    const s=TaskView.stack(t);
    const title=[s.text,s.peak && t.stackUsed!=null?pxText("当前已用 {0} B",t.stackUsed):null,s.warning,s.peak?pxText("按填充值估算，可能低于实际峰值"):""].filter(Boolean).join(" · ");
    if(!s.size)return "—";
    if(s.percentage==null)return `<span class="stack-size">${s.size} B</span>`;
    return `<div class="stack-meter${s.warning?" warning":s.percentage>=75?" attention":""}" title="${esc(title)}">
      <span>${s.peak?"≈ ":""}${s.used}<small> / ${s.size} B</small></span><span>${s.percentage}%</span>
      <meter min="0" max="100" value="${Math.min(100,Math.max(0,s.percentage))}" aria-label="${esc(s.text)}"></meter>
      </div>`;
  }
  function taskRow(t,i,os){
    const active=t.tcb===os.current;
    const frame=t.frames?.[0];
    const where=frame?.name||address(t.pc);
    const status=t.state==="Blocked"&&t.blockReason?t.blockReason:"";
    const source=[label(t,os),address(t.pc),position(frame)].filter(Boolean).join(" · ");
    const reason=status?`<small title="${pxText("等待 {0}",esc(status))}">${esc(status)}</small>`:"";
    return `<tr data-task="${i}" data-tcb="${t.tcb}" class="${active?"active":""}${selected===t.tcb?" selected":""}">
      <td class="task-name"><button data-expand="${t.tcb}" aria-expanded="${selected===t.tcb}" title="${esc(t.name)} · ${address(t.tcb)}">
        ${icon(selected===t.tcb?"ChevronDown":"ChevronRight",13)}<span>${esc(t.name)}</span>
        ${t.stackAlert?icon("TriangleAlert",13):""}</button></td>
      <td class="task-status">${rowState(TaskView.state(t),t.state)}${reason}</td>
      <td class="priority">${esc(t.priority)}</td>
      ${os.phase==="paused"?`<td class="task-where">${t.pc!=null?jump(t.pc,where,source):"—"}</td>`:""}
      ${os.tasks.some(a=>a.stackSize)?`<td>${stack(t)}</td>`:""}
      <td title="${spText(t)} · ${label(t,os)}">${memory(t.sp??t.savedSp,spText(t))}</td>
      <td>${memory(t.tcb,pxText("{0}控制块",unit(os)))}</td>
      ${os.phase!=="paused"?`<td>${memory(t.stackBase,pxText("栈底"))}</td>`:""}
      <td class="task-pin">${pin(i,t.name)}</td></tr>`;
  }
  function taskRef(os,addr){
    const t=os.tasks.find(v=>v.tcb===addr);
    return t?`<button class="task-link" data-ref="${addr}" title="${pxText("查看{0} · {1}",unit(os),address(addr))}">${esc(t.name)}${icon("ArrowUpRight",11)}</button>`:"—";
  }
  function objectRow(o,i,os){
    const waiters=o.waitingTcbs?.map(a=>taskRef(os,a)).join(" ")||"—";
    return `<tr><td>${esc(o.name)}</td><td>${esc(TaskView.kind(o))}</td>
      <td>${TaskView.count(o)}</td><td>${taskRef(os,o.ownerTcb)}</td><td>${waiters}</td>
      <td>${memory(o.address,pxText("同步对象"))}</td><td class="task-pin">${pin(i,o.name)}</td></tr>`;
  }
  function timerRow(t,i){
    return `<tr><td>${esc(t.name)}</td>
      <td>${rowState(t.active?pxText("活动"):pxText("停止"),t.active?"Running":"Suspended")}</td>
      <td>${t.autoReload?pxText("周期"):pxText("单次")}</td><td>${t.periodTicks??"—"}</td><td>${t.active?(t.remainingTicks??"—"):"—"}</td>
      <td>${t.canNavigate?jump(t.callbackAddress,t.callbackName,pxText("定位回调 · {0}",address(t.callbackAddress))):esc(t.callbackName)}</td>
      <td>${memory(t.address,pxText("定时器"))}</td><td class="task-pin">${pin(i,t.name)}</td></tr>`;
  }

  function table(os){
    const body=$("#rtos .tasks-body"),side=$("#rtos .task-extra");
    const task=mode==="tasks" && os.tasks?.find(t=>t.tcb===selected);
    side.hidden=!task;
    side.innerHTML=task?details(task,os):"";
    if(!os.tasks){
      body.innerHTML=`<div class="idle">${os.unavailable?esc(pxText.value(os,"unavailable")):os.reading?pxText("正在读取内核数据…"):
        os.error?"":session.scene.phase==="paused"?pxText("读取内核数据后可查看{0}和调度状态",unit(os)):pxText("点击“读取”查看{0}和调度状态",unit(os))}</div>`;
      return;
    }
    const estimated=os.tasks.filter(t=>t.estimatedPeak!=null).length;
    const usage=estimated===os.tasks.length?pxText("估算峰值 / 栈容量"):estimated?pxText("栈用量 / 容量"):pxText("当前栈用量 / 容量");
    const fields=mode==="objects"?[pxText("名称"),pxText("类型"),pxText("计数 / 标志"),pxText("持有者"),pxText("等待者"),pxText("地址")]:
      mode==="timers"?[pxText("名称"),pxText("状态"),pxText("模式"),pxText("设定 Tick"),pxText("剩余 Tick"),pxText("回调函数"),pxText("地址")]:
      [["name",pxText("{0}名",unit(os))],["state",pxText("状态")],["priority",pxText("优先级")],...(os.phase==="paused"?[pxText("当前位置")]:[]),
       ...(os.tasks.some(t=>t.stackSize)?[["stack",usage]]:[]),os.phase==="paused"?"SP":pxText("保存的 SP"),"TCB",...(os.phase!=="paused"?[pxText("栈底")]:[])];
    const header=fields.map(item=>{
      if(typeof item==="string")return `<th>${item}</th>`;
      const [key,name]=item;
      return `<th aria-sort="${sort===key?(reverse?"descending":"ascending"):"none"}"><button data-sort="${key}" title="${pxText("按{0}排序",name)}">${name}${sort===key?icon(reverse?"ArrowDown":"ArrowUp",11):""}</button></th>`;
    }).join("");
    const match=query.trim().toLowerCase();
    const rows=os[mode].map((v,i)=>({v,i})).filter(({v})=>{
      if(!match)return true;
      const words=mode==="tasks"?[v.name,TaskView.state(v),address(v.tcb),address(v.pc),address(v.sp??v.savedSp),v.blockReason,v.frames?.[0]?.name,
        TaskView.stack(v).warning,...(os.objects??[]).filter(o=>o.ownerTcb===v.tcb || o.waitingTcbs?.includes(v.tcb))
          .map(o=>TaskView.objectSummary(o,os))]:
        mode==="objects"?[TaskView.objectSummary(v,os)]:[TaskView.timerSummary(v),address(v.address)];
      return words.join(" ").toLowerCase().includes(match);
    });
    if(mode==="tasks"){
      const currentFirst=TaskView.currentFirst(os);
      const key=t=>sort==="stack"?TaskView.stack(t).percentage??-1:t[sort];
      rows.sort(({v:a},{v:b})=>{
        if(!sort)return currentFirst(a,b);
        const order=typeof key(a)==="string"?key(a).localeCompare(key(b)):key(a)-key(b);
        return reverse?-order:order;
      });
    }
    const view={tasks:taskRow,objects:objectRow,timers:timerRow}[mode];
    body.innerHTML=`<table data-table="${mode}" aria-label="${TaskView.pages(os)[mode]}"><thead><tr>${header}<th></th></tr></thead>
      <tbody>${rows.map(({v,i})=>view(v,i,os)).join("")||`<tr><td class="task-empty" colspan="${fields.length+1}">${pxText("没有匹配的记录")}</td></tr>`}</tbody></table>`;
  }
  function switchTo(os,next,text=""){
    mode=next;query=text;
    $("#task-search input").value=text;
    $("#rtos .tasks-body").scrollTop=0;
    for(const b of $("#task-tabs").querySelectorAll("button"))b.setAttribute("aria-pressed",b.dataset.kind===mode);
    table(os);
  }
  function reveal({page,address:at,time}){
    const os=state.instruments?.rtos;
    if(!os || time!==os.time || !Object.hasOwn(TaskView.pages(os),page))return;
    const index=os[page]?.findIndex(item=>(item.tcb??item.address)===at);
    if(index==null || index<0)return;
    selected=page==="tasks"?at:undefined;
    switchTo(os,page);
    const pin=$("#rtos .tasks-body [data-pin='"+index+"']");
    const row=pin?.closest("tr");
    if(!row)return;
    row.classList.add("recalled");
    row.scrollIntoView({block:"nearest"});
    (row.querySelector("[data-expand]")??pin).focus({preventScroll:true});
  }
  function onStop(){
    const root=$("#rtos"),scene=session?.scene,os=state?.instruments?.rtos;
    if(!root || !os || !follow || document.hidden || !root.getClientRects().length || os.unavailable ||
       scene?.phase!=="paused" || os.reading || scene.stop==null || scene.stop===os.stop || lastRequested===scene.stop)return;
    lastRequested=scene.stop;
    sendLive({type:"readTasks",stop:scene.stop});
  }
  function update(data){
    const root=$("#rtos"),os=data.rtos;
    if(!root||!os)return;
    const scene=session.scene;
    const key=[os.time,os.reading,os.error,scene.phase,scene.stop].join("|");
    if(root.key===key)return;
    root.key=key;
    const note=$("#task-note"),btn=$("#task-read");
    const paused=scene.phase==="paused";
    root.querySelector("strong").textContent=os.label;
    btn.innerHTML=icon("RefreshCw",14)+(os.reading?pxText("读取中…"):os.time?pxText("刷新"):pxText("读取"));
    btn.hidden=!!os.unavailable;
    btn.disabled=!!os.reading || !!os.unavailable;
    $("#task-follow").hidden=!paused||!!os.unavailable;
    $("#task-follow").setAttribute("aria-pressed",follow);
    $("#task-search").hidden=!os.tasks;
    $("#task-tabs").hidden=!os.tasks;
    if(!os[mode]?.length)mode="tasks";
    if(selected && !os.tasks?.some(t=>t.tcb===selected))selected=undefined;
    $("#task-tabs").innerHTML=Object.entries(TaskView.pages(os)).filter(([k])=>os[k]?.length).map(([k,v])=>
      `<button data-kind="${k}" aria-pressed="${mode===k}">${v} <small>${os[k].length}</small></button>`).join("");
    const epoch=os.phase==="paused"?pxText("停机 #{0}",os.stop):os.time?clock(os.time):"";
    const old=os.time && (os.phase!==scene.phase || os.stop!=null && os.stop!==scene.stop || os.error);
    const busView=os.memoryAccess==="mem-ap" && os.phase!=="paused";
    $("#task-stats").textContent=[busView?"MEM-AP"+pxText(" · 总线值"):null,os.tickCount!=null?"Tick "+os.tickCount:null,os.heapFree!=null?pxText("可用堆 {0} B",os.heapFree.toLocaleString()):null,epoch].filter(Boolean).join(" · ");
    $("#task-stats").title=os.time?clock(os.time)+pxText(" · 读取耗时 ")+os.elapsed+" ms":"";
    if(busView)$("#task-stats").title+=pxText(" · 总线视图，可能与 CPU 缓存不同");
    const alert=os.tasks?.find(t=>t.stackAlert);
    note.textContent=[old?pxText("上次读取"):null,pxText.value(os,"error"),pxText.value(os,"warning"),alert?alert.name+" · "+TaskView.stack(alert).warning:null,
      os.time&&os.phase!=="paused"?pxText("运行中分次读取，{0}可能切换",unit(os)):null].filter(Boolean).join(" · ");
    note.hidden=!note.textContent;
    note.classList.toggle("problem",!!(os.error||os.warning||alert));
    table(os);
    onStop();
  }
  function mount(data){
    const root=$("#rtos");
    follow=host.getState()?.taskFollow!==false;
    $("#task-search input").oninput=e=>{query=e.target.value;table(state.instruments.rtos)};
    root.onkeydown=e=>{
      if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="f"&&!$("#task-search").hidden){
        e.preventDefault();$("#task-search input").select();
      }
      if(e.key==="Escape"&&selected!=null){
        const previous=selected;
        selected=undefined;table(state.instruments.rtos);
        root.querySelector(`[data-expand="${previous}"]`)?.focus();
      }
    };
    root.onclick=e=>{
      const btn=e.target.closest("button");
      const os=state.instruments.rtos;
      if(!btn&&!e.target.closest("[data-tcb]"))return;
      if(btn?.id==="task-read")return sendLive({type:"readTasks",stop:session.scene.phase==="paused"?session.scene.stop:undefined});
      if(btn?.id==="task-follow"){
        follow=!follow;
        host.setState({...host.getState(),taskFollow:follow});
        btn.setAttribute("aria-pressed",follow);
        if(follow){lastRequested=undefined;onStop()}
        return;
      }
      const attrs=btn?.dataset??{expand:e.target.closest("[data-tcb]").dataset.tcb};
      const {expand,ram,pin,instruction,kind,ref,object}=attrs;
      if(kind)return switchTo(os,kind);
      if(attrs.sort){
        reverse=sort===attrs.sort?!reverse:attrs.sort==="stack";
        sort=attrs.sort;
        table(os);
        root.querySelector(`[data-sort="${sort}"]`)?.focus({preventScroll:true});
        return;
      }
      if(expand||ref||attrs.close!=null){
        const key=Number(expand??ref??selected);
        selected=ref||selected!==key?key:undefined;
        if(ref)switchTo(os,"tasks");else table(os);
        const target=root.querySelector(`[data-expand="${key}"]`);
        target?.focus({preventScroll:true});
        if(ref)target?.scrollIntoView({block:"center"});
        return;
      }
      if(object)return switchTo(os,"objects",address(+object));
      if(ram)return sendLive({type:"taskMemory",address:+ram});
      if(instruction!=null)return sendLive({type:"go",address:+instruction});
      if(pin!=null){
        const item=os[mode]?.[+pin];
        if(item){
          const summary=TaskView.capture(os,mode,item,clock(os.time));
          citeLive(TaskView.note(summary),undefined,{page:mode,address:item.tcb??item.address,time:os.time,summary});
        }
      }
    };
    update(data);
  }
  document.addEventListener("visibilitychange",onStop);
  return {render,mount,update,reset,reveal};
})();
