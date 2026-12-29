let activeTarget;
const setup = (() => {
  const panel = document.getElementById("setup");
  const picker = document.getElementById("elf-picker");
  let draft, filter="all", loadError="", custom=null, request=0, scanned=false;
  const cache=new Map();
  function bundled(id){
    const name=id+".elf";
    if(!cache.has(name)){
      const bytes=Uint8Array.from(atob(demoElfs[name]),c=>c.charCodeAt(0));
      cache.set(name,ElfTools.parse(bytes,name));
    }
    return cache.get(name);
  }
  function chooseTarget(id) {
    if(!draft.custom && draft.elf===draft.id)draft.elf=id;
    draft.id=id;
    draft.clock=profiles[id].rv?10:30;
  }
  function profile(){
    const probe=probes[draft.probe], p=profiles[draft.id];
    const image=draft.custom?custom:bundled(draft.elf);
    return {...p,rv:!!p.rv, probe, image, id:draft.id, link:p.rv?"JTAG":"SWD",
      clock:draft.clock, transport:probe.tcp?"TCP":"USB V2.0", coreId:p.rv?"hart0":p.access.toLowerCase(),
      custom:draft.custom, elf:draft.elf};
  }
  function validate(p){
    const c=ElfTools.check(p.image,p);
    if(!c.ok)return c;
    if(!p.custom&&p.elf!==p.id)return {ok:false,error:pxText("示例镜像与所选核绑定不同，请切换镜像或目标核。")};
    return c;
  }
  function open(id) {
    if(activeTarget && session.phase==="running")return toast(pxText("请先暂停当前目标，再更换调试配置"));
    request++; loadError=""; scanned=false;
    draft=activeTarget?{probe:probes.indexOf(activeTarget.probe),id:activeTarget.id,
        elf:activeTarget.elf,custom:activeTarget.custom,clock:activeTarget.clock}:
      {probe:0,id:"cm4",elf:"cm4",custom:false,clock:30};
    if(draft.custom)custom=activeTarget.image;
    if(id)chooseTarget(id);
    filter="all";
    panel.hidden=false;
    workbench.inert=true;
    draw();panel.scrollTop=0;
  }
  function close() {
    if(!activeTarget)return;
    request++;
    panel.hidden=true;
    workbench.inert=false;
  }
  function start(offline){
    const p=profile();
    if(loadError || !validate(p).ok || (!offline && p.custom))return;
    request++;
    launchWorkspace(p,offline);
    close();
  }

  // Compact schematic icons distinguish a dongle, an on-board probe and an Ethernet probe.
  function probeArt(type){
    const ob=type==="ob",eth=type==="eth";
    return `<svg viewBox="0 0 72 60" width="63" height="56" fill="none" aria-hidden="true" class="device-art">
      <g transform="rotate(-24 36 30)" stroke-linejoin="round">
      <rect x="13" y="15" width="48" height="32" rx="5" fill="#0c1017" stroke="#11141b"/>
      <path d="M8 24h10v12H8z" fill="#9cabbc" stroke="#c5cfdb"/><path d="M11 26v3m0 2v3" stroke="#34404e" stroke-width="2"/>
      <rect x="15" y="13" width="46" height="31" rx="4" stroke="currentColor" stroke-opacity=".65" fill="#272f3b"/>
      <rect x="16" y="14" width="44" height="29" rx="4" fill="currentColor" opacity=".09"/>
      ${ob?`<rect x="28" y="20" width="15" height="15" fill="#111820" stroke="#738c9e"/>
        <path d="M25 25h-4v6h4m22-7h7v-5h4M35 38v2h17v-7h5" stroke="currentColor"/>`:
        `<path d="M27 22h4l3.5 4.5-2 2.5zm0 13 10-13h4L31 35zm8-4 2-2.6L42 35h-4z" fill="currentColor"/>
        <circle cx="44" cy="24" r="1.4" fill="currentColor"/>`}
      <path d="M19 16v25m35-25v25" stroke="#060c12" opacity=".5"/>
      <rect x="52" y="20" width="11" height="17" rx="1.5" stroke="#738291" fill="#131923"/>
      ${Array.from({length:5},(_,i)=>`<path d="M${eth?54:56} ${23+i*2.7}h${eth?5:8}" stroke="#d8c697" stroke-width="1.1"/>`).join("")}
      <circle cx="23" cy="18" r="1.5" fill="currentColor"/>${ob?'<path d="M18 16h38m-38 24h38" stroke="#e7be78" stroke-width="2" stroke-dasharray="1.6 2.8"/>':""}
      </g></svg>`;
  }
  const option=(v,text,active)=>`<option value="${v}" ${active?"selected":""}>${escapeHTML(text)}</option>`;
  function renderProbes(t){
    return `<section class="pick-probe">
      <div class="setup-heading">${icon("Cable",19)}<h2>${pxText("选择探针")}</h2><span class="spacer"></span>
        <button data-config="refresh" title="${pxText("刷新模拟设备")}">${pxText("{0} 重新扫描",icon("RefreshCw",15))}</button>
      </div>
      <div class="transport-tabs">${[["all",pxText("全部")],["usb","USB"],["net","TCP"]].map(([id,label])=>
        `<button data-config="filter" data-key="${id}" aria-pressed="${filter===id}">${label}</button>`).join("")}
      <span class="spacer"></span><small>${scanned?pxText("刚刚更新"):pxText("模拟设备")}</small></div>
      <div class="probe-list">
      ${probes.map((p,i)=>{
        if((filter==="usb"&&p.tcp)||(filter==="net"&&!p.tcp))return "";
        const selected=p===t.probe;
        return `<button class="probe-option ${p.type}" data-config="probe" data-key="${i}" aria-pressed="${selected}" ${p.busy?"disabled":""}>
          ${probeArt(p.type)}
          <span><strong>${p.name}</strong><code>${p.address}</code><small>${p.tcp?"TCP":"USB"}<i></i>${p.type==="ob"?"JTAG": "SWD / JTAG"}</small></span>
          <span class="spacer"></span>
          ${p.busy?`<small>${pxText("占用中")}</small>`:selected?icon("CircleCheck",19,"cyan"):'<i class="avail"></i>'}
        </button>`;
      }).join("")}</div>
      <div class="electrical"><span><i class="dot"></i> ${t.probe.name}</span><span>VTref <code>${t.probe.voltage}</code></span></div>
    </section>`;
  }
  function draw(){
    const t=profile(), f=t.image, result=validate(t);
    const board=t.rv?"hpm":"psoc";
    const disabled=!!loadError||!result.ok;
    const warn=loadError||result.error||result.warning;
    const caution=warn&&warn!==pxText("仅核对架构属性，未验证板上镜像");
    const elfs=Object.keys(profiles).map(k=>option(k,k+".elf",!draft.custom&&draft.elf===k)).join("");
    panel.innerHTML=`<div class="setup-window">
      <header class="setup-top">${icon("VsCode",22)} <span>${t.custom?pxText("本地 ELF"):"motor-control"}</span>${pxText("{0}调试配置",icon("ChevronRight",14))}<span class="spacer"></span>
      <small>${pxText("{0} 本地原型",icon("FlaskConical",14))}</small>${activeTarget?`<button data-config="return">${pxText("{0} 返回工作台",icon("ArrowLeft",15))}</button>`:""}</header>
      <div class="setup-content">
        <div class="setup-name">${icon("Probe",32,"cyan")}<h1>Probe<span>X</span> <em>${pxText("调试配置")}</em></h1>
          <span class="spacer"></span><button data-config="launch" class="config-json" ${loadError?"disabled":""}>${icon("Braces",15,"json-file")} launch.json</button></div>
        <div class="config-columns">
        ${renderProbes(t)}
        <div class="pick-target">
          <div class="setup-heading">${icon("Cpu",19)}<h2>${pxText("目标设备")}</h2></div>
          <div class="config-grid">
            <label>${pxText("芯片 / 开发板")}
              <select data-field="board">${option("psoc","PSoC 6 · CY8C624ABZI-S2D44",board==="psoc")}${option("hpm","HPM5100EVK · HPM5151xPEx",board==="hpm")}</select>
            </label>
            <label>${pxText("调试核")}
              <select data-field="core">${Object.entries(profiles).filter(([,p])=>p.board===t.board).map(([k,p])=>option(k,(t.rv?"Andes D25":p.core)+" · "+p.access,t.id===k)).join("")}</select>
            </label>
            <label>${pxText("调试接口")}
              <select data-field="interface" title="${pxText("由当前探针与目标档案确定")}" disabled>${option(t.link,t.link+" · "+(t.rv?"RISC-V":"Arm"),true)}</select>
            </label>
            <label>${pxText("调试时钟")}
              <select data-field="clock">${(t.rv?[2,5,10]:[5,10,25,30]).map(v=>option(v,v+" MHz",v===draft.clock)).join("")}</select>
            </label>
          </div>
          <div class="setup-heading image-title">${icon("FileBinary",19)}<h2>${pxText("ELF 与指令集")}</h2><span class="spacer"></span>
          <button data-config="inspect" ${loadError?"disabled":""}>${pxText("{0} 查看解析结果",icon("ListTree",16))}</button></div>
          <div class="elf-control">
            <label>${icon("Binary",18,"blue")}<select data-field="elf" aria-label="${pxText("选择 ELF 镜像")}">${elfs}${custom?option("custom",pxText("本地 · {0}",custom.name),draft.custom):""}${loadError?`<option selected disabled>${pxText("加载失败 · 重新选择镜像")}</option>`:""}</select></label>
            <button class="secondary" data-config="import">${pxText("{0} 打开 ELF",icon("FolderOpen",16))}</button>
          </div>
          <div class="elf-status">
            <div class="arch-check ${disabled?"error":""}">${icon(disabled?"TriangleAlert":caution?"Info":"CircleCheck",16)}
            <strong>${loadError?pxText("镜像未加载"):!result.ok?pxText("目标与镜像不兼容"):caution?pxText("需要核对镜像"):pxText("架构检查通过")}</strong><span class="spacer"></span>
            ${disabled?`<button class="link" data-config="restore">${pxText("恢复匹配示例")}</button>`:`<small>${t.custom?pxText("本地文件"):pxText("示例固件")}</small>`}</div>
            ${loadError?"":`<div class="elf-meta"><span>${pxText("目标 ISA")}</span><code>${t.isa}</code><span>${pxText("ELF 声明")}</span><code>${escapeHTML(f.isa)}</code>
            <span>${pxText("反汇编")}</span><code>${!result.ok?"—":t.decoder}</code><span>DWARF</span><code>${f.mapped?f.mapped+pxText(" 条映射"):pxText("无行号映射")}</code></div>`}
            ${warn?`<div class="arch-msg ${caution?"":"quiet"}">${escapeHTML(warn)}</div>`:""}
          </div>
          <div class="setup-cta"><small>${t.custom?pxText("本地镜像仅供离线分析"):pxText("调试使用模拟设备，不写入板卡")}</small><span class="spacer"></span>
          <button data-config="offline" class="secondary" ${disabled?"disabled":""}>${pxText("离线查看")}</button>
          <button data-config="start" class="primary" ${disabled||t.custom?"disabled":""}>${pxText("{0} 开始模拟调试",icon("Play",15))}</button></div>
        </div></div>
      </div>
    </div>`;
  }
  function pickProbe(i){
    draft.probe=i;
    if(i===1)chooseTarget("hpm5151");
  }
  panel.onchange=e=>{
    const field=e.target.dataset.field,v=e.target.value;
    if(field==="board"){
      if(v==="psoc"&&draft.probe===1){toast(pxText("该 OB 示例已连接 HPM5100EVK，请先选择支持 SWD 的探针。"));draw();return}
      chooseTarget(v==="psoc"?"cm4":"hpm5151");
    }
    if(field==="core")chooseTarget(v);
    if(field==="clock")draft.clock=+v;
    if(field==="elf"){
      draft.custom=v==="custom";draft.elf=v;loadError="";
    }
    draw();
  };
  panel.onclick=e=>{
    const button=e.target.closest("[data-config]");
    if(!button)return;
    const {config,key}=button.dataset;
    switch(config){
      case "return":return close();
      case "refresh":scanned=true;toast(pxText("已刷新模拟列表 · 3 个可用，1 个占用中"));break;
      case "filter":
        filter=key;
        if(filter==="net")pickProbe(3);
        if(filter==="usb"&&probes[draft.probe].tcp)pickProbe(0);
        break;
      case "probe":pickProbe(+key);break;
      case "restore":draft.custom=false;draft.elf=draft.id;loadError="";break;
      case "import":picker.value="";picker.click();return;
      case "inspect":return imageInfo(profile());
      case "launch":return modal(pxText("launch.json · 配置预览"),`<p class="hint">${pxText("供审查的附加配置，文件不会写入工作区。")}</p><pre class="config-code">${escapeHTML(configuration(profile()))}</pre>`);
      case "start":return start(false);
      case "offline":return start(true);
    }
    draw();
  };
  picker.onchange=async()=>{
    const file=picker.files[0];if(!file)return;
    const token=++request;
    try{
      const bytes=new Uint8Array(await file.arrayBuffer());
      if(token!==request)return;
      custom=ElfTools.parse(bytes,file.name);
      draft.elf="custom";draft.custom=true;loadError="";
    } catch(err){if(token!==request)return;loadError=err.message;}
    draw();
  };
  return {open,close,start,visible:()=>!panel.hidden,refresh:()=>probeXLocale.refresh(panel,draw)};
})();

function configuration(p){
  return JSON.stringify({version:"0.2.0",configurations:[{
    name:"ProbeX · "+p.core, type:"probex",request:"attach",sessionId:7,coreId:p.coreId,
    probe:p.probe.tcp?"tcp://"+p.probe.address:p.probe.address,target:p.part,
    interface:p.link.toLowerCase(),clockHz:p.clock*1000000,
    elf:p.custom?p.image.name:"${workspaceFolder}/build/"+p.image.name
  }]},null,2);
}
function imageInfo(p){
  const f=p.image;
  const info=[[pxText("文件"),f.name],[pxText("格式"),"ELF32 · Little Endian · ET_EXEC"],
    ["e_machine",f.machine===40?"EM_ARM (40)":"EM_RISCV (243)"],[pxText("指令集"),f.isa],
    [pxText("ELF 入口"),hex(f.entry)],[pxText("解码起点"),hex(f.codeEntry)],
    [pxText("目标核"),p.core+" · "+p.access+" · "+p.isa],
    [pxText("指令分类"),[...f.subsets].map(([ext,hit])=>ext+" × "+hit.count).join(" · ")],
    [pxText("反汇编"),f.instructions.length+pxText(" 条指令")],[pxText("符号表"),f.symbols.length+pxText(" 个符号")],
    ["DWARF",f.files.length+pxText(" 个文件 · ")+f.mapped+pxText(" 条指令映射")]];
  modal(pxText("ELF 解析结果"),info.map(([k,v])=>`<div class="form-row">${k}<code>${escapeHTML(v)}</code></div>`).join("")+
    `<p class="hint">${pxText("指令来自 ELF 的可执行节。架构匹配无法证明目标板上运行的是同一镜像。未识别的指令以原始数据呈现。")}</p>`);
}
