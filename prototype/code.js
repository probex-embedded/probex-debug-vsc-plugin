"use strict";
// A single address index drives all four views. Browsing never mutates the target PC.
function navigateAddress(address,remember=true){
  const row=model.byAddress(address);
  if(!row)return toast(pxText("地址不在 ELF 的指令起点上"));
  if(!row.key && ui.mode==="source")ui.mode="disassembly";
  locate(row.key??"@elf",row.line??1,remember,row.address);
}
function jumpTo(query){
  const value=query.trim();
  const matches=activeTarget.image.symbols.filter(s=>s.name===value);
  if(matches.length===1)return navigateAddress(matches[0].address);
  if(matches.length>1)return toast(pxText("同名符号有多处，请从符号列表选择地址"));
  if(!/^(?:0x)?[0-9a-f]{1,8}$/i.test(value))return toast(pxText("请输入十六进制地址或完整符号名"));
  const addr=parseInt(value,16);
  navigateAddress(activeTarget.rv?addr:(addr&~1)>>>0);
}
function goPC(){
  ui.pinned=false;
  if(ui.offline)return navigateAddress(model.firstPC);
  if(session.phase!=="paused")return toast(pxText("暂停后才能定位 PC"));
  navigateAddress(session.scene.pc);
}
function modeBar(){
  const choices=[["mixed","Mixed",pxText("源码与指令交错")],["split","Split",pxText("左右分栏联动")],["source","Source",pxText("仅源码")],["disassembly","Disassembly",pxText("仅反汇编")]];
  const modes=choices.map(([key,name,label])=>`<button data-code="mode" data-key="${key}" title="${label}" aria-pressed="${key===ui.mode}">${name}</button>`).join("");
  return `<div class="mode-bar">
    <div class="mode-options">${modes}</div>
    <button class="arch-tag" data-action="image-info" title="${pxText("查看 ELF 的入口、架构、符号和 DWARF 信息")}">${icon("Binary",14)}${activeTarget.decoder}</button>
    <span class="spacer"></span>
    ${tool("back","ArrowLeft",pxText("后退"),ui.history.length?"":"dim",15)}${tool("forward","ArrowRight",pxText("前进"),ui.forward.length?"":"dim",15)}
    ${ui.offline?"":`<button class="pin-action" title="${pxText("固定浏览位置或跟随下次停机")}" data-code="pin">${icon(ui.pinned?"Pin":"LocateFixed",14)} ${ui.pinned?pxText("已固定"):pxText("跟随")}</button>`}
    <form id="jump"><input placeholder="${pxText("地址 / 符号")}" aria-label="${pxText("跳至地址或符号")}" spellcheck="false"><button title="${pxText("跳转")}">${icon("ArrowRight",14)}</button></form>
    <button data-action="pc" class="pc-go">${icon("Crosshair",14)}${ui.offline?pxText("入口"):"PC"}</button>
  </div>`;
}
function rowGutter(doc,n,pc,first=true){
  const key=pointKey(doc.key,n);
  const capable=first && !ui.offline && trace.some(([f,l])=>f===doc.key&&l===n);
  const bp=capable?session.breaks.get(key):undefined;
  const glyph=pc?icon("ArrowPC",16):"";
  if(!capable)return `<span class="gutter static">${glyph}</span>`;
  return `<button class="gutter" data-action="bp" data-value="${key}" title="${pxText("{0}行断点 · {1}",bp===undefined?pxText("添加"):pxText("移除"),key)}"><i class="bp ${bp===undefined?"empty":bp?"":"off"}"></i>${glyph}</button>`;
}
function pager(type,value,label){
  return `<button class="page-link" data-code="${type}" data-key="${value}">${label}</button>`;
}
function sourcePane(doc,pc){
  if(!doc.lines)return `<div class="missing-source">${icon("FileSearch",26)}<b>${escapeHTML(doc.name)}</b>
    <span>${doc.key==="@elf"?pxText("该指令没有对应源码"):pxText("DWARF 给出了文件路径和行号，需要关联本地源码。")}</span>
    ${doc.key!=="@elf"&&activeTarget.custom?`<button data-nav="sources" data-key="${doc.key}" class="secondary">${pxText("关联此文件")}</button>`:""}
    <button data-code="mode" data-key="disassembly" class="link">${pxText("查看反汇编")}</button></div>`;
  const s=session.scene;
  const values=pc===null?{}:doc.key===motorFile&&session.index>=7&&session.index<=11?
    {120:"3072",121:"3.84 A",122:"3.20 A",128:s.fault?"OVERCURRENT":""}:
    doc.key==="pwm.c"?{54:s.pwmOn?"0x0001":"0x0000"}:{};
  const start=Math.max(0,Math.min(doc.lines.length-261,ui.line-doc.start-130));
  const end=start+261;
  let html=start?pager("source-page",start+doc.start-1,pxText("↑ 上一段源码")):"";
  if(doc.local&&ui.line>doc.lines.length)html+=`<p class="hint">${pxText("映射行超出文件范围，请检查源码版本。")}</p>`;
  html+=doc.lines.slice(start,end).map((l,i)=>{
    const n=doc.start+start+i;
    const addresses=doc.map.get(n);
    const current=pc!==null&&addresses?.includes(pc);
    const title=addresses?.map(hex).join(" · ")||pxText("本行未映射指令");
    return `<div class="code-line ${current?"active":n===ui.line?"focused":""}" data-line="${n}" title="${title}">
      ${rowGutter(doc,n,current)}
      <button class="number ${addresses?"mapped":""}" data-code="line" data-key="${n}">${n}</button>
      <span class="src-text" data-code="line" data-key="${n}">${syntax(l.slice(0,1000))}</span>
      ${values[n]?`<button class="inline-val ${n===121?"warn":""}" data-action="attach" data-value="${pointKey(doc.key,n)} · ${values[n]}" title="${pxText("发送到 AI")}">${values[n]}</button>`:""}
    </div>`;
  }).join("");
  if(end<doc.lines.length)html+=pager("source-page",doc.start+end,pxText("↓ 下一段源码"));
  return `<div id="source">${html}</div>`;
}
function disassemblyPane(pc,mode){
  const selected=model.addressIndex.get(ui.address)??0;
  const start=Math.max(0,Math.min(model.rows.length-301,selected-150));
  const rows=model.rows.slice(start,start+301);
  let html=start?pager("address",model.rows[start-1].address,pxText("↑ 上一段指令")):"";
  let previous;
  for(const inst of rows){
    const {key,line,address,bytesHex,mnemonic,operands,branchTarget}=inst;
    const doc=model.docs.get(key);
    const label=model.labels.get(address)||inst.symbolLabel;
    const group=doc?.map.get(line);
    const first=group?.[0]===address;
    if(label)html+=`<div class="symbol-line">&lt;${escapeHTML(label)}&gt;:</div>`;
    if(mode==="mixed"&&doc&&line&&(previous?.key!==key||previous?.line!==line)){
      const src=doc.lines?.[line-doc.start];
      html+=`<button class="mix-line" data-code="mix-source" data-key="${address}" title="${escapeHTML(doc.path)}">
        <span>${escapeHTML(doc.name)}:${line}</span><span>${src===undefined?pxText("关联源码…"):syntax(src.trim().slice(0,500))}</span></button>`;
    }
    const isTarget=branchTarget!=null&&model.addressIndex.has(branchTarget);
    const operandText=mode==="split"&&isTarget&&model.labels.has(branchTarget)
      ?operands.replace(/0x[\da-f]+\s*(?=<)/i,""):operands;
    const linked=ui.address!==address&&group?.includes(ui.address);
    const classes=pc===address?"active":ui.address===address?"focused":linked?"linked":"";
    const source=doc?pointKey(doc.path,line):pxText("无源码映射");
    html+=`<div class="instruction ${classes}" data-address="${address}" title="${escapeHTML(source)} · ${inst.size} B · ${escapeHTML(inst.isaExt||"")}">
      ${doc?rowGutter(doc,line,pc===address,first):'<span class="gutter static"></span>'}
      <button data-code="address" data-key="${address}" class="ins-select">
        <span class="ins-addr">${hex(address).slice(2)}</span>
        <span class="ins-bytes">${bytesHex}</span><span class="ins-mnemonic">${escapeHTML(mnemonic)}</span></button>
      <button data-code="address" data-key="${isTarget?branchTarget:address}" class="ins-op ${isTarget?"branch":""}" title="${isTarget?pxText("跟随分支 → {0}",hex(branchTarget)):escapeHTML(source)}">${escapeHTML(operandText||"")}${isTarget?icon("ArrowUpRight",12):""}</button>
      ${mode==="split"?"":`<small class="ins-subset">${escapeHTML(inst.isaExt||"")}</small>`}
    </div>`;
    previous=inst;
  }
  if(start+rows.length<model.rows.length)html+=pager("address",model.rows[start+rows.length].address,pxText("↓ 下一段指令"));
  return `<div id="instructions">${html}</div>`;
}
function renderEditor(focus=true){
  const doc=model.docs.get(ui.file);
  const {phase,pc}=session.scene;
  const actualPC=!ui.offline && phase==="paused"?pc:null;
  const isConfig=doc.key==="launch.json";
  const mode=isConfig?"source":!model.paths.size?"disassembly":ui.mode;
  const split=mode==="split",source=mode==="source"||split;
  const prior={source:$("#source")?.scrollTop,instructions:$("#instructions")?.scrollTop};
  const fileTabs=ui.files.map(key=>{
    const item=model.docs.get(key);
    const marked=actualPC!==null&&model.byAddress(actualPC)?.key===key;
    return `<div class="file-tab ${ui.file===key?"chosen":""}"><button data-action="file" data-value="${key}" title="${escapeHTML(item.path)}">${fileIcon(item.name)}${escapeHTML(item.name)}${marked?'<small class="tab-pc">PC</small>':""}</button>${tool("close-file","X",pxText("关闭标签"),"",13,key)}</div>`;
  }).join("");
  const mapping=doc.map.size?doc.map.size+pxText(" 行映射"):"";
  const sourceHeader=`<div class="pane-head"><span title="${escapeHTML(doc.path)}">${escapeHTML(doc.path)}</span><span class="spacer"></span><small>${mapping}</small>
    ${activeTarget.custom && doc.key!=="@elf"&&!isConfig?`<button data-nav="sources" data-key="${doc.key}">${doc.local?pxText("重新关联"):pxText("+ 源码")}</button>`:""}
    ${ui.offline||!doc.lines?"":tool("attach-line","Sparkles",pxText("发送源码行给 AI"),"",14)}</div>`;
  const asmHeader=`<div class="pane-head"><span>${pxText("{0} · {1} 条指令",escapeHTML(activeTarget.image.name),model.rows.length)}</span>
    <span class="spacer"></span><small class="pc-heading">${actualPC!==null?"PC "+hex(actualPC):ui.offline?pxText("离线 · {0}",hex(ui.address)):"ELF"}</small>
    ${ui.offline?"":tool("attach-instruction","Sparkles",pxText("把选中指令和行号发给 AI"),"",14)}</div>`;
  $("#editor").innerHTML=`<div class="tabbar"><div class="files">${fileTabs}</div>
    ${ui.offline?`<button class="offline-tag" data-action="settings">${pxText("{0} 离线分析 · 更换 ELF",icon("FileBinary",15))}</button>`:toolbar()}</div>
    ${isConfig?"":modeBar()}
    <div class="view-panes ${mode}">
    ${source?`<section class="src-pane">${sourceHeader}${sourcePane(doc,actualPC)}</section>`:""}
    ${split?'<div id="splitter"></div>':""}
    ${mode!=="source"?`<section class="asm-pane">${asmHeader}${disassemblyPane(actualPC,mode)}</section>`:""}
    </div>`;
  centerEditor(focus,prior);
  $("#editor .chosen")?.scrollIntoView({block:"nearest",inline:"nearest"});
  for(const b of document.querySelectorAll(".debugbar button")){
    if(["next","into","out"].includes(b.dataset.action))b.disabled=phase!=="paused";
    if(b.dataset.action==="stop")b.disabled=phase==="detached";
  }
  if($("#jump"))$("#jump").onsubmit=e=>{e.preventDefault();jumpTo($("#jump input").value)};
  if($("#splitter"))$("#splitter").onpointerdown=resizeSplit;
}
function centerEditor(focus=true,prior={}){
  // Use a shared vertical anchor, including when one pane hits its scroll limit.
  const anchors=[];
  for(const [id,marker] of [["source","[data-line='"+ui.line+"']"],["instructions","[data-address='"+ui.address+"']"]]){
    const pane=$("#"+id);
    if(!pane)continue;
    const row=pane.querySelector(marker);
    if(!focus&&prior[id]!==undefined)pane.scrollTop=prior[id];
    else if(row){
      const desired=Math.round(pane.clientHeight*.5-row.offsetHeight/2);
      const max=row.offsetTop,min=max-(pane.scrollHeight-pane.clientHeight);
      anchors.push({pane,desired,min,max});
    }
  }
  const commonTop=Math.max(...anchors.map(a=>a.min)),commonBottom=Math.min(...anchors.map(a=>a.max));
  for(const {pane,desired,max} of anchors){
    const align=commonTop<=commonBottom && $("#editor").clientWidth>=620;
    const offset=align?Math.max(commonTop,Math.min(commonBottom,anchors[0].desired)):desired;
    pane.scrollTop=max-offset;
  }
}
function resizeSplit(e){
    const bar=e.currentTarget,box=bar.parentElement;
    bar.setPointerCapture(e.pointerId);
    bar.onpointermove=ev=>{
      const rect=box.getBoundingClientRect(),vertical=rect.width<620;
      const ratio=vertical?(ev.clientY-rect.top)/rect.height:(ev.clientX-rect.left)/rect.width;
      $("#editor").style.setProperty("--split",Math.max(28,Math.min(72,ratio*100))+"%");
    };
    bar.onlostpointercapture=()=>{bar.onpointermove=null;centerEditor()};
}
document.addEventListener("click",e=>{
  const target=e.target.closest("[data-code]");
  if(!target)return;
  const {code,key}=target.dataset;
  switch(code){
    case "mode":
      if(key!=="disassembly"&&!model.paths.size)return toast(pxText("镜像没有可用的 DWARF 行表"));
      ui.mode=key;
      if(key==="split"&&innerWidth<1350){ui.ai=false;layout();renderChrome()}
      renderEditor();break;
    case "pin":ui.pinned=!ui.pinned;if(!ui.pinned)return goPC();renderEditor(false);break;
    case "mix-source":ui.mode="source";return navigateAddress(+key);
    case "address":return navigateAddress(+key);
    case "source-page":case "line":return locate(ui.file,+key,true,undefined,code==="line");
  }
});
