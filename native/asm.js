"use strict";

// The host owns source editors, breakpoints and execution. Only the browsing cursor
// and display preferences belong to this editor group.
const host = acquireVsCodeApi();
const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const hex = value => "0x" + value.toString(16).toUpperCase().padStart(8, "0");
const basename = file => file.split(/[\\/]/).pop();
const mapped = row => !!(row?.file && row.line);
const locationName = row => mapped(row) ? basename(row.file) + ":" + row.line : pxText("无源码映射");
const post = (type, address) => host.postMessage({type, address});
const byAddress = new Map();
const labels = new Map();
const sources = new Map();
const lineAddresses = new Map();
const groupOf = row => mapped(row) ? lineAddresses.get(row.file)?.get(row.line) : undefined;
let rows = [], symbols = [], functions = [], state = {}, selected, offline, local, thumb, pinned = false;
let decoder, mixed, traceAddresses, changed = new Set(), bound = new Set();
let breakpoints = new Set(), instructionBreaks = new Set();

probeXLocale.mount($("#asm"),pxText=>`
  <header>
    <div class="modes" role="group" aria-label="${pxText("显示方式")}">
      <button data-mode="mixed" title="${pxText("按 DWARF 行号插入源码")}">${pxText("混排")}</button>
      <button data-mode="asm" title="${pxText("仅显示 ELF 反汇编")}">${pxText("反汇编")}</button>
    </div>
    <button id="pin" aria-label="${pxText("固定或跟随汇编位置")}"></button>
    <form id="jump">
      ${icon("Search", 13)}
      <input placeholder="${pxText("地址 / 函数")}" aria-label="${pxText("跳转到地址或符号")}" title="${pxText("跳转到地址或符号 (Ctrl+G)")}" spellcheck="false" autocomplete="off" role="combobox" aria-controls="functions" aria-expanded="false">
      <div id="functions" role="listbox" hidden></div>
    </form>
    <button id="pc" title="${pxText("返回当前停机指令")}">${icon("Crosshair", 15)} PC</button>
    <button id="stepInstruction" aria-label="${pxText("单指令")}"></button>
    <button id="trace" title="${pxText("查看最近停机和单步记录")}" aria-label="${pxText("停机记录")}" aria-expanded="false">${icon("History", 15)}<span></span></button>
    <button id="ai" title="${pxText("将选中指令加入调试记录")}" aria-label="${pxText("将选中指令加入调试记录")}">${icon("NotePlus", 15)}</button>
  </header>
  <div id="info">
    <button id="configure" title="${pxText("ProbeX · 更换设备或 ELF")}">${icon("FileBinary", 14)}<span></span>${icon("ChevronDown", 12)}</button>
    <span id="core"></span><span id="arch"></span>
    <button id="symbol" hidden></button>
    <span id="status"></span>
  </div>
  <div id="columns" aria-label="${pxText("断点与指令列")}">
    <button id="linePoint" disabled title="${pxText("切换所选指令所在行的源码断点")}">${pxText("行")}</button>
    <button id="instructionPoint" disabled title="${pxText("切换所选地址的指令断点")}">${pxText("址")}</button>
    <span class="addr"><small>${pxText("地址")}</small></span><span class="bytes"><small>${pxText("机器码")}</small></span>
    <span class="mnemonic"><small>${pxText("指令")}</small></span><small>${pxText("操作数")}</small><span class="subset"><small>ISA</small></span>
  </div>
  <div id="listing" role="region" aria-label="${pxText("指令列表，方向键选择，回车定位源码")}" tabindex="0">
    <div id="canvas"><div id="rows"></div></div>
  </div>
  <footer>
    <button id="source" title="${pxText("在 VS Code 中显示所选指令的源码")}"></button>
    <div id="sequence" hidden>
      <button id="prev" title="${pxText("同一源码行的上一条指令")}">${icon("ArrowLeft", 13)}</button>
      <span id="ordinal"></span>
      <button id="next" title="${pxText("同一源码行的下一条指令")}">${icon("ArrowRight", 13)}</button>
    </div>
    <span id="detail"></span>
  </footer>
  <div id="history" hidden></div>
  <div id="message" role="status" hidden></div>`);

const listing = $("#listing");
const search = $("#jump input");
let timer;
function notify(text) {
  $("#message").textContent = text;
  $("#message").hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => $("#message").hidden = true, 2600);
}

// A flat list of symbol, source and instruction rows keeps scrolling continuous,
// even when many instructions share a single DWARF line. Only mount visible rows.
const SYMBOL = 0, SOURCE = 1, INSTRUCTION = 2;
const items = [];
let positions, start = -1, end, height;
function indexRows() {
  items.length = 0;
  positions = new Uint32Array(rows.length);
  rows.forEach((row, i) => {
    if (labels.has(row.address) || row.symbolLabel) items.push(i * 3 + SYMBOL);
    if (mixed && mapped(row) && !sameLine(row, rows[i - 1])) items.push(i * 3 + SOURCE);
    positions[i] = items.length;
    items.push(i * 3 + INSTRUCTION);
  });
  $("#canvas").style.height = items.length * height + "px";
  $('[data-mode="mixed"]').setAttribute("aria-pressed", mixed);
  $('[data-mode="asm"]').setAttribute("aria-pressed", !mixed);
}
function sameLine(a, b) {
  return mapped(a) && a.file === b?.file && a.line === b.line;
}
function operandMarkup(text) {
  return esc(text).replace(/(#[+-]?(?:0x[\da-f]+|\d+)|\b(?:0x[\da-f]+|\d+)\b)/gi, '<span class="imm">$1</span>');
}
function sourceMarkup(text, file) {
  if (text == null) return bound.has(file) ? pxText("打开源码…") : pxText("关联源码…");
  const tokens = text.slice(0, 500).match(/\/\/.*$|"(?:[^"\\]|\\.)*"|\w+|./g) || [];
  return tokens.map((token, i) => {
    const cls = token.startsWith("//") ? "comment" :
      /^(if|else|while|for|return|static|const|void|bool|float|int|uint\d+_t)$/.test(token) ? "keyword" :
      /^([A-Z_]+|true|false|\d+)$/.test(token) || token.startsWith('"') ? "imm" :
      /^\w+$/.test(token) && tokens[i + 1] === "(" ? "callee" : "";
    return cls ? `<span class="${cls}">${esc(token)}</span>` : esc(token);
  }).join("");
}
const canSet = address => !offline && state.phase !== "detached" &&
  (local || !traceAddresses || traceAddresses.has(address));
function pointButton(row, group) {
  const first = group?.[0] === row.address;
  const line = !offline && group && breakpoints.has(group[0]);
  const exact = instructionBreaks.has(row.address);
  const sourceTitle = (line ? pxText("移除") : pxText("添加")) + pxText("源码断点 · ") + locationName(row);
  const addrTitle = (exact ? pxText("移除") : pxText("添加")) + pxText("指令断点 · ") + hex(row.address);
  const enabled = canSet(row.address);
  const why = offline ? pxText("离线浏览") : state.phase === "detached" ? pxText("会话已结束") : pxText("不在模拟轨迹中");
  return (first ? `<button class="gutter" data-breakpoint="${row.address}" tabindex="-1" ${enabled ? "" : "disabled"}
      title="${esc(enabled ? sourceTitle : why)}" aria-pressed="${line}"><i class="${line ? "bp" : ""}"></i></button>` :
      '<span class="indent"></span>') +
    `<button class="gutter addr-point" data-instruction="${row.address}" tabindex="-1" ${enabled ? "" : "disabled"}
      title="${enabled ? addrTitle : why}" aria-pressed="${exact}"><i class="${exact ? "ibp" : ""}"></i></button>`;
}
function viewRow(item, focus) {
  const row = rows[Math.floor(item / 3)];
  const {address, bytesHex, mnemonic, operands, branchTarget, file, line, size, isaExt} = row;
  if (item % 3 === SYMBOL) {
    const name = labels.get(address) || row.symbolLabel;
    return `<div class="symbol" title="${esc(name)}">&lt;${esc(name)}&gt;:</div>`;
  }
  if (item % 3 === SOURCE) {
    const source = sources.get(file)?.[line - 1]?.trim();
    const active = sameLine(row,focus);
    const dirty = changed.has(file);
    return `<button class="mixed-line${active ? " related" : ""}" data-go="${active ? selected : address}"
      title="${esc(file)}:${line}${dirty ? pxText(" · 已编辑，行号仍来自 ELF") : ""}\n${esc(source?.slice(0,500))}">
      <span>${dirty ? icon("TriangleAlert",12) : ""}${esc(locationName(row))}</span>
      <code>${sourceMarkup(source,file)}</code></button>`;
  }
  const atPc = address === state.pc;
  const isSelected = address === selected;
  const linked = !isSelected && sameLine(row, focus);
  const group = groupOf(row);
  const source = mapped(row) ? file + ":" + line : pxText("无源码映射");
  const title = [hex(address), mnemonic + " " + (operands || ""), bytesHex, isaExt, size + " B", source].filter(Boolean).join(" · ");
  const branch = byAddress.has(branchTarget);
  const op = branch ? operands.replace(/0x[\da-f]+\s*(?=<)/i, "") : operands || "";
  return `<div class="instruction${atPc ? " active" : ""}${isSelected ? " selected" : ""}${linked ? " linked" : ""}"
      data-address="${address}" title="${esc(title)}" aria-current="${atPc}">
    ${pointButton(row,group)}
    <span class="pc-marker">${atPc ? icon("ArrowPC", 14) : ""}</span>
    <span class="addr">${hex(address).slice(2)}</span><span class="bytes">${esc(bytesHex)}</span>
    <span class="mnemonic">${esc(mnemonic)}</span>
    ${branch ? `<button class="branch" data-go="${branchTarget}" title="${pxText("跳转到 {0} · {1}",hex(branchTarget),esc(operands))}"><span>${esc(op)}</span>${icon("ArrowUpRight", 12)}</button>` :
      `<span class="operands">${operandMarkup(op)}</span>`}
    <small class="subset">${esc(isaExt)}</small>
  </div>`;
}
function paint(force = false) {
  const top = Math.max(0, Math.floor(listing.scrollTop / height) - 12);
  const bottom = Math.min(items.length, Math.ceil((listing.scrollTop + listing.clientHeight) / height) + 12);
  if (!force && start === top && end === bottom) return;
  start = top;
  end = bottom;
  const focus = rows[byAddress.get(selected)];
  $("#rows").style.top = start * height + "px";
  $("#rows").innerHTML = items.slice(start, end).map(item => viewRow(item, focus)).join("");
}
function functionAt(address) {
  let lo = 0, hi = functions.length;
  while (lo < hi) {
    const mid = (lo+hi)>>>1;
    if (functions[mid].address <= address) lo = mid+1;
    else hi = mid;
  }
  const fn = functions[lo-1];
  if (fn && (fn.address===address || fn.address+fn.size>address)) return fn;
}
function render(center = false) {
  const index = byAddress.get(selected);
  const focus = rows[index];
  if (!focus) return;
  if (center) {
    const before = Math.floor(listing.clientHeight / height / 2);
    listing.scrollTop = (positions[index] - before) * height;
  }
  const group = groupOf(focus);
  const fn = functionAt(selected);
  $("#symbol").hidden = !fn;
  if (fn) {
    $("#symbol").dataset.go = fn.address;
    $("#symbol").textContent = (fn.displayName??fn.name) + (fn.address===selected ? "" : "+0x"+(selected-fn.address).toString(16).toUpperCase());
    $("#symbol").title = pxText("定位函数入口 · {0} {1}",fn.name,hex(fn.address));
  }
  const dirty = changed.has(focus.file);
  $("#source").disabled = !group;
  $("#source").classList.toggle("dirty",dirty);
  const label = dirty ? pxText("已改动 · ") : group && !bound.has(focus.file) ? pxText("关联 ") : "";
  $("#source").innerHTML = icon(dirty ? "TriangleAlert" : "FileCode", 14) + "<span>" + esc(label + locationName(focus)) + "</span>";
  $("#source").title = group ? focus.file + ":" + focus.line + (dirty ? pxText(" · 当前文本已变更，行号仍基于原镜像") : "") : pxText("指令没有 DWARF 行号");
  $("#sequence").hidden = !(group?.length > 1);
  $("#ordinal").textContent = group ? (group.indexOf(selected)+1) + "/" + group.length : "";
  $("#linePoint").disabled = !group || !canSet(group[0]);
  $("#instructionPoint").disabled = !canSet(selected);
  $("#linePoint").setAttribute("aria-pressed",!!group && breakpoints.has(group[0]));
  $("#instructionPoint").setAttribute("aria-pressed",instructionBreaks.has(selected));
  $("#detail").textContent = [hex(selected), focus.isaExt, focus.size + " B"].filter(Boolean).join("  ·  ");
  $("#pin").innerHTML = icon(pinned ? "Pin" : "LocateFixed", 15) + `<span>${pinned ? pxText("已固定") : pxText("跟随")}</span>`;
  $("#pin").title = pinned ? (state.pc!=null?pxText("恢复跟随停机 PC"):pxText("恢复跟随源码光标")) : pxText("固定位置，暂停自动跟随");
  $("#pin").setAttribute("aria-pressed", pinned);
  $("#pc").disabled = !offline && state.pc == null;
  $("#stepInstruction").disabled = state.phase !== "paused";
  $("#trace span").textContent = String(state.stops?.length || 0);
  $("#trace").disabled = !state.stops?.length;
  $("#ai").disabled = !["paused","attached","running"].includes(state.phase);
  $("#ai").title = pxText("将 {0} 的指令加入调试记录",hex(selected));
  $("#status").classList.toggle("at-pc",state.phase==="paused" && !local && state.pc!=null);
  $("#status").textContent = offline ? pxText("离线 · {0} 条指令",rows.length) :
    state.pc != null ? (local ? pxText("镜像预览 ") : "#" + state.stop + "  PC ") + hex(state.pc) :
    state.phase === "attached" ? pxText("仅附加 · 浏览 ELF") : state.phase === "running" ? pxText("运行中") : pxText("已分离");
  paint(true);
}
function resize() {
  height = Math.max(21, Math.round(parseFloat(getComputedStyle(listing).fontSize) * 1.58));
  listing.style.setProperty("--row-height", height + "px");
  $("#canvas").style.height = items.length * height + "px";
  render(true);
}
resize();
new ResizeObserver(resize).observe(listing);
listing.onscroll = () => paint();

// Keep target-dependent labels live without rebuilding the source index,
// navigation cursor, history or breakpoint sets.
function imageLabels() {
  $("#arch").title = pxText("反汇编 · {0}",decoder);
  $("#pc").innerHTML = icon("Crosshair", 15) + (offline ? pxText("入口") : "PC");
  $("#pc").title = offline ? pxText("返回 ELF 入口") : pxText("返回当前停机指令");
  const step = $("#stepInstruction");
  step.title = local ? pxText("预览下一条指令") : pxText("从当前 PC 执行一条指令");
  step.setAttribute("aria-label", step.title);
  step.innerHTML = icon(local ? "ArrowRight" : "StepInstruction", 16) + "<span>" + (local ? pxText("下一条") : pxText("单指令")) + "</span>";
}
function loadImage(msg) {
  decoder = msg.decoder;
  rows = msg.rows;
  symbols = msg.symbols || [];
  offline = msg.offline;
  local = msg.local;
  changed = new Set(msg.changed);
  bound = new Set(msg.bound);
  traceAddresses = msg.traceAddresses && new Set(msg.traceAddresses);
  thumb = /thumb|arm/i.test(msg.decoder + " " + msg.isa);
  past.length=future.length=0;
  byAddress.clear();
  lineAddresses.clear();
  labels.clear();
  sources.clear();
  breakpoints.clear();
  instructionBreaks.clear();
  state = {};
  pinned = false;
  rows.forEach((row, i) => {
    byAddress.set(row.address, i);
    if (!mapped(row)) return;
    if (!lineAddresses.has(row.file)) lineAddresses.set(row.file,new Map());
    const file = lineAddresses.get(row.file);
    if (!file.has(row.line)) file.set(row.line,[]);
    file.get(row.line).push(row.address);
  });
  functions = symbols.filter(s=>s.type==="FUNC" && byAddress.has(s.address));
  for (const {address, name, displayName} of functions) labels.set(address, displayName??name);
  for (const [file, text] of Object.entries(msg.sources || {})) sources.set(file, text.split(/\r?\n/));
  selected = rows[0]?.address;
  const hasLines = lineAddresses.size > 0;
  // Only an explicit view choice overrides Mixed. Stripped images leave it intact.
  mixed = hasLines && (host.getState()?.mixed ?? true);
  $('[data-mode="mixed"]').disabled = !hasLines;
  $("#configure span").textContent = msg.name;
  $("#core").textContent = [msg.core,msg.access].filter(Boolean).join(" · ");
  $("#arch").textContent = msg.isa || msg.decoder;
  $("#info").title = [msg.name, msg.core, msg.isa].filter(Boolean).join(" · ");
  imageLabels();
  for (const id of ["#trace", "#pin", "#ai", "#stepInstruction"]) $(id).hidden = offline;
  search.value = "";
  setHistory(false);
  closeSearch();
  indexRows();
  render(true);
}
window.addEventListener("message", ({data}) => {
  if (data.type === "image") loadImage(data);
  if (data.type === "source") {
    bound.add(data.file);
    if (data.changed) changed.add(data.file);
    else changed.delete(data.file);
    sources.set(data.file, data.text.split(/\r?\n/));
    render();
  }
  if (data.type === "state") {
    state = data;
    breakpoints = new Set(offline ? [] : data.breakpoints);
    instructionBreaks = new Set(offline ? [] : data.instructionBreaks);
    const requested = data.address ?? data.pc;
    const move = (data.follow === false || (data.follow === true && !pinned)) && byAddress.has(requested);
    if (move) selected = requested;
    if (pinned && data.follow===true) post("browse",selected);
    if (!$("#history").hidden) setHistory(true);
    render(move);
  }
});
const past=[],future=[];
function navigate(address, locateSource = false, replay=false) {
  if (!byAddress.has(address)) return notify(pxText("地址不在 ELF 的指令起点上"));
  if(!replay && selected!==address && byAddress.has(selected)){
    past.push(selected);
    if(past.length>128)past.shift();
    future.length=0;
  }
  selected = address;
  render(true);
  // A missing DWARF path should not interrupt keyboard or address browsing.
  // The mixed source row, footer and Enter explicitly ask to bind that file.
  const row = rows[byAddress.get(address)];
  if (locateSource || !mapped(row) || bound.has(row.file)) post("reveal", address);
  else post("browse", address);
}
function setHistory(open) {
  $("#trace").setAttribute("aria-expanded", open);
  $("#history").hidden = !open;
  if (!open) return;
  $("#history").innerHTML = `<div>${pxText("{0} · 仅定位代码",local ? pxText("镜像浏览记录") : pxText("停机与单步记录"))}</div>${state.stops.map(s =>
    `<button data-go="${s.pc}"><span>#${s.stop}</span><code>${hex(s.pc)}</code>${esc(locationName(rows[byAddress.get(s.pc)]))}</button>`
  ).join("")}`;
}

const results = $("#functions");
let matches = [], cursor = -1;
function closeSearch() {
  results.hidden = true;
  search.setAttribute("aria-expanded",false);
  search.removeAttribute("aria-activedescendant");
}
function highlight(index) {
  if (!matches.length) return;
  cursor = (index + matches.length) % matches.length;
  for (const btn of results.children) btn.setAttribute("aria-selected", +btn.dataset.index === cursor);
  const active = results.children[cursor];
  active.scrollIntoView({block:"nearest"});
  search.setAttribute("aria-activedescendant",active.id);
}
function parseAddress(query) {
  if (!/^(?:0x)?[\da-f]{1,8}$/i.test(query)) return;
  const address = parseInt(query,16);
  return thumb ? (address & ~1) >>> 0 : address;
}
function suggestions() {
  const q = search.value.trim().toLowerCase();
  const exact = parseAddress(q);
  matches = [];
  cursor = -1;
  if (byAddress.has(exact)) matches.push({address:exact,name:rows[byAddress.get(exact)].mnemonic});
  for (const {address,name,displayName} of functions) {
    if (address===exact) continue;
    if (q && !name.toLowerCase().includes(q) && !displayName?.toLowerCase().includes(q) && !hex(address).toLowerCase().includes(q)) continue;
    matches.push({address,name:displayName??name});
    if (matches.length >= 40) break;
  }
  if (!matches.length) return closeSearch();
  results.innerHTML = matches.map(({address,name},index)=>
    `<button type="button" role="option" tabindex="-1" data-index="${index}" id="function-${index}"><span>${esc(name)}</span><code>${hex(address)}</code></button>`
  ).join("");
  results.hidden = false;
  results.scrollTop = 0;
  search.setAttribute("aria-expanded",true);
}
function jump(address) {
  closeSearch();
  search.value = "";
  listing.focus();
  navigate(address);
}
results.onmousedown = e=>e.preventDefault();
results.onclick = e=>{
  const btn = e.target.closest("[data-index]");
  if (btn) jump(matches[+btn.dataset.index].address);
};
search.onfocus = search.oninput = suggestions;
search.onblur = closeSearch;
search.onkeydown = e=>{
  if (e.key==="Escape") {
    e.preventDefault();
    search.value = "";
    listing.focus();
  } else if (e.key==="ArrowUp" || e.key==="ArrowDown") {
    e.preventDefault();
    if (results.hidden) suggestions();
    highlight(e.key==="ArrowUp" ? (cursor < 0 ? -1 : cursor-1) : cursor+1);
  }
};
$("#jump").onsubmit = e => {
  e.preventDefault();
  if (cursor >= 0) return jump(matches[cursor].address);
  const q = search.value.trim();
  const exact = symbols.filter(s => (s.name===q || s.displayName===q) && byAddress.has(s.address));
  if (exact.length > 1) return notify(pxText("同名符号有多处，请选择地址"));
  if (exact.length === 1) return jump(exact[0].address);
  const address = parseAddress(q);
  if (address != null) return jump(address);
  if (matches.length===1) return jump(matches[0].address);
  notify(pxText("请选择函数，或输入十六进制地址"));
};
function moveInLine(delta) {
  const group = groupOf(rows[byAddress.get(selected)]);
  if (group?.length > 1) navigate(group[(group.indexOf(selected)+delta+group.length)%group.length]);
}
$("#prev").onclick = ()=>moveInLine(-1);
$("#next").onclick = ()=>moveInLine(1);
$("#linePoint").onclick = ()=>post("breakpoint",groupOf(rows[byAddress.get(selected)])[0]);
$("#instructionPoint").onclick = ()=>post("instruction",selected);
$("#stepInstruction").onclick = ()=>post("stepInstruction");
$("#pc").onclick = () => {
  pinned = false;
  if (state.pc != null) selected = state.pc;
  render(true);
  post("pc");
};
$("#pin").onclick = () => {
  pinned = !pinned;
  if (!pinned && state.pc != null) $("#pc").click();
  else render();
};
$("#configure").onclick = () => post("configure");
$("#source").onclick = () => post("reveal", selected);
$("#ai").onclick = () => post("evidence", selected);
$("#trace").onclick = () => setHistory($("#history").hidden);
document.addEventListener("click", e => {
  if (!e.target.closest("#trace")) setHistory(false);
  const mode = e.target.closest("[data-mode]");
  if (mode) {
    mixed = mode.dataset.mode === "mixed";
    host.setState({mixed});
    indexRows();
    render(true);
    return;
  }
  const breakpoint = e.target.closest("[data-breakpoint]");
  if (breakpoint) return post("breakpoint", +breakpoint.dataset.breakpoint);
  const instruction = e.target.closest("[data-instruction]");
  if (instruction) return post("instruction", +instruction.dataset.instruction);
  const link = e.target.closest("[data-go]");
  if (link) return navigate(+link.dataset.go, link.classList.contains("mixed-line"));
  const row = e.target.closest("[data-address]");
  if (row) {
    listing.focus({preventScroll:true});
    navigate(+row.dataset.address);
  }
});
document.addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
    e.preventDefault();
    search.focus();
    search.select();
  }
  if(e.altKey && ["ArrowLeft","ArrowRight"].includes(e.key) && e.target!==search){
    const [from,to]=e.key==="ArrowLeft"?[past,future]:[future,past];
    if(from.length){e.preventDefault();to.push(selected);navigate(from.pop(),true,true)}
    return;
  }
  if (e.key === "Escape") setHistory(false);
  if (e.target !== listing) return;
  const index = byAddress.get(selected);
  if (index === undefined) return;
  if (e.key === "Enter") post("reveal", selected);
  if (e.key === "Delete" || e.key === "F9") {
    if (e.key==="Delete" && !instructionBreaks.has(selected)) return;
    e.preventDefault();
    $("#instructionPoint").click();
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const row = rows[index + (e.key === "ArrowDown" ? 1 : -1)];
    if (row) navigate(row.address);
  }
});
probeXLocale.onChange(()=>{
  if (!rows.length) return;
  imageLabels();
  render();
  if(!$("#history").hidden)setHistory(true);
  if(!results.hidden)suggestions();
});
post("ready");
