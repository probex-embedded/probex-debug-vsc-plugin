"use strict";
const $ = selector => document.querySelector(selector);
const escapeHTML = value => String(value).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const tabs = {get scope(){return pxText("示波器")},get sampling(){return pxText("周期采样")},get registers(){return pxText("寄存器")},get memory(){return pxText("内存")},rtt:"SEGGER RTT",get protocol(){return pxText("协议加速")}};
const tabIcons = {scope:"Activity",sampling:"Radio",registers:"Cpu",memory:"MemoryStick",rtt:"Terminal",protocol:"Zap"};
let session=new DemoSession();
const ui={
  file:motorFile, line:128, side:"probe", tab:"scope", ai:true, panel:true, max:false,
  left:true, files:[motorFile,"main.c","launch.json"], collapsed:new Set(), motor:false,
  history:[], forward:[], closedChat:false, follow:[], evidence:"", input:"", plan:"ready",
  requested:session.identity, menu:"", mode:"split",pinned:false,offline:false
};
const workbench=$("#workbench");
let runTimer, toastTimer;

function tool(action,name,title,extra="",size=16,value="") {
  return `<button type="button" class="tool ${extra}" data-action="${action}" data-value="${value}" title="${title}" aria-label="${title}">${icon(name,size)}</button>`;
}
function toast(msg){
  $("#toast").textContent=msg;
  $("#toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>$("#toast").classList.remove("show"),2600);
}
function modal(title,html,wide=false) {
  const el=$("#dialog");
  el.className=wide?"wide":"";
  el.innerHTML=`<header><strong>${title}</strong><span class="spacer"></span>${tool("close","X",pxText("关闭"))}</header><div class="modal-body">${html}</div>`;
  if(!el.open) el.showModal();
}
function closeModal(){ $("#dialog").close() }
function layout(){
  if(compact()) ui.left=!!ui.drawer;
  workbench.classList.toggle("no-left",!ui.left);
  workbench.classList.toggle("no-ai",!ui.ai);
  workbench.classList.toggle("no-panel",!ui.panel);
  workbench.classList.toggle("max-panel",ui.max&&ui.panel);
  workbench.classList.toggle("drawer",ui.drawer===true);
}
function isSmall(){return window.innerWidth<=1060}
function compact(){return window.innerWidth<=800}
function renderChrome(){
  const s=session.scene;
  $("#titlebar").innerHTML=`
    ${icon("VsCode",23)}
    <div class="menus">${["文件","编辑","查看","运行","终端","帮助"].map(m=>`<button data-action="menu" data-value="${m}">${pxText(m)}</button>`).join("")}</div>
    <div class="command">
      ${tool("back","ArrowLeft",pxText("后退"),ui.history.length?"":"dim",17)}
      ${tool("forward","ArrowRight",pxText("前进"),ui.forward.length?"":"dim",17)}
      <button data-action="palette" class="command-center">${icon("Search",14)}${activeTarget.custom?escapeHTML(activeTarget.image.name):"motor-control"} <span>—</span> Visual Studio Code</button>
    </div>
    <div class="window-tools">
      <button class="demo" data-action="guide">${pxText("{0} 模拟演示",icon("FlaskConical",14))}</button>
      <span class="divider"></span>
      ${tool("toggle-side","PanelLeft",pxText("切换主侧栏"),ui.left?"":"muted",17)}
      ${tool("toggle-panel","PanelBottom",pxText("切换调试面板"),ui.panel?"":"muted",17)}
      ${tool("toggle-ai","PanelRight",pxText("切换 AI 协作"),ui.ai?"":"muted",17)}
    </div>`;
  $("#rail").innerHTML=[["files","Files",pxText("资源管理器")],["search","Search",pxText("搜索源码")],["debug","Debug",pxText("运行和调试")],["tools","Blocks",pxText("调试工具")],["probe","Probe",pxText("ProbeX 调试")]]
    .map(([item,i,t])=>tool("side",i,t,(ui.left&&ui.side===item?"selected ":"")+"rail-"+item,24,item)).join("")+
    '<span class="spacer"></span>'+tool("toggle-ai","Sparkles",pxText("AI 协作"),"ai-open",22)+tool("history","CircleUserRound",pxText("会话参与者与操作记录"),"",23)+tool("settings","Settings",pxText("会话配置"),"",23);
  $("#statusbar").innerHTML=`
    <button class="host-action" data-action="toggle-side" title="${pxText("切换面板")}">${icon("PanelLeft",15)}</button>
    <button class="host-action" data-action="palette" title="${pxText("调试工具")}">${icon("Blocks",15)}</button>
    <button class="host-action" data-action="guide">${pxText("{0} 模拟演示",icon("FlaskConical",14))}</button>
    <button class="remote" data-action="settings">${icon("ChevronsUpDown",16)}</button>
    <button data-action="side" data-value="files">${icon("GitBranch",14)} main</button>
    <span class="issues">${icon("CircleX",14)} 0 ${icon("TriangleAlert",14)} 0</span>
    <button data-action="settings">${icon("Probe",15)} ${ui.offline?pxText("离线分析"):activeTarget.probe.name}</button>
    <button data-action="tab" data-value="protocol" class="fast">${icon("Zap",14)} ${activeTarget.transport}</button>
    <button data-action="pc" class="stop-state">${icon(s.phase==="paused"?"Pause":s.phase==="running"?"Play":"Unplug",13)} ${s.phase==="paused"?session.reason+" #"+s.stop:s.phase==="running"?pxText("运行中"):pxText("已分离")}</button>
    <span class="spacer"></span>
    <button data-action="history">${pxText("{0} {1} 控制",icon("UserRound",14),session.owner==="human"?pxText("你"):"AI")}</button>
    <span>${pxText("行 {0}，列 9",ui.line)}</span><span>${pxText("空格: 4")}</span><span>UTF-8</span><span>${icon("Braces",13)} ${ui.file.endsWith("json")?"JSON":"C"}</span>
    <button data-action="toggle-ai">${pxText("{0} AI 协作",icon("Sparkles",14))}</button>
    ${tool("history","Bell",pxText("操作记录"),"",14)}`;
  if(ui.offline)$("#statusbar").innerHTML=`
    <button data-action="settings">${pxText("{0} 调试配置",icon("Probe",15,"cyan"))}</button>
    <button data-action="toggle-side">${pxText("{0} 文件导航",icon("PanelLeft",14))}</button>
    <button data-action="image-info">${icon("FileBinary",15)} ${escapeHTML(activeTarget.image.name)}</button>
    <span class="spacer"></span><span>${pxText("离线 · {0} · {1}",activeTarget.core,activeTarget.access)}</span>
    <button data-action="pc">${pxText("入口 {0}",hex(model.firstPC))}</button>`;
}
function section(key,label,content,tools="",count=""){
  const collapsed=ui.collapsed.has(key);
  return `<section class="side-section">
    <div class="side-title"><button data-action="fold" data-value="${key}" aria-expanded="${!collapsed}">${icon(collapsed?"ChevronRight":"ChevronDown",15)}${label}${count?`<small>${count}</small>`:""}</button><span class="spacer"></span>${tools}</div>
    ${collapsed?"":`<div class="side-body">${content}</div>`}</section>`;
}
function fileIcon(file){
  if(file.endsWith(".c"))return icon("BracesC",16,"c-file");
  if(file.endsWith(".json"))return icon("Braces",15,"json-file");
  return icon(file.endsWith(".elf")?"FileBinary":"FileCode",15,"blue");
}
function projectSummary(){
  const t=activeTarget;
  return `<div class="probe-summary">
    <button class="target" data-action="settings" title="${pxText("更换探针、设备或 ELF")}">
      <span class="chip-icon">${icon("Cpu",22)}</span>
      <span><strong>${ui.offline?pxText("离线分析"):t.probe.name}</strong><small>${t.board} · ${ui.offline?t.access:t.link+" "+t.clock+" MHz"}</small></span>
      <span class="spacer"></span><i class="dot ${ui.offline||session.phase==="detached"?"gray":""}"></i>${icon("ChevronDown",14)}</button>
    <button class="speed" data-action="image-info" title="${pxText("ELF 与架构信息")}">${icon("FileBinary",15)}
    <span class="image-name">${escapeHTML(t.image.name)}</span><span class="spacer"></span><small>${t.decoder}</small>${icon("ChevronRight",14)}</button>
  </div>`;
}
function sidebarContent(){
  const s=session.scene;
  const t=activeTarget;
  const nav=projectSummary()+navigatorView();
  if(ui.side==="files"||(ui.offline&&ui.side!=="search"))return nav+section("config",pxText("项目配置"),
    `<button class="row file-row" data-action="file" data-value="launch.json">${fileIcon("launch.json")} launch.json</button>`);
  if(ui.side==="search")return `<div class="side-search"><input id="search" placeholder="${pxText("在已加载的源码中搜索")}" aria-label="${pxText("搜索源码")}"><div id="hits"></div></div>`;
  if(ui.side==="tools")return section("tool-list",pxText("调试工具"),Object.entries(tabs).map(([k,v])=>`<button class="row" data-action="tab" data-value="${k}">${icon(tabIcons[k])}${v}</button>`).join("")+`<button class="row" data-action="toggle-ai">${pxText("{0}AI 协作",icon("Sparkles"))}</button>`);
  const paused=s.phase==="paused";
  const vars=[
    ["raw_peak","3072","uint16_t",""],
    ["i_peak","3.84 A","float","bad"],
    ["i_limit","3.20 A","float",""],
    ...(ui.motor?[["fault",s.fault?"OVERCURRENT":"NONE","enum",s.fault?"bad":""],["pwm_on",s.pwmFlag?"true":"false","bool",""]]:[])
  ];
  const variable=([name,value,type,cls])=>`<div class="row var ${name==="fault"||name==="pwm_on"?"child":""}">
    <button class="var-name" data-action="variable" data-value="${name}" title="${pxText("{0} · 点击检查内存",type)}">${icon("Box",14)}${name}</button><span class="spacer"></span><span class="value ${cls}">${value}</span>${tool("attach","Sparkles",pxText("将变量发送给 AI"),"hover-tool",14,name+" = "+value)}
    </div>`;
  const watched=vars.slice(0,3).map(variable).join("")+
    `<button class="row var" data-action="motor">${icon(ui.motor?"ChevronDown":"ChevronRight",14)}motor<span class="spacer"></span><span class="muted">motor_t</span></button>`+
    vars.slice(3).map(variable).join("");
  const stack=session.frames.map(([file,n],i)=>`<button class="row frame ${file===ui.file && ui.line===n?"current":""}" data-action="locate" data-value="${pointKey(file,n)}" title="${pointKey(file,n)}">
      ${i===0?icon("ArrowPC",14,"amber"):'<i></i>'}<span>${frameName(file,n)}</span><span class="spacer"></span><small>${file===motorFile?"motor…":file}:${n}</small></button>`).join("");
  const bps=[...session.breaks].map(([key,on])=>{
    const [file,n]=key.split(":");
    return `<div class="row break">${tool("enable-bp",on?"SquareCheck":"Square",on?pxText("禁用断点"):pxText("启用断点"),on?"blue":"",15,key)}
      <button data-action="locate" data-value="${key}"><i class="bp ${on?"":"off"}"></i>${file}<span class="spacer"></span><small>${n}</small></button>${tool("del-bp","X",pxText("移除断点"),"hover-tool",14,key)}</div>`;
  }).join("");
  const msg = `<p class="hint">${s.phase==="running"?pxText("运行中，暂停后更新"):pxText("目标已分离")}</p>`;
  const cores=Object.entries(profiles).filter(([,p])=>p.board===t.board).map(([key,p])=>{
    const selected=key===t.id;
    const stopped=paused&&selected;
    return `<button class="row core ${selected?"current":""}" data-action="${selected?"pc":"switch-core"}" data-value="${key}" title="${selected?pxText("定位 PC"):pxText("配置另一核心")}">
      ${icon("Cpu",14)} ${p.core} · ${p.access}<span class="spacer"></span><small class="${stopped?"amber":"green"}">${s.phase==="detached"?pxText("分离"):(stopped?icon("Pause",11)+pxText(" 暂停"):icon("Play",11)+pxText(" 运行"))}</small></button>`;
  }).join("");
  return (ui.side==="debug"?projectSummary():nav)+
    section("cores",pxText("处理器"),cores,tool("settings","Settings2",pxText("配置目标核"),"muted",15))+
    section("vars",pxText("变量"),paused?watched:msg,tool("tab","MemoryStick",pxText("查看内存"),"muted",15,"memory"))+
    section("stack",pxText("调用堆栈"),paused?stack:msg,"",paused?session.frames.length:"")+
    section("bp",pxText("断点"),bps||`<p class="hint">${pxText("点击源码行号左侧添加断点")}</p>`,tool("clear-bp","Trash2",pxText("移除全部断点"),"muted",14),session.breaks.size);
}
function renderSide(){
  const old=$("#side-scroll")?.scrollTop||0;
  const title={files:pxText("资源管理器"),search:pxText("搜索"),debug:pxText("运行和调试"),tools:pxText("调试工具"),probe:icon("Probe",22,"cyan")+' <b>Probe<span>X</span></b>'}[ui.side];
  $("#sidebar").innerHTML=`<div class="side-head">${title}<span class="spacer"></span>${tool("settings","Settings2",pxText("会话配置"),"muted",17)}${tool("palette","MoreHorizontal",pxText("更多操作"),"muted",18)}</div><div id="side-scroll">${sidebarContent()}</div>`;
  mountNavigator();
  $("#side-scroll").scrollTop=old;
  if($("#search")) $("#search").oninput=e=>{
    const q=e.target.value.trim().toLowerCase();
    let html="";
    if(q)for(const doc of model.docs.values()){
      if(!doc.lines)continue;
      for(let i=0;i<doc.lines.length;i++){
        const l=doc.lines[i];
        if(l.toLowerCase().includes(q))html+=`<button class="row file-row" data-action="locate" data-value="${doc.key}:${doc.start+i}">${fileIcon(doc.name)}${escapeHTML(doc.name)}:${doc.start+i}</button><pre>${escapeHTML(l.trim().slice(0,200))}</pre>`;
        if(html.length>50000)break;
      }
    }
    $("#hits").innerHTML=html||(q?`<p class="hint">${pxText("没有匹配的行")}</p>`:"");
  };
}

function syntax(line){
  const tokens=/\/\/.*$|"(?:[^"\\]|\\.)*"|#define|[a-zA-Z_]\w*|\d+(?:\.\d+)?[fu]?|./g;
  return (line.match(tokens)||[]).map(t=>{
    const group=t.startsWith("//")?"comment":t.startsWith('"')?"str":
      /^(static|if|return|for|const|#define)$/.test(t)?"keyword":
      /^(void|bool|float|int|uint16_t|adc_buf_t)$/.test(t)?"type":
      /^\d|^(true|false)$/.test(t)?"number":
      /^[A-Z][A-Z_]+$/.test(t)?"constant":
      /^\w+$/.test(t)&&line.includes(t+"(")?"fn":
      /^[{}()]$/.test(t)?"bracket":/^[\w]+$/.test(t)?"ident":"plain";
    return `<span class="t-${group}">${escapeHTML(t)}</span>`;
  }).join("");
}
function toolbar(){
  const {phase}=session;
  const off=phase==="detached",run=phase==="running";
  return `<button data-action="stop-trace" title="${pxText("查看本次会话的停机 PC 和单步轨迹")}" class="stop-trace">${icon("History",14)} Trace (${session.stops.length})</button><div class="debugbar">
    ${tool("continue",run?"Pause":"Resume",off?pxText("附加到目标 (F5)"):run?pxText("暂停 (F6)"):pxText("继续 (F5)"),run?"amber":"green",18)}
    <span class="divider"></span>
    ${tool("next","Next",pxText("单步跳过 (F10)"),"blue",18)}
    ${tool("into","Into",pxText("单步进入 (F11)"),"blue",18)}
    ${tool("out","Out",pxText("单步跳出 (Shift+F11)"),"blue",18)}
    <span class="divider"></span>
    ${tool("restart","RotateCcw",pxText("重新演示 (Ctrl+Shift+F5)"),"green",17)}
    ${tool("stop","Square",pxText("分离目标 (Shift+F5)"),"red",15)}
    <button class="bring-ai" data-action="toggle-ai">${pxText("{0} AI 协作",icon("Sparkles",15))}</button>
  </div>`;
}
function protocol(){
  if(activeTarget.rv)return `<div class="protocol">
    <div class="protocol-title">${icon("Zap",18,"cyan")} <b>${pxText("RISC-V · 固件加速")}</b> <span>${activeTarget.transport} · JTAG ${activeTarget.clock} MHz</span>
    <span class="spacer"></span><button data-action="riscv">${pxText("路径说明")}</button></div>
    <table class="data-table"><thead><tr><th>${pxText("调试操作")}</th><th>${pxText("固件命令")}</th><th>${pxText("适用范围")}</th></tr></thead>
    <tbody><tr><td>${pxText("等待断点与快照")}</td><td>WAIT_STOP_SNAPSHOT</td><td>${pxText("8 个寄存器与预读栈帧")}</td></tr>
    <tr><td>${pxText("批量离散读取")}</td><td>DM_READV</td><td>${pxText("展开调用栈与变量")}</td></tr>
    <tr><td>${pxText("指针追踪")}</td><td>DM_WALK</td><td>${pxText("指定 RAM 范围内最多 3 跳")}</td></tr></tbody></table>
    <p class="hint">${pxText("固件能力示意。实际会话需要先检查探针支持的命令。")}</p></div>`;

  return `<div class="protocol">
    <div class="protocol-title">${icon("Zap",18,"cyan")} <b>${pxText("台架基线 · USB V2.0")}</b> <span class="muted">PSoC 6 · SWD 30 MHz</span><span class="spacer"></span><button data-action="riscv">${pxText("RV32 路径")}</button><button data-action="batch-info">${pxText("{0} 台架记录",icon("Info",14))}</button></div>
    <div class="batch-path">
      <span>${pxText("逐项执行")}</span><div class="packets">${"<i></i>".repeat(12)}</div><b>${pxText("12 对收发帧")}</b>
      <span>${pxText("固件批处理")}</span><div class="packets native"><i></i></div><b class="cyan">${pxText("1 对收发帧")}</b>
    </div>
    <p class="hint">${pxText("原始 DP/AP 操作 · 0x02 → 0x0B。仅统计执行阶段，未计握手和能力查询。")}</p>
    <table class="data-table"><thead><tr><th>${pxText("操作")}</th><th>${pxText("数量")}</th><th>${pxText("命令")}</th><th>${pxText("执行包")}</th></tr></thead>
    <tbody><tr><td>${pxText("跨 AP 离散 SRAM 读取")}</td><td>${pxText("9 项")}</td><td>0x0B</td><td>1</td></tr>
    <tr><td>${pxText("M4 核心寄存器")}</td><td>${pxText("20 项")}</td><td>0x09</td><td>2</td></tr>
    <tr><td>${pxText("M4 核心与浮点寄存器")}</td><td>${pxText("53 项")}</td><td>0x09</td><td>4</td></tr></tbody></table></div>`;
}
function renderPanel(){
  if(ui.offline){$("#panel").innerHTML="";scope.mount();return}
  $("#panel").innerHTML=`<div class="panel-head"><div class="panel-tabs">${Object.entries(tabs).map(([k,v])=>`<button class="${ui.tab===k?"chosen":""}" data-action="tab" data-value="${k}">${icon(tabIcons[k],15)}${v}</button>`).join("")}</div>
    ${tool("maximize",ui.max?"Minimize2":"Maximize2",ui.max?pxText("还原面板"):pxText("最大化面板"),"muted",15)}
    ${tool("toggle-panel","X",pxText("隐藏面板"),"muted",16)}</div><div id="panel-content"></div>`;
  const box=$("#panel-content");
  const {tab}=ui;
  const inspect=["rtt","registers","memory"].includes(tab);
  box.innerHTML=inspect?window.inspectPanel.render(tab,session.scene):
    tab==="scope"?scope.chart():tab==="sampling"?scope.config():protocol();
  if(inspect) window.inspectPanel.mounted();
  scope.mount();
  $(".panel-tabs .chosen")?.scrollIntoView({block:"nearest",inline:"nearest"});
}
function showTab(tab){
  ui.tab=tab; ui.panel=true; ui.drawer=false;
  if(isSmall()) ui.ai=false;
  layout(); renderPanel(); renderChrome();
}

function planCard(){
  const {plan}=ui;
  if(plan==="ready") return `<div class="plan-card">
    <header>${icon("Crosshair",17)}<b>${pxText("验证 PWM 关断")}</b><span class="spacer"></span><small>${pxText("待确认")}</small></header>
    <p>${pxText("在")} <button class="link" data-action="locate" data-value="pwm.c:54">pwm.c:54</button> ${pxText("设置临时硬件断点，继续运行至")} <code>pwm_disable()</code> ${pxText("入口。")}</p>
    <div class="plan-meta">${pxText("{0}仅本次 · {1} · #{2}",icon("ShieldCheck",14),activeTarget.core,ui.requested.split("/").pop())}</div>
    <div class="plan-actions"><button class="primary" data-action="approve">${pxText("{0} 允许并执行",icon("Play",14))}</button><button data-action="reject">${pxText("拒绝")}</button></div>
  </div>`;
  if(plan==="working") return `<div class="plan-card"><header>${pxText("{0}AI 正在运行至临时断点",icon("Activity",16))}</header><p>${pxText("仅控制 {0}。你可以随时暂停。",activeTarget.core)}</p><button class="secondary" data-action="continue">${pxText("立即接管并暂停")}</button></div>`;
  if(plan==="done") {
    const evidence=ui.result;
    return `<div class="receipt"><b>${pxText("{0} 命中临时断点 #{1}",icon("CircleCheck",16,"green"),evidence)}</b><p>${pxText("目标在")} <button class="link" data-action="locate" data-value="pwm.c:54">pwm.c:54</button> ${pxText("暂停。已移除临时断点并交还控制权。")}</p>
      ${session.stop===evidence && session.phase==="paused"?`<button class="secondary" data-action="next">${pxText("单步检查使能位　F10")}</button>`:
        session.stop===evidence+1 && session.index===pwmEntry+1?`<p><code>PWM_CTRL.EN</code> ${pxText("从 1 变成 0，软件已清除使能位。引脚电平仍需实测。")}</p><button class="link" data-action="pwm-register">${pxText("查看寄存器变化 {0}",icon("ArrowUpRight",14))}</button>`:""}
    </div>`;
  }
  return `<div class="receipt">${icon(plan==="rejected"?"ShieldCheck":"Clock3",15)} ${{expired:pxText("现场已变化，原请求已失效。"),rejected:pxText("已拒绝，未更改目标状态。"),taken:pxText("你已接管，临时断点已清理。")}[plan]}
    ${session.canPropose?`<button data-action="replan" class="link">${pxText("基于 #{0} 重新申请",session.stop)}</button>`:""}</div>`;
}
function responseLabel(){
  return `<div class="ai-label">${icon("Sparkles",17,"purple")}<strong>ProbeX AI</strong></div>`;
}
function renderChat(scroll=false){
  const s=session.scene;
  const top=$("#messages")?.scrollTop||0;
  const seeded=!ui.closedChat;
  const showPlan=seeded || ui.newPlan;
  $("#copilot").innerHTML=`
    <header class="ai-head">${icon("Sparkles",18,"purple")}<strong>${pxText("AI 协作")}</strong>
      <span class="spacer"></span>${tool("snapshot","Copy",pxText("查看并复制共享快照"),"",15)}${tool("new-chat","Plus",pxText("新对话"),"",17)}${tool("history","History",pxText("会话操作记录"),"",16)}${tool("toggle-ai","X",pxText("隐藏 AI 协作"),"",16)}</header>
    <div id="messages">
      ${seeded?`<div class="user-msg">${pxText("为什么触发了过流保护？")}</div>
      ${responseLabel()}
      <button class="read-info" data-action="original">${pxText("{0} 已读取 #41 的 3 项数据 {1}",icon("CheckCheck",14),icon("ChevronRight",13))}</button>
      <div class="answer"><p>${pxText("峰值电流")} <code class="peak">3.84 A</code> ${pxText("比阈值")} <code>3.20 A</code> ${pxText("高")} <strong>20%</strong>${pxText("，触发了过流保护。")}</p>
      <button class="citation" data-action="locate" data-value="motor_control.c:128">${fileIcon(motorFile)}motor_control.c:128${icon("ArrowUpRight",13)}</button>
      <p>${pxText("实测电流在")} <button class="inline-link" data-action="peak">12.80 ms</button> ${pxText("出现尖峰，参考电流没有同步突增。还需区分真实过流和 ADC 采样干扰。")}</p>
      </div>`:""}
      ${showPlan?planCard():""}
      ${!seeded && !ui.follow.length?`<div class="ai-empty">${responseLabel()}<p>${pxText("选择一个当前现场的问题。")}</p>${[pxText("分析过流原因"),pxText("比较两路波形"),pxText("查看寄存器变化"),pxText("申请验证 PWM 关断")].map(q=>`<button class="secondary" data-action="prompt" data-value="${q}">${q}</button>`).join("")}</div>`:""}
      ${ui.follow.map(m=>`<div class="user-msg">${m.evidence?`<small>${escapeHTML(m.evidence)}</small>`:""}${escapeHTML(m.q)}</div>${responseLabel()}<p>${m.answer}</p>`).join("")}
    </div>
    <div class="composer">
      ${ui.evidence?`<button class="attached" data-action="clear-evidence"><span>${escapeHTML(ui.evidence)}</span>${icon("X",14)}</button>`:""}
      <textarea id="prompt" rows="2" aria-label="${pxText("询问 AI")}" placeholder="${pxText("询问当前调试现场…")}">${escapeHTML(ui.input)}</textarea>
      <div>${tool("context","Plus",pxText("添加上下文"),"",17)}
        <button class="context" data-action="snapshot" title="${pxText("查看并复制共享快照")}">${icon("Crosshair",13)}${s.phase==="paused"?pxText("停机 #{0}",s.stop):s.phase==="running"?pxText("运行中"):pxText("已分离")}</button>
        <span class="spacer"></span>
        <button class="send" data-action="send" title="${pxText("发送问题")}" aria-label="${pxText("发送问题")}">${icon("ArrowUp",17)}</button>
      </div>
    </div>
    <button data-action="history" class="ai-foot"><i class="dot"></i> ${pxText("MCP 模拟会话")} <span class="spacer"></span>${icon("ShieldCheck",14)}${session.owner==="ai"?pxText("单次控制"):pxText("只读观察")}</button>`;
  $("#messages").scrollTop=scroll?$("#messages").scrollHeight:top;
  $("#prompt").oninput=e=>ui.input=e.target.value;
}
function attachEvidence(text){
  ui.evidence=text;
  ui.ai=true;ui.drawer=false;layout();renderChat(true);renderChrome();
  $("#prompt").focus();
}
function answer(q,evidence){
  const s=session.scene;
  if(s.phase==="detached") return pxText("目标已分离。按 F5 重新附加，才能检查新现场。");
  if(/写入|擦除|烧录|复位|重置/.test(q)) return pxText("当前仅允许观察和申请一次 PWM 验证。未执行写入、复位或烧录。");
  if(/验证|断点|运行至/.test(q)) {
    if(session.canPropose){
      preparePlan();
      return pxText("请审查上方的一次性控制请求。批准前，目标保持暂停。");
    }
    return pxText("当前停点不适合运行到 PWM 入口，或中间还有已启用的断点。请检查调用栈和断点列表。");
  }
  if(evidence && q===pxText("分析选中数据")){
    if(evidence.startsWith(pxText("指令 · "))){
      const inst=model.byAddress(parseInt(evidence.split(" · ")[1],16));
      const location=inst.file?pointKey(inst.file,inst.line):pxText("无源码映射");
      const target=inst.branchTarget==null?"":pxText("，分支目标为 {0}",hex(inst.branchTarget));
      return `${pxText("该指令占 {0} 字节，映射到 {1}{2}。",inst.size,escapeHTML(location),target)}<button class="link" data-code="address" data-key="${inst.address}">${pxText("定位指令")}</button>`;
    }
    if(evidence.startsWith("RTT ·")) return /OVERCURRENT|WARN/.test(evidence)?
      pxText("这是目标核的过流告警。对照采样窗口 #1 可见，原始峰值 3072 对应 3.84 A，高于阈值 0.64 A。") :
      pxText("已附加该通道的一条日志。RTT 使用独立时间戳，不能只靠这一行确定它与采样点的先后关系。");
    if(evidence.startsWith(pxText("窗口 #"))) return `${pxText("本次选择只包含游标处的采样值。可对照窗口 #1 的峰值检查是否超过 3.20 A。")}<button class='link' data-action='peak'>${pxText("定位峰值")}</button>`;
    if(evidence.includes("PWM_CTRL") || evidence.includes("pwm_on")) q="PWM";
    else if(/^(M4|M0\+|RV32) #/.test(evidence)) return `${pxText("这是停机快照中的寄存器值。可在寄存器面板打开对比，检查它与前一个停点的差异。")}<button class='link' data-action='tab' data-value='registers'>${pxText("打开寄存器")}</button>`;
    else if(evidence.startsWith("SRAM #") && !/i_peak|raw_peak|i_limit/.test(evidence)) return pxText("这是按小端序解码的模拟 SRAM 内容。切换 8、16、32 位查看同一地址的字节布局。");
    else if(/raw_peak|i_peak|i_limit|motor_control.c/.test(evidence)) q=pxText("电流");
    else q=pxText("当前");
  }
  if(/波形|采样|电流|过流|ADC|峰值|干扰/i.test(q)) return `${pxText("示例窗口 #1 中，12.80 ms 时实测 3.84 A，参考约 2.40 A。建议对照原始 ADC 数据和独立电流测量，避免把单次尖峰直接判为硬件故障。")}<button data-action="peak" class="link">${pxText("定位峰值")}</button>`;
  if(/RTT|日志|终端/i.test(q)) return `${pxText("在 SEGGER RTT 的当前核通道核对故障前的采样记录。")}<button data-action="tab" data-value="rtt" class="link">${pxText("打开 RTT")}</button>`;
  if(s.phase==="running") return pxText("当前核正在运行。上次的停机快照已失效，暂停后可读取当前寄存器。");
  if(/寄存器|PWM|关断/i.test(q)) return `${pxText("#{0} · PWM_CTRL 的使能位为 {1}。",s.stop,s.pwmOn?pxText("1，尚未执行关断"):pxText("0，软件已清除此位"))}<button class="link" data-action="pwm-register">${pxText("查看寄存器")}</button>`;
  if(/内存|0x080f|raw_peak/i.test(q)) return `${pxText("示例 SRAM 中 raw_peak = 3072，按 0.00125 A/LSB 换算为 3.84 A。")}<button class="link" data-action="variable" data-value="raw_peak">${pxText("检查内存")}</button>`;
  if(/调用|栈|当前|源码|停机/.test(q)) return `${pxText("#{0} · {1}，位于 {2}。",s.stop,session.frames.map(args=>frameName(...args)).reverse().join(" → "),pointKey(s.file,s.line))}<button class="link" data-action="pc">${pxText("跳转源码")}</button>`;
  return pxText("这是本地脚本演示。可以试试“分析过流原因”“查看寄存器变化”或“申请验证 PWM 关断”。");
}
function ask(text){
  const q=text.trim() || (ui.evidence?pxText("分析选中数据"):"");
  if(!q) return toast(pxText("请先输入问题或添加上下文"));
  const evidence=ui.evidence;
  ui.follow.push({q,evidence,answer:answer(q,evidence)});
  ui.evidence="";ui.input="";
  session.record("AI",pxText("回答关于当前现场的问题"));
  renderChat(true);
}
function render(focus=true){
  layout();renderChrome();renderSide();renderEditor(focus);
  if(!ui.offline)window.inspectPanel.observe(session.scene);
  renderPanel();
  if(ui.offline)$("#copilot").innerHTML="";else renderChat();
}
function locationSnapshot(){return [ui.file,ui.line,ui.address,ui.mode]}
function locate(file,line,remember=true,address,keepSource=false){
  const doc=model.docs.get(file);
  if(!doc)return;
  address??=doc.map.get(line)?.[0]??ui.address;
  if(remember&&(ui.file!==file||ui.line!==line||ui.address!==address)){
    ui.history.push(locationSnapshot());ui.forward=[];
  }
  const top=keepSource?$("#source")?.scrollTop:undefined;
  ui.file=file;ui.line=line;ui.address=address;
  if(!ui.files.includes(file))ui.files.unshift(file);
  ui.drawer=false;ui.max=false;
  if(isSmall())ui.ai=false;
  layout();renderEditor();renderSide();renderChrome();
  if(top!=null&&$("#source"))$("#source").scrollTop=top;
}
function preparePlan(){
  if(session.canPropose){
    ui.plan="ready";ui.requested=session.identity;ui.newPlan=true;
    session.record("AI",pxText("申请单次运行至 pwm_disable"));
  }
}
function syncStop(){
  const s=session.scene;
  if(ui.plan==="ready" && ui.requested!==session.identity) ui.plan="expired";
  if(s.phase==="paused"&&!ui.pinned)locate(s.file,s.line,true,s.pc);
  render(!ui.pinned);renderChat(true);
}
function run(ai=false) {
  if(session.phase==="detached") return restart();
  if(session.phase==="running"){
    clearTimeout(runTimer);
    if(ui.plan==="working")ui.plan="taken";
    session.pauseAt((session.index+1)%trace.length,pxText("手动暂停"));
    syncStop();return;
  }
  if(ai){
    if(ui.requested!==session.identity || ui.plan!=="ready" || !session.canPropose){
      ui.plan="expired";renderChat();return toast(pxText("旧请求未执行，请重新检查停机现场和断点。"));
    }
    ui.plan="working";
    session.record(pxText("你"),pxText("允许一次 · 运行至 pwm.c:54"));
    session.record("AI",pxText("申请临时硬件断点 · pwm.c:54"));
  }else if(ui.plan==="ready")ui.plan="expired";
  session.run(ai);
  render(false);renderChat(true);
  runTimer=setTimeout(()=>{
    const index=ai?pwmEntry:session.nextBreakpoint();
    if(index===-1)return;
    session.pauseAt(index,ai?pxText("临时断点"):pxText("断点"));
    if(ai){ui.plan="done";ui.result=session.stop}
    syncStop();
  },ai?1700:1250);
}
function launchWorkspace(target,offline,mode="split"){
  clearTimeout(runTimer);
  model=makeModel(target);
  activeTarget=target;
  session=new DemoSession(session.generation+1,target,model.addresses);
  if(offline){session.phase="offline";session.breaks.clear();session.log=[]}
  const address=offline?model.firstPC:session.scene.pc;
  const row=model.byAddress(address);
  const file=row.key??"@elf";
  Object.assign(ui,{plan:"ready",requested:session.identity,file,line:row.line??1,address,offline,
    files:offline?[file]:[motorFile,"main.c","launch.json"],side:"probe",panel:!offline,max:false,tab:"scope",
    drawer:false,ai:!offline&&!isSmall()&&(mode!=="split"||innerWidth>=1350),
    closedChat:false,newPlan:false,follow:[],input:"",evidence:"",motor:false,
    mode:target.custom||!row.key?"disassembly":mode,pinned:false,history:[],forward:[]});
  ui.left=!compact();ui.collapsed.clear();model.treeTab=model.paths.size?"files":"symbols";
  workbench.classList.toggle("offline",offline);
  scope.evidence();render();$("#side-scroll").scrollTop=0;
  if(!offline)$("#messages").scrollTop=0;
}
function restart(){
  launchWorkspace(activeTarget,false,ui.mode);
  toast(pxText("已回到演示起点 · 停机 #41"));
}

const commandMenu = ()=>({
  文件: [[pxText("调试配置"),"settings","","Settings2"],[pxText("打开项目源码"),"side","files","Files"],[pxText("查看 launch.json"),"file","launch.json","Braces"],[pxText("导出采样 CSV"),"export","","Download"]],
  编辑: [[pxText("在项目中搜索"),"side","search","Search"],[pxText("把选中行加入 AI 上下文"),"attach-line","","Sparkles"]],
  查看: Object.entries(tabs).map(([k,v])=>[v,"tab",k,tabIcons[k]]).concat([[pxText("AI 协作"),"toggle-ai","","Sparkles"]]),
  运行: [[pxText("附加 / 继续 / 暂停"),"continue","","Resume","F5"],[pxText("单步跳过"),"next","","Next","F10"],[pxText("单步进入"),"into","","Into","F11"],[pxText("单步跳出"),"out","","Out","Shift+F11"],[pxText("分离目标"),"stop","","Square","Shift+F5"],[pxText("重新演示"),"restart","","RotateCcw"]],
  终端: [[pxText("SEGGER RTT 终端"),"tab","rtt","Terminal"],[pxText("会话记录"),"history","","History"]],
  帮助: [[pxText("原型说明"),"guide","","CircleHelp"],[pxText("协议实测说明"),"batch-info","","Zap"],[pxText("会话配置"),"settings","","Settings2"]]
});
function choose(title,items){
  modal(title,items.map(([label,action,value,i,key])=>`<button class="command-row" data-action="${action}" data-value="${escapeHTML(value)}">${icon(i,16)}${escapeHTML(label)}<span class="spacer"></span>${key?`<kbd>${key}</kbd>`:""}</button>`).join(""));
}
// A small, transferable receipt. This is a preview format, not a wire message.
function shareSnapshot(initial){
  const snapshot=initial?new DemoSession(session.generation,activeTarget,model.addresses):session;
  if(snapshot.phase!=="paused")return toast(pxText("当前无有效停机快照"));
  const s=snapshot.scene;
  const inst=model.byAddress(s.pc);
  const packet={
    simulated:true, session_id:7, generation:s.generation, core_id:activeTarget.coreId,elf:activeTarget.image.name,isa:activeTarget.image.isa,probe:activeTarget.probe.name, stop_id:s.stop,
    pc:hex(s.pc), reason:snapshot.reason,
    instruction:{bytes:inst.bytesHex,mnemonic:inst.mnemonic,operands:inst.operands,extension:inst.isaExt,file:inst.file,line:inst.line},
    stack:snapshot.frames.map(([file,line])=>({function:frameName(file,line), file, line})),
    variables:{raw_peak:3072, i_peak_A:3.84, i_limit_A:3.20, fault:s.fault, pwm_on:s.pwmFlag},
    peripherals:{"PWM_CTRL.EN":Number(s.pwmOn)},
    evidence:{window:1,time_ms:12.8,i_meas_A:3.84,i_ref_A:2.40},
    access:"snapshot_only"
  };
  modal(pxText("共享快照 · {0} · #{1}",activeTarget.core,s.stop),`<p class="hint">${pxText("快照包含停机 PC 对应的 ELF 指令与行号，以及模拟调用栈、变量、使能位和峰值样本。浏览其他指令不会改变快照。")}</p>
    <textarea readonly class="csv" id="packet" aria-label="${pxText("快照 JSON")}">${escapeHTML(JSON.stringify(packet,null,2))}</textarea>
    <div class="modal-actions"><span class="muted" id="copy-status"></span><button class="primary" data-action="copy-snapshot">${pxText("{0} 复制 JSON",icon("Copy",14))}</button></div>`);
}
async function copySnapshot(){
  const field=$("#packet"),status=$("#copy-status");
  field.select();
  try {
    await navigator.clipboard.writeText(field.value);
    status.textContent=pxText("快照已复制");
  }catch {
    status.textContent=document.execCommand("copy")?pxText("快照已复制"):pxText("已选中，可使用系统复制快捷键");
  }
}
function explain(action){
  switch(action){
    case "guide": return modal(pxText("ProbeX Debug · 交互原型"),`<p>${pxText("这里使用本地模拟数据和脚本对话。只读取你选择的本地文件，不访问硬件、模型或网络。")}</p>
      <h3>${pxText("从一次过流停机开始")}</h3><ol><li>${pxText("在示波器中单击测量时间差，Shift + 单击移动主游标。放大后可拖动波形。")}</li>
      <li>${pxText("查看 AI 引用的源码与波形，允许一次运行至 PWM 入口。按 F10，比较外设寄存器与内存变化。")}</li>
      <li>${pxText("重新演示，先手动单步。这时旧的 AI 请求会失效。")}</li></ol>
      <p class="hint">${pxText("示例只记录一条执行路径。反汇编来自 ELF，寄存器值为示意，控制权移交为拟议交互。")}</p>
      <div class="modal-actions"><button class="secondary" data-action="restart">${pxText("重新演示")}</button><button class="primary" data-action="close">${pxText("返回现场")}</button></div>`);
    case "settings": return setup.open();
    case "batch-info":return modal(pxText("协议加速 · 已有台架记录"),`<p>${pxText("PSoC 6，SWD 25 和 30 MHz，各路径各测 8 次。在同一组 12 项 DP/AP 操作中，逐项执行使用 12 对收发帧，固件批处理使用 1 对。")}</p><p>${pxText("计数范围仅含执行请求及应答。握手、能力查询和主机解析另计。帧数变化不能直接换算成整体调试速度。")}</p><p class="hint">${pxText("资料来自 ProbeX Host Tools 的《监控与调试接口》当前基线。演示未连接真机。")}</p><button class="secondary" data-action="tab" data-value="protocol">${pxText("查看数据")}</button>`);
    case "history":return modal(pxText("会话操作记录"),`<p class="hint">${pxText("会话 #7 · 第 {0} 代 · {1} · {2}",session.generation,activeTarget.access,session.owner==="ai"?pxText("AI 获得单次控制"):pxText("人控制，AI 只读"))}</p>${session.log.map(l=>`<div class="log"><small>${l.stop?"#"+l.stop:pxText("运行")}</small><b>${l.who}</b><span>${escapeHTML(l.action)}</span></div>`).join("")}`);
    case "original":return choose(pxText("过流分析 · #41 · 历史证据"),[
      [pxText("源码 · motor_control.c:128"),"locate","motor_control.c:128","FileCode"],
      [pxText("变量 · 3.84 A / 3.20 A"),"snapshot","initial","Box"],
      [pxText("示波器 · 窗口 #1 / 12.80 ms"),"peak","","Activity"]]);
    case "context":return choose(pxText("添加上下文"),[
      [pxText("选中行 · {0}",pointKey(ui.file,ui.line)),"attach-line","","FileCode"],
      [pxText("指令 · {0} · {1}",hex(ui.address),model.byAddress(ui.address).mnemonic),"attach-instruction","","Binary"],
      [pxText("选取寄存器"),"tab","registers","Cpu"],[pxText("选取内存"),"tab","memory","MemoryStick"],
      [pxText("选取 RTT 日志"),"tab","rtt","Terminal"],[pxText("选取波形游标"),"tab","scope","Activity"]]);
  }
}
function dispatch(action,value=""){
  if(ui.offline&&["tab","toggle-panel","toggle-ai","history","snapshot","restart","continue","stop","next","into","out","export","attach-line","attach-instruction"].includes(action)){
    return toast(pxText("当前仅离线查看 ELF。请在调试配置中选择示例并开始模拟调试。"));
  }
  if(["guide","settings","core-info","batch-info","history","original","context"].includes(action))return explain(action);
  switch(action){
    case "switch-core":return setup.open(value);
    case "stop-trace":return modal("Trace · "+activeTarget.core,
      `<p class="hint">${pxText("显示最近 128 次停机和单步的 PC。选择记录只定位代码，寄存器仍显示当前现场。")}</p>${session.stops.map(s=>`<button class="command-row" data-action="trace-jump" data-value="${s.pc}">
      <code>#${s.stop}　${hex(s.pc)}</code>${pointKey(s.file,s.line)}<span class="spacer"></span><code>${escapeHTML(model.byAddress(s.pc).mnemonic)}</code></button>`).join("")}`);
    case "trace-jump":return navigateAddress(+value);
    case "image-info":return imageInfo(activeTarget);
    case "menu":return choose(pxText(value),commandMenu()[value]);
    case "palette":{
      const commands=commandMenu();
      return choose(pxText("ProbeX · 快速操作"),[...commands.查看,...commands.运行,...commands.文件,...commands.编辑,...commands.帮助]);
    }
    case "snapshot":return shareSnapshot(value==="initial");
    case "copy-snapshot":return copySnapshot();
    case "riscv":return modal(pxText("RISC-V · 固件加速路径"),`<p class="hint">${pxText("以下展示支持相应固件能力的 RV32 调试路径。")}</p>
      <div class="form-row"><code>WAIT_STOP_SNAPSHOT</code><span>${pxText("等待停机并获取现场")}</span></div>
      <p>${pxText("在确认停机的同一次 USB 往返中，获取 8 个寄存器和获准预读的栈帧。主机按 DWARF 展开调用栈。")}</p>
      <div class="form-row"><code>DM_READV</code><span>${pxText("批量读取离散地址")}</span></div>
      <div class="form-row"><code>DM_WALK</code><span>${pxText("有界指针读取")}</span></div>
      <p>${pxText("例如检查局部指针时，在主机限定的 RAM 范围和字节预算内，探针可完成最多三次解引用。")}</p>`);
    case "close":return closeModal();
    case "side":
      if((compact()?ui.drawer:ui.left)&&ui.side===value){ui.left=false;ui.drawer=false}
      else {ui.side=value;ui.left=true;ui.drawer=compact(); if(isSmall())ui.ai=false}
      layout();renderChrome();renderSide();$("#search")?.focus();break;
    case "toggle-side":if(compact())return dispatch("side","probe");ui.left=!ui.left;layout();renderChrome();break;
    case "toggle-ai":ui.ai=!ui.ai;ui.drawer=false;layout();renderChrome();break;
    case "toggle-panel":ui.panel=!ui.panel;ui.max=false;layout();renderChrome();break;
    case "maximize":ui.max=!ui.max;layout();break;
    case "tab":return showTab(value);
    case "fold":ui.collapsed.has(value)?ui.collapsed.delete(value):ui.collapsed.add(value);renderSide();break;
    case "motor":ui.motor=!ui.motor;renderSide();break;
    case "pwm-register":window.inspectPanel.selectPwm();showTab("registers");break;
    case "variable":window.inspectPanel.selectVariable(value);showTab("memory");break;
    case "pc":return goPC();
    case "file":return openDocument(value);
    case "line":ui.line=+value;renderEditor(false);renderChrome();break;
    case "close-file":
      if(ui.files.length===1)return toast(pxText("请至少保留一个源码标签"));
      ui.files=ui.files.filter(f=>f!==value);
      if(value===ui.file)return dispatch("file",ui.files[0]);
      renderEditor(false);break;
    case "back":case "forward":{
      const [from,to]=action==="back"?[ui.history,ui.forward]:[ui.forward,ui.history];
      if(!from.length)return toast(pxText("没有更多跳转记录"));
      to.push(locationSnapshot());const [f,n,a,m]=from.pop();ui.mode=m;locate(f,n,false,a);break;
    }
    case "locate":{
      const [file,n]=value.split(":");locate(file,+n);break;
    }
    case "bp":case "del-bp":case "enable-bp":case "clear-bp":{
      if(session.owner==="ai")return toast(pxText("请先接管并暂停目标"));
      const list=session.breaks;
      if(action==="clear-bp")list.clear();
      else if(action==="enable-bp")list.set(value,!list.get(value));
      else if(list.has(value))list.delete(value);
      else if(trace.some(p=>pointKey(...p)===value))list.set(value,true);
      else return toast(pxText("该行不在演示的执行路径中，请选择可执行语句"));
      session.record(pxText("你"),pxText("更新硬件断点 · {0}",value||pxText("全部清除")));
      if(ui.plan==="ready")ui.plan="expired";renderChat()
      renderSide();renderEditor(false);break;
    }
    case "next":case "into":case "out":
      if(session.phase!=="paused")return toast(pxText("请先暂停当前核"));
      session.step(action);syncStop();break;
    case "restart":return restart();
    case "continue":return run();
    case "stop":
      clearTimeout(runTimer);session.phase="detached";session.owner="human";
      session.record(pxText("你"),pxText("分离目标"));ui.plan="expired";render(false);toast(pxText("已分离 · F5 重新附加"));break;
    case "new-chat":
      if(session.owner==="ai")return toast(pxText("请先等待本次操作结束或接管"));
      ui.closedChat=true;ui.follow=[];ui.input="";ui.evidence="";ui.newPlan=false;renderChat();break;
    case "send":return ask($("#prompt").value);
    case "prompt":return ask(value);
    case "attach":return attachEvidence(value);
    case "attach-instruction":{
      const row=model.byAddress(ui.address);
      return attachEvidence(pxText("指令 · {0} · {1} {2} · {3}",hex(row.address),row.mnemonic,row.operands||"",row.file?pointKey(row.file,row.line):activeTarget.image.name));
    }
    case "attach-line":{
      const doc=model.docs.get(ui.file);
      if(!doc.lines)return toast(pxText("此位置没有已关联的源码"));
      return attachEvidence(pointKey(doc.name,ui.line)+" · "+(doc.lines[ui.line-doc.start]||"").trim());
    }
    case "clear-evidence":ui.evidence="";renderChat();break;
    case "approve":return run(true);
    case "reject":session.record(pxText("你"),pxText("拒绝临时断点请求"));ui.plan="rejected";renderChat();break;
    case "replan":preparePlan();renderChat();break;
    case "peak":scope.evidence();showTab("scope");toast(pxText("已定位窗口 #1 · 12.80 ms · 3.84 A"));break;
    default:scope.action(action,value);
  }
}
document.addEventListener("click",e=>{
  const target=e.target.closest("[data-action]");
  if(!target){
    if(e.target===$("#dialog")) closeModal();
    if(ui.drawer&&!e.target.closest("#sidebar")){ui.drawer=false;ui.left=false;layout()}
    return;
  }
  const {action,value}=target.dataset;
  if(target.closest("#dialog")&&action!=="trigger-set"&&action!=="copy-snapshot")closeModal();
  dispatch(action,value);
});
document.addEventListener("keydown",e=>{
  if($("#dialog").open || e.isComposing)return;
  if(setup.visible()){
    if(e.key==="Escape")setup.close();
    if(e.key==="F5"){e.preventDefault();setup.start(false)}
    return;
  }
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="g"){e.preventDefault();$("#jump input")?.focus();return}
  if(e.target.id==="prompt"&&e.key==="Enter"&&!e.shiftKey){e.preventDefault();return dispatch("send")}
  if(e.target.matches("textarea, input, select"))return;
  let action={F5:e.shiftKey?(e.ctrlKey?"restart":"stop"):"continue",F6:"continue",F10:"next",F11:e.shiftKey?"out":"into"}[e.key];
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="b")action="toggle-side";
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="j")action="toggle-panel";
  if(e.key==="Escape"){ui.max=false;ui.drawer=false;if(isSmall())ui.ai=false;layout();return}
  if(action){e.preventDefault();dispatch(action)}
});
$("#sash").onpointerdown=e=>{
  const bar=e.currentTarget;bar.setPointerCapture(e.pointerId);
  bar.onpointermove=ev=>{
    const r=$("main").getBoundingClientRect();
    workbench.style.setProperty("--ph",Math.max(210,Math.min(r.height-170,r.bottom-ev.clientY))+"px");
  };
  bar.onlostpointercapture=()=>bar.onpointermove=null;
};
function resizeMode(){
  ui.ai=!ui.offline&&!isSmall()&&(ui.mode!=="split"||innerWidth>=1350);ui.drawer=false;ui.left=!compact();
  layout();if(activeTarget){renderChrome();centerEditor()}
}
matchMedia("(min-width: 1350px)").addEventListener("change",resizeMode);
matchMedia("(max-width: 800px)").addEventListener("change",resizeMode);
matchMedia("(max-width: 1060px)").addEventListener("change",resizeMode);
probeXLocale.onChange(()=>{
  if(activeTarget)probeXLocale.refresh(workbench,()=>render(false));
  if(setup.visible())setup.refresh();
});
setup.open();
