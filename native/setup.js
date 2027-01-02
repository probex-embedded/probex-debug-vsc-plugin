"use strict";
(() => {
  const host = acquireVsCodeApi();
  const root = document.getElementById("setup");
  const esc = s => String(s ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const send = (type,value) => host.postMessage({type,value});
  const option = (key,text,current,disabled=false) => '<option value="'+esc(key)+'" '+(key===current?'selected':'')+(disabled?' disabled':'')+'>'+esc(text)+'</option>';
  let context, state, result, files=[], filter="all", scanned=false, busy=false, failure="";
  const requests = {get launch(){return pxText("启动调试")}, get attach(){return pxText("附加会话")}, get offline(){return pxText("离线浏览")}};
  const hardwareRequests = {get attach(){return pxText("仅附加")}, get launch(){return pxText("下载并调试")},get offline(){return pxText("离线浏览")}};

  // The four illustrative devices use different connector and PCB layouts.
  function hardware(type) {
    const ob = type === "ob", eth = type === "eth";
    const chip = ob ? '<rect x="26" y="18" width="16" height="15" rx="1" stroke="#8297a7" fill="#111924"/><path stroke="currentColor" d="M23 16v11h-6m6 4h-6v4m11 1v5m5-5v5m5-5v5m6-17h6v-6h6"/>' :
      '<path fill="currentColor" d="M22 21h5l3 4-2 3zm0 12 10-12h5L27 33zm9-4 2-3 6 7h-5z"/><circle cx="40" cy="21" r="1.4" fill="currentColor"/>';
    const pins = Array.from({length:5},(_,i)=>'<path d="M53 '+(20+3*i)+'h5m2 0h3" stroke="#dbb76f"/>').join("");
    return '<svg viewBox="0 0 72 54" class="art '+type+'" fill="none" aria-hidden="true"><g transform="rotate(-23 36 27)" stroke-linejoin="round">'+
      '<path d="M15 16h43l3 15v12l-4 3H15l-4-3V19z" fill="#0d141b" stroke="currentColor" stroke-opacity=".4"/>'+
      '<path d="M4 21h9v12H4z" fill="#a3b0bc" stroke="#cad4e0"/><path d="M7 23v3m0 2v3" stroke="#34404e" stroke-width="2"/>'+
      '<rect x="11" y="11" width="49" height="31" rx="4" stroke="currentColor" stroke-opacity=".8" fill="#242e3a"/>'+
      '<rect x="12" y="12" width="47" height="29" rx="4" fill="currentColor" opacity=".1"/>'+chip+
      '<path d="M15 14v25m32-25v25" stroke="#050608" opacity=".5"/><circle cx="17" cy="15" r="1" fill="currentColor"/>'+
      (eth?'<path d="M48 16h16v21H48z" fill="#a6b4c4"/><path d="M53 19h11v15H53z" fill="#14202e"/><path d="M49 18v5" stroke="#88ef90" stroke-width="2"/>':'<rect x="51" y="17" width="14" height="18" rx="1.5" stroke="#738291" fill="#131923"/>'+pins)+
      '</g></svg>';
  }

  function probeList() {
    const live = state.hardware;
    const filters = [["all",pxText("全部")],["usb","USB"],["tcp","TCP"]];
    const visible = live ? result.devices :
      context.probes.filter(p=>filter==="all"||(filter==="tcp")===!!p.tcp);
    const count = visible.filter(p=>live?p.supported:!p.busy).length;
    const title = live ? pxText("重新枚举 USB 探针和工作区 ELF") : pxText("刷新工作区 ELF");
    return '<div class="heading">'+icon("Cable",17)+`<h2>${pxText("选择探针")}</h2><button id="refresh" title="`+title+'" '+(result.scanning?'disabled':'')+'>'+icon("RefreshCw",14)+` ${pxText("刷新")}</button></div>`+
      '<div class="line">'+(live?'<small>USB</small>':'<div class="segments filter">'+filters.map(([id,label])=>
        '<button data-filter="'+id+'" aria-pressed="'+(filter===id)+'">'+label+'</button>').join("")+
      '</div>')+'<small role="status">'+(result.scanning?pxText("扫描中…"):(scanned?pxText("已刷新 · "):"")+count+pxText(" 个可用"))+'</small></div>'+
      '<div class="probes">'+visible.map(p=>{
        const id=live?p.serial:p.type;
        const disabled=live?!p.supported:p.busy;
        const selected=!disabled && id===state.probe;
        const kind=p.type;
        const firmware=p.firmware?.version?" · FW "+p.firmware.version:"";
        const transport=live?"USB · "+p.handle+firmware:(p.tcp?"TCP":"USB")+" · "+(p.type==="ob"?"JTAG":"SWD / JTAG");
        return '<button class="unit" data-probe="'+esc(id)+'" aria-pressed="'+selected+'" '+(disabled?'disabled':'')+'>'+
          (live&&!["ob","lite","plus","eth"].includes(kind)?icon("Cable",24):hardware(kind))+'<span class="device"><strong>'+esc(p.name||p.product||"USB")+'</strong><code>'+esc(p.address||p.serial)+'</code>'+
          '<small>'+esc(transport)+'</small></span>'+
          '<span class="available">'+(p.busy?pxText("占用中"):p.duplicate?pxText("序列号重复"):disabled?pxText("暂不支持"):selected?icon("CircleCheck",18):'<i></i>')+'</span></button>';
      }).join("")+'</div>'+
      (result.scanError?'<p class="problem" role="alert">'+esc(pxText.render(result.scanError))+'</p>':
        live&&!count?'<p class="pending">'+(result.scanning?pxText("正在查找 ProbeX…"):pxText("请连接 ProbeX USB 探针，然后刷新。"))+'</p>':"");
  }

  function target(p, probe) {
    if (state.hardware) {
      const current=result.selected;
      const {vendor,kind,hasChips,hasBoards}=result;
      const cores=current?.cores??[];
      const placeholder=label=>'<option value="" disabled selected>'+label+'</option>';
      const support=current?.support;
      const actions=support && [support.attach && pxText("附加"),support.ram && "RAM",support.flash.length && "Flash"].filter(Boolean).join(" / ");
      const heading=`<div class="heading target-heading">${icon("Cpu",17)}<h2>${pxText("目标设备")}</h2>${current?'<small class="check">'+esc([current.isa,current.vendor,actions].filter(Boolean).join(" · "))+'</small>':""}<button id="catalog" title="${pxText("按芯片、开发板、厂商或内核搜索")}" ${result.scanning?'disabled':''}>${pxText("{0} 搜索全部目标…",icon("Search",14))}</button></div>`;
      const corePicker=cores.length?`<label>${pxText("目标核")}<select id="core" ${cores.filter(c=>c.enabled).length>1?"":'disabled title="'+esc(current.launchHint??cores[0].label)+'"'}>${cores.map(c=>option(c.id,c.attached?c.label+" · "+pxText("已附加"):c.label,state.coreId,!c.enabled)).join("")}</select></label>`:"";
      const picker=(id,label,value,enabled)=>`<label>${label}<button id="${id}" class="target-picker" ${!enabled||result.scanning?"disabled":""}><span>${esc(value)}</span>${icon("Search",13)}</button></label>`;
      return heading+'<div class="controls target hardware-target">'+
        picker("vendor",pxText("厂商"),vendor||pxText("选择厂商"),true)+
        `<label>${pxText("类型")}<select id="targetKind" ${!vendor||result.scanning?"disabled":""}>`+
        (kind?"":placeholder(pxText("选择类型")))+(hasChips?option("chip",pxText("芯片"),kind):"")+
        (hasBoards?option("board",pxText("开发板"),kind):"")+'</select></label>'+
        picker("model",pxText("型号"),current?.name||current?.chip||(kind==="board"?pxText("选择开发板"):kind==="chip"?pxText("选择芯片"):pxText("芯片 / 开发板")),kind)+
        '</div>'+(current?'<div class="controls target target-processor">'+corePicker+
        (result.analysisOnly?"":`<label>${pxText("调试接口")}<select id="debugInterface" ${current.shared||!current.links.length?"disabled":""}>`+
        current.links.map(l=>option(l.id,l.label,state.debugInterface)).join("")+
        `</select></label><label>${pxText("调试时钟")}<select id="clock" ${current.shared||!current.clocks.length?"disabled":""}>`+
        current.clocks.map(v=>option(v,v<1?Number((v*1000).toFixed(3))+" kHz":v+" MHz",state.clockMHz)).join("")+'</select></label>')+'</div>':"");
    }
    const group = Object.entries(context.profiles);
    const boards = new Map();
    for (const [id,part] of group) {
      if (probe.type==="ob"&&!part.rv) continue;
      if (!boards.has(part.board)) boards.set(part.board,option(id,part.board+"  ·  "+part.part,p.board===part.board?id:""));
    }
    return `<div class="heading">${icon("Cpu",17)}<h2>${pxText("目标设备")}</h2><span class="voltage">${icon("Activity",14)} VTref ${esc(probe.voltage)}</span></div><div class="controls target"><label>${pxText("设备 / 开发板")}<select id="board" ${boards.size===1?'disabled':''}>${[...boards.values()].join("")}</select></label><label>${pxText("调试时钟")}<select id="clock">${p.clocks.map(v=>option(v,(p.rv?"JTAG":"SWD")+"  ·  "+v+" MHz",state.clockMHz)).join("")}</select></label></div><div class="cores">${group.filter(([,part])=>part.board===p.board).map(([id,part])=>
        '<button data-profile="'+id+'" aria-pressed="'+(id===state.profile)+'"><span class="radio"></span><b>'+esc(part.core)+'</b>'+
        '<code>'+esc(part.access)+'</code><small>'+esc(part.isa)+'</small></button>').join("")}</div>`;
  }

  function imageOptions(){
    const local = files.length?`<optgroup label="${pxText("工作区与已打开的文件")}">${files.map(f=>{
      const name = f.label.split(/[\\/]/).at(-1);
      const folder = f.label.slice(0,-name.length);
      return option(f.uri,folder?name+"  ·  "+folder:name,state.imageKey);
    }).join("")}</optgroup>`:"";
    if(state.hardware && state.request==="attach" && !result.analysisOnly)
      return option("",pxText("不加载符号文件"),state.imageKey||"")+local;
    if (state.hardware) return (state.imageKey?"":`<option value="" selected disabled>${pxText("选择 ELF 文件…")}</option>`)+local;
    return `<optgroup label="${pxText("电机示例")}">${Object.keys(context.profiles).map(id=>
      option("demo:"+id,id+".elf  ·  "+context.profiles[id].core,state.imageKey)).join("")}</optgroup>${local}`;
  }

  function planPreview() {
    const {plan, stops} = result;
    if (!plan) return "";
    const attach=result.analysisOnly || state.request==="attach";
    const summary=SegmentView.summary(plan);
    return '<details class="plan" id="segment-map"'+(root.querySelector("#segment-map")?.open?" open":"")+'>'+
      '<summary><span>'+(attach?pxText("ELF 段映射"):pxText("下载范围"))+'</span><span class="regions">'+summary+'</span></summary>'+
      SegmentView.table(plan)+
      '<small>'+(attach?pxText("仅解析本地 ELF，不下载程序。"):pxText("按装载地址写入 {0}。无文件数据的区域由启动代码处理。",SegmentView.size(plan.bytes)))+'</small></details>'+
      (attach?"":`<label class="stop">${pxText("启动后停在")}<select id="stopAt">${option("",pxText("ELF 入口"),state.stopAt)}${stops.map(name=>option(name,Object.hasOwn(result.stopLabels??{},name)?result.stopLabels[name]:name,state.stopAt)).join("")}</select></label>`)+
      (!attach && plan.canConnectUnderReset?`<label class="remember under-reset" title="${pxText("适用于启动后立即休眠或关闭调试接口的程序。需要连接 nRESET 引脚。")}"><input type="checkbox" id="connectUnderReset" ${state.connectUnderReset?"checked":""}> ${pxText("复位下连接（nRESET）")}</label>`:"");
  }

  function boardMap(){
    if(!result.memoryMap?.length)return "";
    const open=result.error || root.querySelector("#board-map")?.open;
    return `<details class="plan" id="board-map"${open?" open":""}><summary><span>${pxText("内存范围")}</span><span class="regions">${esc(result.selected?.name??state.chip)}</span></summary>${SegmentView.table({memoryMap:result.memoryMap})}</details>`;
  }

  function binding(custom) {
    const {image,loading,suggestion} = result;
    const error=pxText.render(result.diagnostic)??result.error;
    const warning=result.warnings?pxText.sentences(result.warnings):result.warning;
    const empty=state.hardware && !loading && !error && !image;
    const status=empty?"":loading?pxText("解析中"):error?pxText("无法使用"):warning?pxText("需核对"):state.hardware?pxText("已解析"):pxText("架构匹配");
    const color=loading?"":error?"error":warning?"warning":"ok";
    const file=files.find(f=>f.uri===state.imageKey)?.label;
    const header=`<div class="heading">${icon("FileBinary",17)}<h2>${pxText("ELF 文件")}</h2>${empty?"":'<span class="check '+color+'">'+icon(loading?"Clock":error?"CircleX":warning?"TriangleAlert":"CircleCheck",15)+status+'</span>'}</div><div class="controls file"><select id="image" ${result.scanning?'disabled':''} title="${esc(result.imagePath || file || pxText("选择 ELF 文件"))}" aria-label="${pxText("选择 ELF 文件")}">${imageOptions()}</select><button id="browse" ${result.scanning?'disabled':''}>${pxText("{0} 浏览…",icon("FolderOpen",16))}</button></div>`;
    if (empty) {
      const help=state.imageKey?pxText("选择开发板后显示 ELF 装载范围。"):
        state.request==="attach" && !result.analysisOnly?pxText("可直接附加查看内存和外设。需要源码与变量时再打开 ELF。"):
        !files.length?pxText("工作区没有 ELF 文件，可通过“浏览”选择。"):
        result.analysisOnly?pxText("请选择要分析的 ELF 文件。"):
        state.request==="attach"?pxText("请选择与板上程序对应的 ELF 文件，用于查看源码、汇编和变量。"):pxText("请选择要下载到开发板的 ELF 文件。");
      return header+'<p class="pending">'+help+'</p>'+boardMap();
    }
    if (loading) return header+`<p class="pending">${pxText("正在解析 ELF、符号与 DWARF 行表…")}</p>`;
    if (state.hardware && error) return header+'<p class="problem" role="alert">'+esc(error)+'</p>'+boardMap();
    if (error) return header+'<div class="problem" role="alert"><p>'+esc(error)+'</p>'+
      `<button id="match">${pxText("恢复匹配的示例")}</button>`+(suggestion?`<button id="switch">${pxText("改用 {0}{1}",state.probe==="ob"&&!context.profiles[suggestion].rv?"ProbeX PLUS / ":"",esc(context.profiles[suggestion].core))}</button>`:"")+'</div>';
    return header+planPreview()+boardMap()+
      '<div class="summary">'+
      `<div><small>${pxText("ELF 指令集")}</small><code>`+esc(image.isa)+'</code></div>'+
      `<div><small>${pxText("入口地址")}</small><code>`+esc(image.entry)+'</code></div>'+
      '</div>'+
      '<div class="code"><div class="counts"><span>'+image.instructions+` ${pxText("条指令")}</span><span>`+image.symbols+` ${pxText("个符号")}</span><span>DWARF `+image.mapped+` ${pxText("条映射")}</span>`+
      '<small>'+((image.size/1024).toFixed(1))+' KiB</small></div>'+
      '<div class="asm">'+image.rows.map(r=>
        '<div><span>'+r.address+'</span><span>'+esc(r.bytesHex)+'</span><b>'+esc(r.mnemonic)+'</b><em>'+esc(r.operands)+'</em></div>').join("")+'</div></div>'+
      (warning?'<div class="warning notice">'+esc(warning)+'</div>':"")+
      ((custom||state.hardware)&&!image.mapped?`<div class="notice">${pxText("无 DWARF 行表，按地址与符号浏览。")}</div>`:"");
  }

  function draw() {
    if (!state || !context) return;
    root.setAttribute?.("aria-label",pxText("ProbeX 调试配置"));
    const p = context.profiles[state.profile];
    const probe = context.probes.find(item=>item.type===state.probe);
    const live = state.hardware;
    const custom = !live && !state.imageKey.startsWith("demo:");
    const offline = state.request==="offline";
    const flash = result.plan?.ranges.some(r=>r.type==="flash");
    const action = result.analysisOnly?pxText("打开反汇编"):live?(result.selected?.shared?pxText("附加到另一个核"):hardwareRequests[state.request]):
      offline?pxText("打开反汇编"):custom?pxText("打开只读预览"):state.request==="launch"?pxText("启动模拟调试"):pxText("附加模拟会话");
    const actionIcon = result.analysisOnly?"FileSearch":offline||custom?"FileCode":
      state.request==="attach"?"Cable":live?"Download":"Play";
    const write = [result.plan?.resetStage && pxText("复位后启动"),flash && pxText("Flash 写入后保留"),
      result.plan?.ranges.some(r=>r.type==="ram") && pxText("结束调试时复位目标")].filter(Boolean).join(" · ");
    const hint = result.analysisOnly?pxText("离线分析 · 不连接探针，查看源码、汇编和内存映射"):live?(state.request==="attach"?pxText("不下载、不暂停、不复位 · 按需读取"):result.plan?write:pxText("选择目标和 ELF 后查看下载范围")):
      offline?pxText("仅打开源码和汇编"):custom?pxText("本地镜像 · 只读调试预览"):state.request==="attach"?pxText("恢复上次停点"):pxText("电机示例 · 从停点 #41 开始");
    const active = document.activeElement;
    const selector = active?.id?"#"+active.id:active?.dataset?Object.keys(active.dataset).map(k=>'[data-'+k+'="'+CSS.escape(active.dataset[k])+'"]').join(""):"";
    root.innerHTML = `<header><div class="brand"><img src="${document.body.dataset.logo}" width="27" height="27" alt="">ProbeX</div><h1>${pxText("调试配置")}</h1>`+
      (context.workspace?'<span class="workspace" title="'+esc(context.workspace)+'">'+icon("Folder",14)+esc(context.workspace)+'</span>':"")+
      (!context.allowDemo?"":context.allowHardware?`<div class="segments source" aria-label="${pxText("调试模式")}"><button data-mode="hardware" aria-pressed="${!!live}">${icon("Cable",14)}${result.analysisOnly?pxText(" 设备目录"):pxText(" 真机")}</button><button data-mode="demo" aria-pressed="${!live}">${pxText("{0} 模拟演示",icon("FlaskConical",14))}</button></div>`:
        `<span class="sim">${pxText("{0} 镜像预览",icon("FlaskConical",14))}</span>`)+
      `<button id="theme" title="${pxText("界面主题")}">${pxText("主题")}</button>`+
      `<select id="language" aria-label="${pxText("ProbeX 界面语言")}" title="${pxText("ProbeX 界面语言")}">`+
      option("auto",pxText("跟随 VS Code"),probeXLocale.preference)+option("zh-CN","简体中文",probeXLocale.preference)+
      option("en","English",probeXLocale.preference)+'</select></header>'+
      (result.analysisOnly?'<div class="body analysis">':'<div class="body"><aside>'+probeList()+'</aside>')+'<section>'+target(p,probe)+'<div class="rule"></div>'+binding(custom)+'</section></div>'+
      '<footer><div class="mode"><div class="segments" '+(result.analysisOnly && result.modes && !result.modes.attach && !result.modes.launch?'hidden':'')+'>'+Object.entries(live?hardwareRequests:requests).map(([k,label])=>
        '<button '+(live && result.modes?.[k]===false?'disabled ':'')+'aria-pressed="'+(k===state.request)+'" data-request="'+k+'">'+label+'</button>').join("")+
      '</div><span class="'+(flash && !result.analysisOnly && state.request==="launch"?"warning":"")+'" aria-live="polite">'+esc(hint)+'</span></div>'+
      '<div class="actions"><label class="remember" '+(result.analysisOnly?'hidden':'')+'><input type="checkbox" id="remember" '+(state.remember?"checked":"")+`> ${pxText("记住此探针的调试配置")}</label>`+
      (state.saved ?`<small class="saved">${pxText("{0} 已恢复",icon("Check",14))}</small>`:"")+
      `<button id="cancel">${pxText("取消")}</button><button id="start" `+(canStart()?'':'disabled')+'>'+icon(actionIcon,16)+action+'</button></div>'+
      (failure?'<p role="alert" class="error">'+esc(pxText.render(failure))+'</p>':"")+'</footer>';
    if (selector) root.querySelector(selector)?.focus({preventScroll:true});
  }

  function canStart() {
    return state && !busy && !result.error && !result.loading && !result.scanning &&
      (result.analysisOnly || state.probe && result.selected?.clocks?.length && result.modes?.[state.request]!==false) && (result.image ||
        state.hardware && !result.analysisOnly && state.request==="attach" && result.selected && !state.imageKey);
  }

  function start() {
    if (!canStart()) return;
    busy=true;
    root.querySelector("#start").disabled=true;
    host.postMessage({type:"start",profile:state.profile,key:state.imageKey,probe:state.probe,
      version:state.version,request:state.request});
  }

  root.addEventListener("click", e=>{
    const btn=e.target.closest("button");
    if(!btn||btn.disabled)return;
    const data=btn.dataset;
    if (data.mode) send("mode",data.mode);
    else if (data.filter) {
      filter=data.filter;
      if (state.hardware) return draw();
      const item=context.probes.find(p=>p.type===state.probe);
      if(filter!=="all" && (filter==="tcp")!==!!item.tcp) send("probe",context.probes.find(p=>!p.busy&&!!p.tcp===(filter==="tcp")).type);
      else draw();
    } else if(data.profile) send("profile",data.profile);
    else if(data.probe) send("probe",data.probe);
    else if(data.request) send("request",data.request);
    else if(btn.id==="start") start();
    else if(btn.id==="switch") {filter="all";send("switch",result.suggestion);}
    else if(btn.id) send(btn.id);
  });

  root.addEventListener("change", e=>{
    const field=e.target;
    if(field.id==="remember" || field.id==="connectUnderReset") send(field.id,field.checked);
    else send(field.id==="board"&&!state.hardware?"profile":field.id, field.value);
  });

  document.addEventListener("keydown", e=>{
    if(e.key==="Escape") send("cancel");
    if(e.key==="Enter" && (e.ctrlKey||e.metaKey)) start();
  });

  window.addEventListener("message", e=>{
    const msg=e.data;
    if(msg.type==="init") {context=msg;return;}
    if(msg.type==="files") {
      files=msg.files;
      if(state && !state.hardware)root.querySelector("#image").innerHTML=imageOptions();
      return;
    }
    if(msg.type==="preview") {
      if(msg.state.hardware!==state?.hardware) {filter="all";scanned=false;}
      result=msg;state=msg.state;files=msg.files;failure="";busy=false;
    }
    else if(msg.type==="update") state=msg.state;
    else if(msg.type==="failure") {failure=msg.diagnostic??msg.error;busy=false;}
    else if(msg.type==="scanned") scanned=true;
    draw();
  });
  send("ready");
})();
