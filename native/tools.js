"use strict";

// The debug adapter owns the target. This view renders snapshots and sends
// explicit requests for one-shot control, without running a second session.
const host = acquireVsCodeApi();
const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const tabLabels=()=>({
  scope:["Activity",pxText("示波器")], sampling:["Radio",pxText("周期采样")],
  timeline:["Timeline",pxText("时间线")],watch:["LiveWatch",pxText("变量监测")], registers:["Cpu",pxText("寄存器")], details:["GitCompareArrows",pxText("位域与对比")], memory:["MemoryStick",pxText("内存")],
  rtos:["ListTree","RTOS"],rtt:["Terminal","SEGGER RTT"], protocol:["Cable",pxText("连接诊断")], ai:["List",pxText("调试记录")]
});
let tabs=tabLabels();
document.documentElement.classList.add("webview"); // Scope CSV uses the clipboard in Webviews.
let activeTarget, session, state, toastTimer;
let tab = host.getState()?.tab;
if(tab==="tasks")tab="rtos";
if (!Object.hasOwn(tabs,tab)) tab = "scope";
let inlineAI=false;
let floatingTab,openTools=[];
const toolKey=()=>waveTab()?"scope":tab;
const elsewhere=()=>!floatingTab && openTools.includes(toolKey());
const preferences=()=>toolKey()==="scope"?window.liveScope.save():window.liveTools.saveRtt();
function restoreTool(key,prefs){
  if(key==="scope")window.liveScope.restore(state.instruments,prefs);
  if(key==="rtt")window.liveTools.restoreRtt(prefs);
}
// The native window close button has no webview callback before disposal.
// Checkpoint UI interactions, never the incoming sample stream.
function checkpoint(event){
  if(!floatingTab || !state || event.type==="scroll" && (event.target.id!=="rttLog" || $("#rttFollow")?.checked))return;
  window.sendLive({type:"checkpoint",prefs:preferences()});
}
for(const event of ["click","input","change","submit","pointerup","wheel","keyup","scroll"])
  document.addEventListener(event,checkpoint,event==="scroll");
let messages = [], evidence = [], draft = "", current, previous, lastPause;
window.sendLive=msg=>{
  if(current?.hardware && !activeTarget?.archived)host.postMessage({...msg,generation:state.scene.generation});
};
window.citeLive=(text,windowId,rtos)=>{
  if(windowId!=null) {
    window.sendLive({type:"citeWindow",id:windowId});
    evidence=evidence.filter(e=>e.windowId==null);
  }
  attachEvidence(text,windowId,rtos);
};
const waveTab=()=>tab==="scope"||tab==="sampling";
function tool(action,name,title,extra="",size=16){
  return `<button type="button" class="tool ${extra}" data-action="${action}" title="${esc(title)}" aria-label="${esc(title)}">${icon(name,size)}</button>`;
}
function toast(text){
  $("#toast").textContent=text;
  $("#toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>$("#toast").classList.remove("show"),2500);
}
function modal(title,html){
  const dialog=$("#dialog");
  dialog.innerHTML=`<header><strong>${esc(title)}</strong><span class="spacer"></span>${tool("close","X",pxText("关闭"))}</header><div class="modal-body">${html}</div>`;
  if(dialog.querySelector(".csv"))dialog.querySelector("header").insertAdjacentHTML("beforeend",tool("copy","Copy",pxText("复制到剪贴板")));
  if(dialog.querySelector("#packet") && current?.hardware)dialog.querySelector("header").insertAdjacentHTML("beforeend",tool("saveSnapshot","Download",pxText("保存调试快照…")));
  dialog.showModal();
}
function closeModal(){ $("#dialog").close() }

function protocol(){
  if(activeTarget.rv) return `<div class="protocol">
    <div class="protocol-title">${icon("Zap",16,"cyan")} <b>${pxText("RISC-V · 固件加速")}</b> <span class="muted">JTAG ${activeTarget.clock} MHz · ${esc(activeTarget.access)}</span></div>
    <table class="data-table"><thead><tr><th>${pxText("调试操作")}</th><th>${pxText("固件命令")}</th><th>${pxText("用途")}</th></tr></thead>
    <tbody><tr><td>${pxText("等待停机与快照")}</td><td>WAIT_STOP_SNAPSHOT</td><td>${pxText("合并读取 8 个寄存器与预读栈帧")}</td></tr>
    <tr><td>${pxText("离散读取")}</td><td>DM_READV</td><td>${pxText("批量读取栈与变量")}</td></tr>
    <tr><td>${pxText("指针追踪")}</td><td>DM_WALK</td><td>${pxText("指定 RAM 范围内最多 3 跳")}</td></tr></tbody></table>
    <p class="hint">${pxText("固件能力示意，真实连接时需查询支持的命令。")}</p></div>`;
  return `<div class="protocol">
    <div class="protocol-title">${icon("Zap",16,"cyan")} <b>${pxText("Arm · DP/AP 批处理")}</b> <span class="muted">${pxText("台架基线 · USB V2.0 · PSoC 6 · SWD 30 MHz")}</span></div>
    <div class="batch-path">
      <span>${pxText("逐项执行 · 0x02")}</span><div class="packets">${"<i></i>".repeat(12)}</div><b>${pxText("12 对收发帧")}</b>
      <span>${pxText("探针批处理 · 0x0B")}</span><div class="packets native"><i></i></div><b class="cyan">${pxText("1 对收发帧")}</b>
    </div>
    <p class="hint">${pxText("仅统计这组 DP/AP 操作的请求和应答。握手、能力查询及主机解析另计。")}</p>
    <table class="data-table"><thead><tr><th>${pxText("操作")}</th><th>${pxText("数量")}</th><th>${pxText("命令")}</th><th>${pxText("执行包")}</th></tr></thead>
    <tbody><tr><td>${pxText("跨 AP 离散 SRAM 读取")}</td><td>${pxText("9 项")}</td><td>0x0B</td><td>1</td></tr>
    <tr><td>${pxText("M4 核心寄存器")}</td><td>${pxText("20 项")}</td><td>0x09</td><td>2</td></tr>
    <tr><td>${pxText("M4 核心与浮点寄存器")}</td><td>${pxText("53 项")}</td><td>0x09</td><td>4</td></tr></tbody></table></div>`;
}

const openSource = (file,line) => `<button class="link" data-action="open" data-file="${esc(file)}" data-line="${Number(line)}" title="${esc(file)}:${Number(line)}">${esc(file.split(/[\\/]/).at(-1))}:${Number(line)} ${icon("ArrowUpRight",12)}</button>`;
const locationLink = c=>c.file && c.line ? openSource(c.file,c.line):esc(c.location);
const control = (type, glyph, title, primary=true)=>`<button class="${primary?"primary":"secondary"}" data-action="${type}" data-identity="${esc(state.identity)}">${icon(glyph,13)} ${title}</button>`;
function liveInstruction(c) {
  const i=c.instruction;
  if (!i?.mnemonic) return "";
  const asm=[i.mnemonic,i.operands].filter(Boolean).join(" ");
  const quote=[c.pc,asm,c.location].join(" · ");
  return `<button class="live-code" data-action="cite" data-value="${esc(quote)}" title="${pxText("引用当前指令")}">
    <code>${esc(i.bytes)}</code><code>${esc(asm)}</code></button>`;
}
function livePlan(c) {
  const rows=assistant.comparison(previous,c);
  const changed=rows.filter(row=>row.changed);
  const title=rows.length?`#${previous.stop} → #${c.stop}`:pxText("停机 #{0}",c.stop);
  return `<header><b>${icon(rows.length?"GitCompareArrows":"ArrowPC",15,"purple")} ${esc(title)}</b>
      <small>${rows.length?changed.length+pxText(" 项变化"):esc(c.reason)}</small><span class="spacer"></span>
      ${tool("history","History",pxText("查看会话记录"),"",15)}</header>
    ${liveInstruction(c)}
    ${changed.length?`<dl class="live-diff">${changed.map(({kind,name,old,value})=>
      `<dt>${esc(kind)} · ${esc(name)}</dt><dd>${esc(old)} → <strong>${esc(value)}</strong></dd>`).join("")}</dl>`:
      `<small>${rows.length?pxText("两次停机共有的读数均未变化。"):pxText("下一次停机时自动对比寄存器和变量。")}</small>`}
    <div class="actions">${control("aiStep","Into",pxText("单步并对比"))}
      ${control("aiContinue","Resume",pxText("运行到下个断点"),false)}</div>`;
}
function plan(){
  const c=current;
  if (c.local) return `<b>${pxText("{0} ELF 文件信息",icon("FileBinary",15,"cyan"))}</b>
    <dl>${[[pxText("目标"),c.core+" · "+activeTarget.access],[pxText("指令集"),c.image.isa],["ELF",c.image.name],[pxText("源码映射"),c.image.mapped]]
        .filter(([,v])=>v!=null).map(([label,value])=>`<dt>${label}</dt><dd title="${esc(value)}">${esc(value)}</dd>`).join("")}</dl>
    <div class="actions">${control("snapshot","Braces",pxText("查看 ELF 快照"),false)}</div>`;
  if(c.attached)return `<b>${pxText("{0} 仅附加",icon("Cable",16,"cyan"))}</b>
    <p>${pxText("探针已连接。内存、RTT 和采样按需读取。手动暂停后可查看 PC、寄存器并启用断点。")}</p>
    <div class="actions">${control("pause","Pause",pxText("暂停目标"))}</div>`;
  if(c.running){
    const ai=state.owner==="ai";
    return `<b>${icon("Activity",16,"cyan")} ${ai&&!c.hardware?pxText("运行至 PWM 入口"):pxText("目标运行中")}</b>
      <p>${ai&&!c.hardware?pxText("命中临时断点后自动交还控制权。"):pxText("停机后自动记录前后变化。")}</p>
      <div class="actions">${control("pause","Pause",ai?pxText("接管并暂停"):pxText("暂停"))}</div>`;
  }
  if(c.hardware)return livePlan(c);
  const rows=assistant.comparison(previous,c);
  const entry=c.file?.endsWith("pwm.c")&&c.line===54;
  const status=state.plan==="taken"?pxText("已接管"):entry?pxText("已到 PWM 入口"):
    !c.enabled?pxText("PWM 已关断"):state.canPropose?pxText("验证 PWM 关断"):pxText("跟踪控制流");
  const next=state.canPropose
    ? pxText("运行至 {0}，再单步核对使能位。",openSource("pwm.c",54))
    : entry?pxText("单步执行清零语句，检查使能位与软件标志。"):
      !c.enabled&&c.flag?pxText("单步检查软件标志写回。"):pxText("单步并对比两个停点的控制位。");
  return `<header><b>${icon(rows.length?"GitCompareArrows":"ArrowPC",16,"purple")} ${status}</b>
      <span class="spacer"></span><small>${rows.length?`#${previous.stop} → #${c.stop}`:pxText("单次执行")}</small>
      ${tool("history","History",pxText("查看会话记录"), "", 15)}</header>
    ${rows.length?`<div class="diff">${rows.map(({name,old,value,changed})=>
      `<div class="${changed?"changed":""}"><code>${name}</code><code>${old} → ${value}</code></div>`).join("")}</div>`:
      `<div class="plan-status"><span class="dot"></span> ${pxText("停机 #{0}",c.stop)} <span>·</span> <code>EN = ${Number(c.enabled)}</code></div>`}
    <p>${next}</p>
    <div class="actions">
      ${state.canPropose?control("approve","Resume",pxText("运行到 PWM 入口")):""}
      ${control("aiStep","Into",pxText("单步并对比"),!state.canPropose)}
      ${state.canPropose?"":control("pwm-register","CircuitBoard",pxText("外设对比"),false)}
    </div>`;
}
function showHistory(){
  const rows=(state.log||[]).map(({who,action,stop})=>`<tr><td>${stop!=null?"#"+stop:"—"}</td><td>${esc(who)}</td><td>${esc(action)}</td></tr>`);
  modal(pxText("会话记录 · {0}",activeTarget.core),rows.length?
    `<table class="data-table"><thead><tr><th>${pxText("停点")}</th><th>${pxText("操作方")}</th><th>${pxText("动作")}</th></tr></thead><tbody>${rows.join("")}</tbody></table>`:pxText("等待新的操作"));
}
function displayTurn(m) {
  return `<div class="turn"><div class="ask"><small>${esc(m.stamp)}</small> ${esc(m.question)}
    ${m.items.length?`<small class="quoted" title="${esc(m.items.map(i=>i.text).join("\n"))}">${m.items.map(i=>i.kind).join(" · ")}</small>`:""}
    </div><p>${esc(m.reply)}</p></div>`;
}
function ai(){
  const c=current;
  const prompts=c.local?[pxText("解释当前指令"),pxText("查看 ELF 文件信息")]:
    c.hardware?(c.running?[pxText("查看 RTT"),pxText("查看内存"),pxText("分析波形")]:[pxText("解释当前指令"),pxText("查看变量"),previous?pxText("对比上次停机"):pxText("查看 ELF 文件信息"),pxText("查看 RTT"),pxText("分析波形")]):
    [pxText("解释当前指令"),pxText("查看调用栈"),previous?pxText("对比上次停机"):pxText("分析过流波形")];
  const stamp=c.local?c.pc:c.attached?pxText("仅附加"):c.running?pxText("运行中"):"#"+c.stop;
  const atStop=messages.filter(m=>m.stamp===stamp);
  const head=`<div class="ai-location">${icon("List",16)} <b>${pxText("调试记录")}</b>
    <small>${c.hardware?pxText("本地快照分析"):pxText("本地演示")}</small><span class="divider"></span>
    ${!c.running?`${locationLink(c)}${c.file?`<code>${esc(c.pc)}</code>`:""}`:c.attached?pxText("仅附加"):pxText("目标运行中")}
    <span class="spacer"></span>${state.chatAvailable && (c.hardware||!c.running)?`<button class="link chat-tool" data-action="chat-prompt" title="${pxText("复制提问，在 VS Code Chat 中使用 #probeX 读取现场")}">#probeX</button>`:""}
    ${messages.length?tool("conversation","History",pxText("本次会话的提问记录"),"",14)+tool("clear-chat","Trash2",pxText("清空对话"),"",14):""}
    ${tool("handoff","Copy",pxText("复制会话摘要与证据"),"",14)}</div>`;
  const hints=c.running||c.local||c.hardware?"":`<div class="ai-links">
      ${c.sample?.time_ms!=null?`<button class="link" data-action="peak">${pxText("{0} {1} ms 波形",icon("Activity",14),esc(c.sample.time_ms))}</button>`:""}
      <button class="link" data-action="inspect-pwm">${icon("Cpu",14)} PWM_CTRL.EN = ${Number(c.enabled)}</button>
      <button class="link" data-action="tab" data-value="rtt">${icon("Terminal",14)} RTT</button></div>`;
  return `<div class="assist">
    <div class="conversation">${head}
      <div id="messages" aria-live="polite">${atStop.map(displayTurn).join("")}
        ${!atStop.length?`<div class="reading"><p>${esc(assistant.summary(c))}</p>${hints}</div>`:""}
      </div>
      <div class="suggestions">
      ${evidence.length?evidence.map((item,i)=>
        `<button class="attached" data-action="clear-evidence" data-value="${i}" title="${pxText("移除 · {0}",esc(item.text))}"><b>${item.kind}${item.stop!=null?" #"+item.stop:""}</b> <span>${esc(item.text)}</span>${icon("X",12)}</button>`).join(""):
        prompts.map(p=>`<button data-action="quick" data-value="${p}">${p}</button>`).join("")}
      </div>
      <form id="ask">${tool("snapshot","Braces",pxText("查看共享上下文"))}<input id="prompt" placeholder="${evidence.length?pxText("Enter 分析所选证据，或补充问题…"):c.local?pxText("询问当前指令或 ELF 文件…"):c.attached?pxText("询问内存、RTT 或采样窗口…"):c.hardware?pxText("询问 PC、寄存器、变量或停机差异…"):pxText("询问当前停机、寄存器或波形…")}" aria-label="${pxText("输入问题")}" maxlength="800" value="${esc(draft)}">
      <button type="submit" class="primary" data-action="send">${icon("SendHorizontal",14)} ${evidence.length?pxText("分析"):pxText("发送")}</button></form>
    </div>
    <section class="request">${plan()}</section>
  </div>`;
}
function ask(){
  const question=draft.trim()||(evidence.length?pxText("分析所选证据"):pxText("分析当前现场"));
  const stamp=current.local?current.pc:current.attached?pxText("仅附加"):current.running?pxText("运行中"):"#"+current.stop;
  messages.push({question,stamp,items:evidence,reply:assistant.answer(question,evidence,current,previous)});
  draft="";evidence=[];
  renderPanel();
  $("#prompt").focus();
}
function attachEvidence(text,windowId,rtos,parts){
  if(!inlineAI)return host.postMessage({type:"evidence",text,windowId,rtos,parts,generation:state.scene.generation});
  evidence=evidence.filter(e=>e.text!==text);
  evidence.push({...assistant.evidence(String(text),current),windowId});
  showTab("ai");
  $("#prompt").focus();
}
function handoff(){
  const text=JSON.stringify({
    mode:current.hardware?"hardware":current.local?"local_elf":"simulation",
    probe:activeTarget.probe?.name, core:current.core, access:activeTarget.access, image:current.image,
    scene:state.snapshot?JSON.parse(assistant.snapshotText(state)):{phase:state.scene.phase},
    changes:assistant.comparison(previous,current), conversation:messages, references:evidence, actions:state.log
  },null,2);
  host.postMessage({type:"copy",text});
  toast(pxText("已复制会话摘要、对比与引用"));
}
let historyScope,historyFrame;
function renderHistory(panel){
  const available=state.stopTitle && !state.transient?["registers"]:[];
  if(state.stopTitle && Object.keys(current.variables??{}).length)available.push("watch");
  if(state.windows.length)available.push("scope","sampling");
  if(state.transient && state.cpu?.reading)available.push("details");
  if(!available.length)available.push("timeline");
  if(!available.includes(tab))tab=available[0];
  historyFrame??=state.windows[0];
  const title=waveTab()?state.title:state.stopTitle;
  const choose=waveTab() && state.windows.length>1;
  panel.classList.add("history");
  panel.innerHTML=`<div class="panel-head"><div class="panel-tabs">
    ${available.map(key=>`<button class="${key===tab?"chosen":""}" aria-pressed="${key===tab}" data-action="tab" data-value="${key}">${icon(tabs[key][0],15)}${key==="watch"?pxText("全局变量"):tabs[key][1]}</button>`).join("")}
    </div><strong title="${esc(title)}">${esc(title)}</strong>
    ${choose?`<select id="saved-window" aria-label="${pxText("已保存的采样窗口")}">${state.windows.map((f,i)=>`<option value="${i}" ${f===historyFrame?"selected":""}>${state.recording?new Date(f.time).toLocaleTimeString():i?pxText("引用"):pxText("最新")} #${f.id}</option>`).join("")}</select>`:""}
    <button class="link" ${state.recording||state.transient?"hidden":""} data-action="openJson">${pxText("查看 JSON {0}",icon("ArrowUpRight",13))}</button></div><div id="panel-content"></div>`;
  if(tab==="timeline"){
    $("#panel-content").innerHTML="";
    return;
  }
  if(tab==="details"){
    $("#panel-content").innerHTML=window.registerDetails.render();
    window.registerDetails.mount();
    return;
  }
  if(!waveTab()){
    const view=tab==="watch"?window.monitorTools:window.liveTools;
    $("#panel-content").innerHTML=view.render(tab,state.instruments);
    view.mount(state.instruments);
    return;
  }
  if(choose)$("#saved-window").onchange=e=>{
    historyFrame=state.windows[e.target.selectedIndex];
    renderPanel();
  };
  historyScope??=createLiveScope("history");
  const sampleVariables=historyFrame.channels.map((name,i)=>({
    name,address:Number(historyFrame.addresses[i]),type:historyFrame.types[i]
  }));
  $("#panel-content").innerHTML=historyScope.render(tab,{
    sampleVariables,generation:historyFrame.id,capture:historyFrame
  },"archive");
  historyScope.mount();
}
function instrumentTab(key){
  const [i,title]=tabs[key];
  const chosen=key===tab && !!state;
  return `<button class="${chosen?"chosen":""}" aria-pressed="${chosen}" data-action="tab" data-value="${key}"${key==="rtos"?` title="RTOS Awareness · ${esc(state.instruments.rtos.label)}"`:""}>${icon(i,15)}${title}</button>`;
}
function renderPanel(){
  historyScope?.dispose();
  window.liveScope?.dispose();
  const panel=$("#panel");
  panel.classList.toggle("history",!!activeTarget?.archived);
  if(!state){
    panel.innerHTML=`<div class="panel-head"><div class="panel-tabs">${instrumentTab("timeline")}</div></div>
      <div class="idle"><img src="${document.body.dataset.logo}" width="28" height="28" alt=""><b>${pxText("ProbeX 调试工具")}</b>
      <button class="primary" data-action="configure">${pxText("{0} 配置探针、设备与 ELF",icon("Settings",14))}</button></div>`;
    scope.mount();
    return;
  }
  if(activeTarget.archived)return renderHistory(panel);
  if(state.memoryEditor){
    tab="memory";
    panel.innerHTML='<div id="panel-content"></div>';
    $("#panel-content").innerHTML=window.liveTools.render(tab,state.instruments,session.scene.phase);
    window.liveTools.mount(state.instruments);
    return;
  }
  const available=current.local?{timeline:tabs.timeline,ai:tabs.ai}:{...tabs};
  if(!inlineAI&&!current.local)delete available.ai;
  delete available.registers; // Only archived sessions keep the register list here.
  if(!window.registerDetails.active)delete available.details;
  if(!current.hardware)delete available.watch;
  if(!current.hardware || !state.instruments?.rtos)delete available.rtos;
  if(!Object.hasOwn(available,tab))tab=current.local?"ai":"scope";
  const detachable=current.hardware && ["scope","rtt"].includes(tab);
  const control=floatingTab?["dockTool","PanelBottom",pxText("重新停靠")]:
    elsewhere()?["focusTool","ExternalLink",pxText("定位窗口")]:["floatTool","ExternalLink",pxText("独立窗口")];
  panel.innerHTML=`<div class="panel-head"><div class="panel-tabs">${floatingTab?instrumentTab(tab):Object.keys(available).map(instrumentTab).join("")}</div>
    ${detachable?`<button class="float-tool" data-action="${control[0]}" title="${control[2]}">${icon(control[1],14)} ${control[2]}</button>`:""}
    <span class="context-label">${esc([current.probe,activeTarget.core,activeTarget.access].filter(Boolean).join(" · "))}</span>
    <button class="snapshot" data-action="snapshot" title="${pxText("查看调试数据")}"></button>
  </div><div id="panel-content"></div>`;
  updateStatus();
  const content=$("#panel-content");
  if(elsewhere()){
    content.innerHTML=`<div class="idle"><b>${tabs[toolKey()][1]} · ${pxText("已在独立窗口中显示")}</b>
      <button class="primary" data-action="dockTool">${pxText("重新停靠")}</button></div>`;
    return;
  }
  if(tab==="details"){
    content.innerHTML=window.registerDetails.render();
    window.registerDetails.mount();
    return;
  }
  if(current.hardware && tab!=="ai"){
    const view=waveTab()?window.liveScope:tab==="watch"?window.monitorTools:tab==="rtos"?window.rtosTools:window.liveTools;
    content.innerHTML=view.render(tab,state.instruments,session.scene.phase);
    view.mount(state.instruments);
  }else{
    const inspect=["memory","rtt"].includes(tab);
    content.innerHTML=inspect?window.inspectPanel.render(tab,session.scene):
      tab==="scope"?scope.chart():tab==="sampling"?scope.config():tab==="ai"?ai():protocol();
    if(inspect)window.inspectPanel.mounted();
  }
  if(tab==="ai"){
    const messagesPane=$("#messages");
    messagesPane.scrollTop=messagesPane.scrollHeight;
    if(evidence.length)$(".suggestions").scrollLeft=$(".suggestions").scrollWidth;
  }
  if(!current.hardware)scope.mount();
  $(".panel-tabs .chosen")?.scrollIntoView({block:"nearest",inline:"nearest"});
}
function updateStatus(){
  const button=$(".snapshot");
  if(!button)return;
  const s=session.scene;
  button.disabled=!current.hardware&&!activeTarget.local&&s.phase!=="paused";
  if(activeTarget.local){button.textContent=pxText("本地 ELF · 只读预览");return}
  button.innerHTML=`<i class="dot"></i>${current.hardware?"":pxText("模拟 · ")}${s.phase==="paused"?pxText("停机 #{0}",esc(s.stop)):s.phase==="attached"?pxText("仅附加"):pxText("运行中")}`;
}
function showTab(next){
  if(next==="timeline")return host.postMessage({type:"timeline"});
  if(!Object.hasOwn(tabs,next))return;
  tab=next;
  host.setState({...host.getState(),tab});
  closeModal();
  renderPanel();
}
window.addEventListener("message",({data})=>{
  if(data.type==="layout"){
    if(!state || floatingTab || data.generation!==state.scene.generation)return;
    const prior=elsewhere();
    openTools=data.open;
    if(data.dock){
      restoreTool(data.dock,data.prefs);
      showTab(data.dock);
    }else if(prior!==elsewhere())renderPanel();
  }else if(data.type==="peripheralDetail"){
    if(state?.scene.generation===data.generation)window.registerDetails.peripheral(data);
  }else if(data.type==="memoryPage"){
    if(!current?.hardware || data.generation!==state.scene.generation || data.identity!==state.identity)return;
    Object.assign(state.instruments,{memory:data.memory,memoryInterval:data.memoryInterval});
    if(data.error)toast(data.error);
    if(tab==="memory")window.liveTools.update(state.instruments);
  }else if(data.type==="watch"){
    if(!current?.hardware || data.generation!==state.scene.generation || data.identity!==state.identity)return;
    Object.assign(state.instruments,{watch:data.watch,protocol:data.protocol});
    if(tab==="watch")window.monitorTools.update(state.instruments);
    if(tab==="protocol")window.liveTools.update(state.instruments);
  }else if(data.type==="instruments"){
    if(!current?.hardware || data.instruments.generation!==state.scene.generation)return;
    const error=data.instruments.error;
    if(error && error!==state.instruments?.error)toast(error);
    const channelsChanged=state.instruments.signalRevision!==data.instruments.signalRevision;
    state.instruments=data.instruments;
    state.snapshot=data.snapshot;
    current.instruments=data.instruments;
    if(elsewhere())return window.liveScope.remember(data.instruments);
    if(channelsChanged && waveTab())renderPanel();
    else if(waveTab())window.liveScope.update(data.instruments,session.scene.phase);
    else {
      if(floatingTab!=="rtt")window.liveScope.remember(data.instruments);
      if(tab==="watch")window.monitorTools.update(data.instruments);
      else if(tab==="rtos")window.rtosTools.update(data.instruments);
      else if(tab!=="ai")window.liveTools.update(data.instruments);
    }
  }else if(data.type==="end"){
    openTools=[];
    historyFrame=undefined;
    activeTarget=session=state=null;
    messages=[];draft="";evidence=[];current=previous=lastPause=null;
    closeModal();renderPanel();
  }else if(data.type==="state"){
    if(activeTarget?.archived && !data.target.archived)historyFrame=undefined;
    const next=assistant.context(data);
    const changed=current?.session!==next.session;
    const sameStop=!changed && state.scene.stop===data.scene.stop && state.scene.phase===data.scene.phase;
    if(changed){window.registerDetails.reset();window.liveTools.reset();window.monitorTools.reset();window.rtosTools.reset();messages=[];draft="";evidence=[];current=previous=lastPause=null;closeModal()}
    if(!sameStop && $("#dialog").open && $("#packet"))closeModal();
    current=next;
    if(next.hardware && next.running && !lastPause && next.lastStop) {
      const stop=next.lastStop;
      lastPause=assistant.context({...data,scene:{...data.scene,...stop,phase:"paused",stop:stop.stop_id},snapshot:JSON.stringify(stop)});
    }
    if(!next.running && !next.local){
      if(lastPause?.stop!==next.stop) previous=next.previous||lastPause;
      lastPause=next;
    }
    state=data;activeTarget=data.target;
    if(data.open)openTools=data.open;
    if(changed && data.floatingTab){
      tab=floatingTab=data.floatingTab;
      restoreTool(tab,data.prefs);
    }
    if(changed && !floatingTab && current.hardware && !activeTarget.archived)window.sendLive({type:"memorySymbols"});
    session={scene:data.scene,generation:data.scene.generation};
    if(!current.local&&!current.hardware)window.inspectPanel.observe(data.scene);
    if(current.hardware && !changed){
      updateStatus();
      if(elsewhere())return window.liveScope.remember(data.instruments);
      if(waveTab()){window.liveScope.update(data.instruments,data.scene.phase);return}
      if(tab==="watch"){window.monitorTools.update(data.instruments);return}
      if(tab==="rtos"){window.rtosTools.update(data.instruments);return}
      if(["memory","rtt","protocol"].includes(tab)){window.liveTools.update(data.instruments);return}
      if(sameStop)return;
    }
    // Keep the plot, unsaved sample settings, and cursor intact during native stepping.
    if(!changed && !current.hardware && (["scope","sampling","protocol"].includes(tab)||sameStop&&tab!=="ai")){
      updateStatus();return;
    }
    const typing=document.activeElement.id==="prompt";
    renderPanel();
    if(typing)$("#prompt")?.focus();
  }else if(data.type==="inspectRegister"){
    if(data.generation===state?.scene.generation && data.stop===state.cpu?.reading?.stop)
      window.registerDetails.choose(data.name);
  }else if(data.type==="memorySymbols"){
    if(current?.hardware && data.generation===state.scene.generation)window.liveTools.memorySymbols(data.entries);
  }else if(data.type==="selectSymbol"){
    if(!current?.hardware || data.generation!==state?.scene.generation)return;
    showTab("memory");
    window.liveTools.openAddress(data);
  }else if(data.type==="inlineAI"){
    inlineAI=true;
    if(data.text)attachEvidence(data.interval?data.text+"\n"+assistant.intervalSummary(data.interval):data.text,data.windowId);else showTab("ai");
  }else if(data.type==="tab"){
    const {recall}=data;
    if(recall && recall.generation!==state?.scene.generation)return;
    if(data.tab==="watch" || data.tab==="variables"){
      window.monitorTools.select(data.tab==="variables"?"stop":"live");
      return showTab("watch");
    }
    if(data.tab==="rtos" && recall){
      if(recall.time!==state.instruments?.rtos?.time)return toast(pxText("RTOS 已刷新，原读数保留在调试记录中"));
      if(tab!=="rtos")showTab("rtos");
      return window.rtosTools.reveal(recall);
    }
    showTab(data.tab);
    if(recall)window.liveScope.recall(recall);
  }
  else if(data.type==="evidence"&&state)attachEvidence(data.text);
});
document.addEventListener("input",e=>{if(e.target.id==="prompt")draft=e.target.value});
document.addEventListener("submit",e=>{
  if(e.target.id==="ask"){e.preventDefault();ask()}
});
document.addEventListener("click",e=>{
  const button=e.target.closest("[data-action]");
  if(!button){if(e.target===$("#dialog"))closeModal();return}
  const {action,value,file,line,identity}=button.dataset;
  switch(action){
    case "focusTool":case "dockTool":case "floatTool":
      return window.sendLive({type:action,tab:toolKey(),prefs:elsewhere()?undefined:preferences()});
    case "chat-prompt":{
      const question=draft.trim() || (current.local?pxText("解释当前 ELF 指令与源码映射。"):pxText("对比当前和上一次停机，结合源码与汇编解释原因和下一步。"));
      const input=evidence.length?`
${pxText("引用")}
${evidence.map(e=>e.stop!=null?`#${e.stop} · ${e.text}`:e.text).join("\n")}`:"";
      host.postMessage({type:"copy",text:"#probeX "+question+input});
      return toast(pxText("已复制提问，粘贴到 VS Code Chat 以读取当前现场"));
    }
    case "openJson":return host.postMessage({type:action});
    case "saveSnapshot":window.sendLive({type:action,text:$("#packet").value});return closeModal();
    case "configure":case "pause":return host.postMessage({type:action});
    case "approve":case "aiStep":case "aiContinue":return host.postMessage({type:action,identity});
    case "open":return host.postMessage({type:"open",file,line:Number(line)});
    case "close":return closeModal();
    case "copy":host.postMessage({type:"copy",text:$(".csv").value});return closeModal();
    case "tab":return showTab(value);
    case "send":return; // Handled by the submit event.
    case "snapshot":
      if(!state.snapshot)return toast(pxText("暂停后可查看快照"));
      return modal(current.local?pxText("ELF 快照"):current.attached?pxText("只读快照 · 仅附加"):current.running?pxText("只读快照 · 运行中"):pxText("只读快照 · #{0}",session.scene.stop),`<textarea class="csv" id="packet" readonly>${esc(assistant.snapshotText(state))}</textarea>`);
    case "reg-copy":host.postMessage({type:"copy",text:value});return toast(pxText("已复制 {0}",value));
    case "cite":return attachEvidence(value,undefined,undefined,button.dataset.parts && JSON.parse(button.dataset.parts));
    case "clear-evidence":
      if(evidence.splice(Number(value),1)[0]?.windowId!=null)window.sendLive({type:"citeWindow",id:null});
      return renderPanel();
    case "clear-chat":messages=[];return renderPanel();
    case "quick":draft=value;return ask();
    case "history":return showHistory();
    case "conversation":return modal(pxText("本次会话的提问记录"),messages.map(displayTurn).join(""));
    case "handoff":return handoff();
    case "inspect-pwm":case "pwm-register":return host.postMessage({type:"exampleRegister",name:"PWM_CTRL",generation:session.generation});
    case "peak":scope.evidence();return showTab("scope");
    default:return current?.hardware?window.liveTools.action(button):scope.action(action,value);
  }
});
probeXLocale.onChange(()=>{
  tabs=tabLabels();
  $("#panel").setAttribute("aria-label",pxText("调试面板"));
  probeXLocale.refresh($("#panel"),renderPanel);
});
renderPanel();
host.postMessage({type:"ready"});
