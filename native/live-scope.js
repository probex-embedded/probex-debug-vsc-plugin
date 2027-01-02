"use strict";
var pxText=typeof module==="object" && module.exports?require("../prototype/i18n.js").text:globalThis.pxText;

// Split if a varying signal would occupy less than two stroke widths on
// the common axis. Include any overlaid reference in its channel's span.
function needsLanes(bands, pixels){
  const valid=bands.filter(b=>Number.isFinite(b.min) && Number.isFinite(b.max));
  if(valid.length<2 || !(pixels>0))return false;
  const lo=Math.min(...valid.map(s=>s.min)),hi=Math.max(...valid.map(s=>s.max));
  const scale=Number.isFinite(hi-lo)?1:Math.max(Math.abs(hi),Math.abs(lo));
  const width=hi/scale-lo/scale;
  return width>0 && valid.some(({min,max})=>max>min && (max/scale-min/scale)/width*pixels<3.2);
}

// Finite 0x2D captures. Every x coordinate comes from the probe cycle counter.
// Never draw a line between two independently captured windows.
// A relink may move a symbol or change the channel order. Restore only
// display preferences and trigger parameters, never an address or run state.
function scopeOptions(info){
  const saved=info.scopeSettings??{},rates=info.sampling?.rates;
  let rate=saved.rate??info.capture?.rate??10000;
  if(rates?.length && !rates.includes(rate))rate=rates.filter(hz=>hz<=rate).at(-1)??rates[0];
  const variables=info.sampleVariables??[];
  const index=variables.findIndex(v=>v.name===saved.trigger?.name);
  const trigger=index>=0?{channel:index+1,rise:saved.trigger.rise,level:saved.trigger.level,auto:false}
    :{channel:1,rise:true,level:0,auto:true};
  return {rate,count:saved.count??info.capture?.count??256,trigger,
    relative:saved.relative===true,splitScale:saved.split??(variables.length>2?true:undefined)};
}
function createLiveScope(archive=false){
  const keep=32;
  let channels,left,revision,frames,reference,frozen;
  const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
  const fmt=(x,d=2)=>Number.isFinite(x)?Number(x.toFixed(d)).toString():"—";
  const short=(x,step)=>Number.isFinite(x)?InsightMemory.formatAxisTick(x,step):"—";
  const diffValue=(x,y)=>Number.isFinite(x) && Number.isFinite(y)?x-y:null;
  const rateText=hz=>hz<1000?hz+" Hz":hz/1000+" kHz";
  const counts=rate=>[64,128,256,512,1024].filter(n=>n<=rate);
  const describe=v=>v.type??"u"+v.size*8;
  const palette=["var(--cyan)","var(--purple)","var(--sky)","var(--orange)","var(--green)","var(--pink)","var(--amber)","var(--indigo)"];
  // Undefined follows automatic selection. Lock a split until the operator
  // changes it or chooses a different set of channels, avoiding layout jitter.
  let splitScale,relative=false;
  const clip=archive?"ls-archive-clip":"ls-clip";
  const ms=t=>fmt(t/1000,4);
  const clock=f=>f?.time?new Date(f.time).toTimeString().slice(0,8)+"."+String(f.time%1000).padStart(3,"0"):"";
  const config=f=>rateText(f.rate)+" · "+f.rows.length+pxText(" 点");
  const channelPicker=(initial=false)=>button("chooseSignals",initial?"Plus":"Settings2",pxText("选择通道"),pxText("选择通道 · 按变量名或地址搜索"),initial?"primary":"");
  const button=(key,glyph,label,title=label,cls="")=>`<button data-ls="${key}" class="${cls}" title="${title}" aria-label="${title}">${icon(glyph,14)}<span>${label}</span></button>`;
  const options=(values,value,label)=>values.map(v=>`<option value="${esc(v)}" ${v===value?"selected":""}>${esc(label(v))}</option>`).join("");
  const pointColor=i=>palette[i-1];
  let root,tab,data,phase,generation,rate,count,hidden,trigger,frame,rows,a,b,first,last,hit,manual,drag;
  const find=selector=>root.querySelector(selector);
  const observer=new ResizeObserver(()=>draw());
  let scaleKey;
  const scales=new Map();
  function rememberSettings(){
    if(archive)return;
    window.sendLive({type:"scopeSettings",revision,rate,count,relative,split:splitScale,
      trigger:trigger.auto?undefined:{index:trigger.channel-1,level:trigger.level,rise:trigger.rise}});
  }
  function reset(){
    generation=data?.generation;
    revision=data?.signalRevision;
    frames=[];reference=null;frozen=false;
    ({rate,count,trigger,relative,splitScale}=scopeOptions(data));
    count=Math.min(count,counts(rate).at(-1));
    scales.clear();
    hidden=new Set();
    channels=(data.sampleVariables??[]).map(v=>v.name);
    frame=null; rows=[]; manual=false;drag=null;
  }
  function align(){
    if(trigger.auto)trigger.level=frame.stats[channels[trigger.channel-1]].threshold??0;
    const {channel,rise,level}=trigger;
    const crossings=[];
    for(let i=1;i<rows.length && crossings.length<2;i++){
      const x=rows[i-1][channel], y=rows[i][channel];
      if(Number.isFinite(x) && Number.isFinite(y) && (rise?x<level&&y>=level:x>level&&y<=level))crossings.push(i);
    }
    hit=crossings[0];
    if(!manual){
      a=hit??Math.floor(rows.length/4);
      b=crossings[1]??Math.min(rows.length-1,a+Math.floor(rows.length/3));
      if(a===b)b=Math.max(0,a-1);
    }
  }
  function fit(){
    first=0;last=rows.length-1;manual=false;
    if(rows.length)align();
  }
  function display(next){
    if(!next || next.id===frame?.id)return false;
    const resize=rows.length!==next?.rows?.length || frame?.rate!==next?.rate;
    frame=next;
    if(next.trigger)trigger={level:next.trigger.level,rise:next.trigger.rise,channel:next.trigger.index+1,auto:false};
    rows=frame.rows;
    drag=null;
    if(resize)fit();else align();
    return true;
  }
  function remember(info){
    data=info;
    if(!rows || generation!==info.generation || revision!==info.signalRevision)reset();
    sync();
  }
  function recall({id,frame:saved}){
    const local=timeline().find(f=>f.id===id);
    if(local)return select(local);
    if(!saved)return toast(pxText("窗口 #{0} 已超出历史范围，摘录仍保留在调试记录中",id));
    if(frames.length && saved.channels.length===channels.length &&
        channels.every((name,i)=>saved.channels[i]===name && saved.addresses[i]===frames.at(-1).addresses[i]))
      return select(saved);
    // A second renderer owns its own axes, cursors, drag and ResizeObserver.
    // A record cannot mutate the live selection or start a hardware read.
    const reader=createLiveScope(true);
    const sampleVariables=saved.channels.map((name,i)=>({name,address:Number(saved.addresses[i]),type:saved.types[i]}));
    const preview=reader.render("scope",{sampleVariables,generation,capture:saved},"archive");
    modal(pxText("窗口 #{0} · 原采样通道 · {1} · {2}",id,config(saved),clock(saved)),
      preview+`<details class="ls-raw"><summary>${pxText("原始采样值")}</summary><textarea class="csv" readonly aria-label="${pxText("原始采样值")}">`+esc(csv(saved))+'</textarea></details>');
    const dialog=document.querySelector("#dialog");
    dialog.addEventListener("close",reader.dispose,{once:true});
    reader.mount();
  }
  function sync(){
    const next=data.capture;
    if(!next || next.id<=(frames.at(-1)?.id??-1))return false;
    frames.push(next);
    if(frames.length>keep)frames.shift();
    return !frozen && display(next);
  }
  // The displayed and reference windows can outlive the rolling history.
  // Each is independent: never concatenate time axes across USB transfers.
  function timeline(){
    const list=[...frames];
    for(const f of [frame,reference])if(f && !list.includes(f))list.push(f);
    return list.sort((x,y)=>x.id-y.id);
  }
  function comparable(){
    return reference && frame && reference.rate===frame.rate && reference.rows.length===rows.length &&
      channels.every((name,i)=>name===reference.channels[i] && reference.addresses[i]===frame.addresses[i]);
  }
  function overlay(){return comparable() && reference!==frame}
  function refresh(){
    controls();
    if(tab==="scope")draw();else table();
  }
  function select(next){
    frozen=!!next;
    display(next??frames.at(-1));
    refresh();
  }
  function historyControls(){
    const picker=find("#ls-history");
    picker.parentElement.hidden=!frame;
    if(!frame)return;
    const list=timeline(),current=list.indexOf(frame);
    // Let the native menu stay open while the next captures arrive.
    const key=list.map(f=>f.id).join(",")+"/"+reference?.id;
    if(document.activeElement!==picker && picker.key!==key){
      picker.innerHTML=list.slice().reverse().map(f=>`<option value="${f.id}" title="${esc(config(f))}">#${f.id} · ${clock(f)}${f===reference?pxText(" · 参考"):""}</option>`).join("");
      picker.key=key;
      picker.frames=list;
    }
    if(document.activeElement!==picker)picker.value=frame.id;
    picker.title=pxText("采集完成时间（本地） · {0} · {1} · 保留最近 {2} 窗",clock(frame),config(frame),keep);
    get("prev").disabled=current<=0;
    get("next").disabled=current>=list.length-1;
    const hold=get("freeze");
    if(hold.getAttribute("aria-pressed")!==String(frozen))
      hold.innerHTML=icon(frozen?"Latest":"Freeze",14)+"<span>"+(frozen?pxText("回到最新"):pxText("冻结显示"))+"</span>";
    hold.setAttribute("aria-pressed",String(frozen));
    hold.title=frozen?pxText("跟随最新窗口 #{0}",frames.at(-1).id):pxText("仅冻结显示，后台采集不受影响");
    hold.setAttribute("aria-label",hold.title);
    get("lock").disabled=frame===reference;
    get("lock").querySelector("span").textContent=!reference?pxText("设为参考"):frame===reference?pxText("已锁定"):pxText("更换参考");
    get("reference").hidden=get("unlock").hidden=!reference;
    if(reference){
      const tag=get("reference");
      tag.querySelector("span").textContent=pxText("参考 #{0}{1}",reference.id,!comparable()?pxText(" · 配置不同"):overlay() && tab==="scope"?pxText(" · 虚线"):"");
      tag.title=pxText("回看参考窗 · {0} · {1}{2}",clock(reference),config(reference),comparable()?"":pxText(" · 采样率和点数一致时叠加"));
      tag.classList.toggle("ls-mismatch",!comparable());
    }
  }
  const get=action=>find('[data-ls="'+action+'"]');
  function signals(){
    return `<div class="ls-group ls-signals">${channels.map((name,i)=>`<button data-ls="signal" data-index="${i+1}" style="--signal:${pointColor(i+1)}" title="${esc(name)} · ${describe(data.sampleVariables[i])} · ${assistant.address(data.sampleVariables[i].address)}"><i></i><span>${esc(name)}</span></button>`).join("")}</div>`;
  }
  const viewControls=()=>button("scale","ScopeLanes","",pxText("切换分轨或共用纵轴"))+
    button("zoom","ZoomIn","",pxText("放大波形"))+button("fit","ScanLine","",pxText("全窗口与自动游标"));
  const relativeButton=()=>`<button data-ls="relative" aria-pressed="false" title="${pxText("每个通道减去本窗首个有效读数，原始值与触发条件不变")}">${pxText("相对起点")}</button>`;
  const body=()=>`<div class="ls-body"><div class="ls-plot" id="${archive?"ls-archive-plot":"ls-plot"}" role="slider" tabindex="0" aria-label="${pxText("波形，方向键移动 B，按住 Shift 移动 A")}"></div>
    <div class="ls-measure" id="${archive?"ls-archive-measure":"ls-measure"}"></div></div>`;
  function render(key,info,state){
    dispose();
    data=info??{};phase=state;tab=key;
    if(!rows || data.generation!==generation || data.signalRevision!==revision)reset();
    if(!channels.length){
      const candidates=activeTarget.sampleCandidateCount??data.variables?.length;
      if(candidates===0)return `<section class="ls ls-welcome">
        <b>${pxText("当前 ELF 中没有可采样的变量")}</b>
        <span>${pxText("可采集 RAM 中的整数、浮点数、数组元素和结构体成员。请检查 ELF 中的符号和类型信息。")}</span>
      </section>`;
      return `<section class="ls ls-welcome">
        ${channelPicker(true)}
        <span>${pxText("最多 8 个通道。可在源码中选中变量或成员，右键选择“添加到示波器”。")}</span>
      </section>`;
    }
    sync();
    if(archive){
      const sample=key==="sampling";
      return `<section class="ls ls-archive"><div class="ls-bar">
        ${archive==="history"?`<span class="ls-when">${pxText("窗口 #{0} · {1}{2}",frame.id,config(frame),frame.time?" · "+clock(frame):"")}</span>`:""}
        ${sample?"":signals()}<div class="ls-group ls-right">
        ${sample?"":relativeButton()+viewControls()}${button("csv","Copy","CSV",pxText("复制原始采样数据"))}
        ${button("export","Download",pxText("导出"),pxText("导出本窗原始数据"))}</div></div>
        ${sample?'<div id="ls-table"></div>':body()}</section>`;
    }
    const scopeTab=tab==="scope";
    const rates=data.sampling?.rates??[1000,2000,5000,10000,20000];
    const layout=data.sampling;
    const plan=layout?layout.bytes+pxText(" 字节 · ")+layout.regions+pxText(" 个读取区间 · ")+(layout.recommended?pxText("建议不高于 {0}",rateText(layout.recommended)):pxText("探针定时采集")):pxText("采样率");
    return `<section class="ls">
      <div class="ls-bar">
        <div class="ls-group">${button("once","SingleCapture",pxText("采集一窗"))}${button("stream","Radio",pxText("连续采集"),pxText("逐窗刷新，窗口之间有采样间隔"))}${button("stop","CircleStop",pxText("停止采集"),pxText("停止采样，不暂停处理器"))}</div>
        <div class="ls-group"><select id="ls-rate" aria-label="${pxText("采样率")}" title="${plan}">${options(rates,rate,rateText)}</select>
          <select id="ls-count" aria-label="${pxText("每窗点数")}">${options(counts(rate),count,v=>v+pxText(" 点"))}</select>${channelPicker()}</div>
        ${scopeTab?`${signals()}<div class="ls-group ls-right">${button("trigger","TriggerEdge",pxText("触发"),pxText("设置边沿与单次触发"))}${viewControls()}</div>`
          :`<span id="ls-interval"></span>${button("scope","Activity",pxText("查看波形"),pxText("在示波器显示当前窗口"),"ls-right")}`}
      </div>
      <div class="ls-history" hidden>
        ${button("prev","ArrowLeft","",pxText("上一窗"))}<select id="ls-history" aria-label="${pxText("采集历史，本地时间")}"></select>${button("next","ArrowRight","",pxText("下一窗"))}
        ${button("freeze","Freeze",pxText("冻结显示"))}<i></i>
        ${button("lock","GitCompareArrows",pxText("设为参考"),pxText("锁定显示的窗口，与相同采样配置的窗口对比"))}
        ${button("reference","History",pxText("参考"),pxText("回看参考窗"))}${button("unlock","X","",pxText("移除参考窗"))}${scopeTab?relativeButton():""}
      </div>
      <div id="ls-error" role="alert" hidden></div>
      ${scopeTab?body():'<div id="ls-table"></div>'}
      <div class="ls-foot"><span id="ls-meta"></span>${button("csv","Copy","CSV",pxText("复制显示窗的采样值和实测时间戳"))}${button("export","Download",pxText("导出"),pxText("保存为 CSV 或 VCD 文件"))}${button("cite","Pin","",pxText("加入调试记录"))}</div>
    </section>`;
  }
  function scaleButton(){
    const toggle=get("scale");
    toggle.setAttribute("aria-pressed",!!splitScale);
    toggle.title=splitScale?pxText("共用纵轴"):pxText("分轨显示，各通道独立缩放");
    toggle.setAttribute("aria-label",toggle.title);
  }
  function controls(){
    if(tab==="scope"){
      for(const el of root.querySelectorAll('[data-ls="signal"]'))
        el.setAttribute("aria-pressed",!hidden.has(+el.dataset.index));
      scaleButton();
      get("relative").setAttribute("aria-pressed",relative);
    }
    if(archive)return;
    historyControls();
    const rates=data.sampling?.rates;
    const none=rates?.length===0;
    const picker=find("#ls-rate");
    if(rates && picker.key!==rates.join()){
      picker.key=rates.join();
      if(!none && !rates.includes(rate))rate=rates.filter(v=>v<=rate).at(-1)??rates[0];
      picker.innerHTML=options(rates,rate,rateText);
      count=Math.min(count,counts(rate).at(-1));
      find("#ls-count").innerHTML=options(counts(rate),count,v=>v+pxText(" 点"));
    }
    const paused=phase==="paused",busy=!!(data.stream||data.busy||none);
    for(const key of ["once","stream"]){
      const control=get(key),once=key==="once";
      const label=(paused?pxText("运行并"):"")+(once?pxText("采集一窗"):pxText("连续采集"));
      if(control.getAttribute("aria-label")!==label){
        control.innerHTML=icon(paused?"Resume":once?"SingleCapture":"Radio",14)+"<span>"+label+"</span>";
        control.setAttribute("aria-label",label);
        control.title=paused?pxText("继续运行 {0} 并采集，采集结束后处理器仍然运行",activeTarget.access):once?pxText("按当前配置采集一窗"):pxText("逐窗刷新，窗口之间有采样间隔");
        control.classList.toggle("resume",paused);
      }
      control.disabled=busy;
    }
    get("stream").hidden=!!(data.stream||data.armed);
    get("stop").hidden=!(data.stream||data.armed);
    find("#ls-rate").disabled=busy;find("#ls-count").disabled=busy;
    for(const key of ["csv","cite","export","zoom","fit"]){if(get(key))get(key).disabled=!rows.length}
    const error=find("#ls-error");
    error.hidden=!data.error && !none;
    error.textContent=none?pxText("当前调试时钟下没有可用的采样率，请减少通道或提高调试时钟。"):pxText.value(data,"error")??"";
    error.title=data.samplingError?.detail??"";
    if(data.error && data.samplingError?.next && rate===data.samplingError.rate)
      error.insertAdjacentHTML("beforeend",button("lower","ArrowDown",pxText("改用 {0}",rateText(data.samplingError.next))));
    if(tab==="scope"){
      get("trigger").disabled=busy;
      get("trigger").querySelector("span").textContent=trigger.auto && !rows.length?pxText("自动触发"):(trigger.rise?pxText("上升"):pxText("下降"))+" "+trigger.level;
      get("trigger").title=channels[trigger.channel-1]+pxText(" · 窗口内触发");
    }else find("#ls-interval").textContent=pxText("每 {0} µs · {1}",1e6/rate,data.sampleVariables.map(describe).join("、"));
    const meta=find("#ls-meta");
    const status=data.armed?pxText("等待{0} · 已检查 {1} 窗",data.armed.rise?pxText("上升沿"):pxText("下降沿"),data.armed.windows):frozen?(data.stream?pxText("已冻结 · 采集中 #{0}",frames.at(-1).id):pxText("已冻结")):data.stream?pxText("连续采集"):data.busy?pxText("采集中"):rows.length?pxText("已采集"):pxText("就绪");
    const time=clock(frame);
    const precision=Number.isFinite(frame?.max_phase_error_us)?pxText("最大相位误差 {0} µs",fmt(frame.max_phase_error_us,3)):"";
    meta.title=[time,precision].filter(Boolean).join(" · ");
    meta.innerHTML=`<b>${status}</b> `+(rows.length?
      ` ${pxText("· 窗口 #{0} · 实测 {1} kHz · {2} 点 · {3} ms ·",Number(frame.id),fmt(frame.hz/1000,3),rows.length,ms(rows.at(-1)[0]))} <span class="${frame.late?"late":""}">${pxText("迟到 {0} 帧",Number(frame.late))}</span> <span class="ls-time">${time}</span>`
      :pxText(" · 探针定时采样 · 按窗口独立刷新"));
  }
  function stats(i){
    const s=frame.stats[channels[i-1]];
    return [s.min,s.max,s.peak_to_peak,s.mean];
  }
  function table(){
    const holder=find("#ls-table");
    const scroll=holder.scrollTop;
    const compare=overlay();
    holder.innerHTML=`<table><thead><tr><th>${pxText("通道")}</th><th>${pxText("地址 · 类型")}</th><th>${pxText("最小")}</th><th>${pxText("最大")}</th><th>${pxText("峰峰值")}</th>${compare?`<th>${pxText("参考峰峰值")}</th><th>${pxText("Δ 峰峰值")}</th>`:""}<th>${pxText("均值")}</th><th title="${pxText("以各通道最小与最大值的中点为阈值，至少需要两个上升沿")}">${pxText("频率 Hz")}</th></tr></thead>
      <tbody>${channels.map((name,i)=>{
        const values=rows.length?stats(i+1):[null,null,null,null];
        if(compare){
          const ref=reference.stats[name].peak_to_peak;
          values.splice(3,0,ref,diffValue(values[2],ref));
        }
        const v=data.sampleVariables[i];
        return `<tr><td style="color:${pointColor(i+1)}">${esc(name)}</td><td>${assistant.address(v.address)} · ${describe(v)}</td>${values.map(x=>"<td>"+short(x,values[2]/rows.length)+"</td>").join("")}<td>${frequency(name)}</td></tr>`;
      }).join("")}</tbody></table>
      ${rows.length?`<table><thead><tr><th>${pxText("样本")}</th><th>${pxText("相对时间 µs")}</th><th>${pxText("间隔 µs")}</th>${channels.map(name=>`<th>${esc(name)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(([t,...values],i)=>`<tr><td>${i}</td><td>${fmt(t,3)}</td><td>${i?fmt(t-rows[i-1][0],3):"—"}</td>${values.map(v=>`<td>${v??"—"}</td>`).join("")}</tr>`).join("")}</tbody></table>`
      :`<p>${pxText("选择采样率和每窗点数，采集后查看实测时间间隔和通道值。")}</p>`}`;
    holder.scrollTop=scroll;
  }
  function frequency(name){
    const hz=frame?.stats?.[name]?.frequency_hz;
    return Number.isFinite(hz)?fmt(hz):"—";
  }
  // Subtract a different origin for every window and channel. Raw data,
  // threshold detection, measurements in the sample table and exports stay intact.
  const baselines=new WeakMap();
  function ordinate(f,i,v){
    if(!relative)return v;
    let base=baselines.get(f);
    if(!base){
      base=[0,...channels.map((_,k)=>f.rows.find(r=>Number.isFinite(r[k+1]))?.[k+1])];
      baselines.set(f,base);
    }
    const delta=diffValue(v,base[i]);
    return Number.isFinite(delta)?delta:null;
  }
  function measure(){
    const delta=(index)=>diffValue(rows[b][index],rows[a][index]);
    const cell=(i,k)=>i===0?ms(rows[k][0]):short(ordinate(frame,i,rows[k][i]),Math.abs(delta(i)));
    const dt=ms(delta(0));
    const compare=overlay();
    // The same sample number may have a different measured phase. Compare
    // B only to the nearest real sample, within half a requested interval.
    const closest=compare && reference.rows.reduce((best,r)=>Math.abs(r[0]-rows[b][0])<Math.abs(best[0]-rows[b][0])?r:best);
    const offset=closest && rows[b][0]-closest[0];
    const diff=i=>Math.abs(offset)>5e5/frame.rate?"—":i?short(diffValue(ordinate(frame,i,rows[b][i]),ordinate(reference,i,closest[i]))):ms(offset);
    const stats=[pxText("时间 ms"),...channels].map((name,i)=>[name,i]).filter(([,i])=>!hidden.has(i));
    find(".ls-measure").innerHTML=`<div class="ls-timing"><b>Δt ${dt} ms</b><span>${hit==null?pxText("未触发"):pxText("触发 #{0}",hit)}</span></div>
      <table><thead><tr><th>${relative?pxText("相对起点"):pxText("游标")}</th><th>A</th><th>B</th><th>Δ</th>${compare?`<th title="${pxText("B 减参考窗相同相对时间的最近采样点，超过半个采样间隔时留空")}">${pxText("B−参考")}</th>`:""}</tr></thead><tbody>
        ${stats.map(([name,i])=>`<tr><td style="color:${i?pointColor(i):"inherit"}">${esc(name)}</td><td>${cell(i,a)}</td><td>${cell(i,b)}</td><td>${i?short(delta(i)):dt}</td>${compare?`<td>${diff(i)}</td>`:""}</tr>`).join("")}
      </tbody></table><small class="ls-frequency" title="${pxText("按通道中点上升沿估算频率")}">${esc(channels[trigger.channel-1])} · ${frequency(channels[trigger.channel-1])} Hz</small>
      <small>${pxText("单击移动 B，Shift + 单击移动 A")}</small>`;
  }
  const timeX=(t,w)=>left+(t-rows[first][0])*(w-left-14)/(rows[last][0]-rows[first][0]||1);
  const xCoord=(n,w)=>timeX(rows[n][0],w);
  function draw(){
    if(!root || tab!=="scope" || !channels.length)return;
    const plot=find(".ls-plot"),w=plot.clientWidth;
    if(!rows.length){
      plot.innerHTML=`<div class="ls-empty">${icon("Activity",24)}<b>${pxText("等待采集")}</b><span>${pxText("每个窗口显示一批探针实测数据")}</span></div>`;
      find(".ls-measure").innerHTML=`<div class="ls-empty">${pxText("采集后可定位边沿并测量游标差值")}</div>`;
      return;
    }
    measure();
    if(w<100 || plot.clientHeight<35)return;
    const visible=channels.map((_,i)=>i+1).filter(i=>!hidden.has(i));
    const layers=overlay()?[reference,frame]:[frame];
    const bands=visible.map(i=>{
      const values=layers.flatMap(f=>{
        const {min,max}=f.stats[channels[i-1]];
        return [ordinate(f,i,min),ordinate(f,i,max)];
      }).filter(Number.isFinite);
      return values.length?{min:Math.min(...values),max:Math.max(...values)}:{};
    });
    if(splitScale===undefined && needsLanes(bands,Math.max(37,plot.clientHeight-49))){
      splitScale=true;
      scaleButton();
    }
    const lanes=splitScale && visible.length>1;
    const h=Math.max(plot.clientHeight,lanes?visible.length*40+46:86);
    const top=22,base=h-23,right=w-14;
    const laneHeight=(base-top)/(lanes?visible.length:1);
    // Keep adjacent live windows on a stable scale. Historical and frozen
    // windows fit their own data and cannot influence a subsequent stream.
    const live=data.stream && !frozen && !archive;
    const key=[lanes,relative,visible.join(),overlay()?reference.id:"",frame.rate].join("/");
    if(!live || scaleKey!==key)scales.clear();
    scaleKey=key;
    const ranges=new Map();
    for(const [j,i] of visible.entries()){
      const bounds=(lanes?[bands[j]]:bands).filter(s=>s.min!=null);
      let low=bounds.length?Math.min(...bounds.map(s=>s.min)):0;
      let high=bounds.length?Math.max(...bounds.map(s=>s.max)):1;
      if(live && bounds.length){
        const lane=lanes?i:0;
        const range=InsightMemory.scopeRange(low,high,frame.time,scales.get(lane));
        if(Number.isFinite(range.min) && Number.isFinite(range.max) && range.min<range.max){
          scales.set(lane,range);
          low=range.min;high=range.max;
        }
      }
      if(low===high){
        const margin=Math.max(1,Math.abs(low)*.05);
        low=Math.max(-Number.MAX_VALUE,low-margin);
        high=Math.min(Number.MAX_VALUE,high+margin);
      }
      const start=top+(lanes?j*laneHeight:0),end=start+laneHeight;
      const padding=lanes?Math.min(5,laneHeight*.15):2;
      const scale=Number.isFinite(high-low)?1:Math.max(Math.abs(low),Math.abs(high));
      const span=high/scale-low/scale;
      const y=v=>end-padding-(laneHeight-2*padding)*((v/scale-low/scale)/span);
      ranges.set(i,{low,high,y,start,end});
    }
    const primary=ranges.get(visible[0]);
    const divisions=h>126?4:2;
    const step=(primary.high-primary.low)/divisions;
    const marks=[];
    if(!lanes){
      for(let k=0;k<=divisions;k++){
        const v=k===0?primary.low:k===divisions?primary.high:
          primary.low*(1-k/divisions)+primary.high*(k/divisions);
        // A floating-point range can contain fewer representable values
        // than grid lines. Never duplicate a label in that case.
        const text=short(v,step);
        if(text!==marks.at(-1)?.text)marks.push({v,text});
      }
    }
    left=lanes?Math.min(w*.28,136):Math.min(w*.36,14+7*Math.max(...marks.map(m=>m.text.length)));
    const x=n=>xCoord(n,w);
    const line=(x1,y1,x2,y2,color,dash="")=>`<path d="M${x1} ${y1}L${x2} ${y2}" fill="none" stroke="${color}" stroke-dasharray="${dash}"/>`;
    const label=(x,y,text,color="var(--muted)",anchor="middle")=>`<text x="${x}" y="${y}" fill="${color}" text-anchor="${anchor}">${text}</text>`;
    const ticks=clamp(Math.floor((right-left)/95),2,12);
    let svg="";
    for(let k=0;k<=ticks;k++){
      const px=left+(right-left)*k/ticks,t=rows[first][0]+(rows[last][0]-rows[first][0])*k/ticks;
      svg+=line(px,top,px,base,"var(--ls-grid)")+label(px,base+16,fmt(t/1000,3)+(k===ticks?" ms":""),"var(--muted)",k===ticks?"end":"middle");
    }
    if(lanes){
      for(const i of visible){
        const {start,end}=ranges.get(i),name=channels[i-1];
        const maxChars=Math.max(3,Math.floor((left-10)/7));
        const title=name.length>maxChars?"…"+name.slice(1-maxChars):name;
        svg+=line(0,end,right,end,"var(--ls-grid)")+
          "<g><title>"+esc(name)+" · "+esc(describe(data.sampleVariables[i-1]))+"</title>"+
          label(4,(start+end)/2-2,esc(title),pointColor(i),"start")+
          label(4,(start+end)/2+12,short(ordinate(frame,i,rows[b][i])),"var(--muted)","start")+"</g>";
      }
    }else{
      for(const {v,text} of marks){
        const width=Math.max(16,left-10);
        const fit=text.length*7>width?` textLength="${width}" lengthAdjust="spacingAndGlyphs"`:"";
        const y=primary.y(v);
        svg+=line(left,y,right,y,"var(--ls-grid)")+
          `<text class="ls-ordinate" x="${left-8}" y="${y+4}" fill="var(--muted)" text-anchor="end"${fit}>${text}</text>`;
      }
    }
    const tr=ranges.get(trigger.channel);
    const level=ordinate(frame,trigger.channel,trigger.level);
    if(tr && level!=null && level>=tr.low && level<=tr.high)
      svg+=line(left,tr.y(level),right,tr.y(level),"var(--amber)","4 5");
    const lo=clamp(Math.min(a,b),first,last),hi=clamp(Math.max(a,b),first,last);
    svg+=`<rect x="${x(lo)}" y="${top}" width="${x(hi)-x(lo)}" height="${base-top}" fill="var(--blue)" opacity=".055"/>`;
    svg+=`<defs><clipPath id="${clip}"><rect x="${left}" y="${top-2}" width="${right-left}" height="${base-top+4}"/></clipPath></defs><g clip-path="url(#${clip})">`;
    for(const f of layers)for(const i of visible){
      const ref=f!==frame,points=f.rows;
      const {min,max}=f.stats[channels[i-1]];
      const stepped=points.every(row=>row[i]===min || row[i]===max) ||
        points.filter((row,j)=>j && row[i]===points[j-1][i]).length>points.length/2;
      const {y}=ranges.get(i);
      let d="",dots="",move=true;
      for(let k=ref?0:first;k<=(ref?points.length-1:last);k++){
        const v=ordinate(f,i,points[k][i]);
        if(!Number.isFinite(v)){move=true;continue}
        const px=+timeX(points[k][0],w).toFixed(2),py=+y(v).toFixed(2);
        d+=move?`M${px} ${py}`:stepped?`H${px}V${py}`:`L${px} ${py}`;
        move=false;
        if(!ref && (right-left)/(last-first)>11)dots+=`<circle cx="${px}" cy="${py}" r="1.8" fill="${pointColor(i)}"/>`;
      }
      svg+=`<path data-${ref?"reference":"signal"}="${esc(channels[i-1])}" d="${d}" fill="none" stroke="${pointColor(i)}" stroke-width="1.6" stroke-linejoin="round" ${ref?'stroke-dasharray="5 4" opacity=".65"':""}/>`+dots;
    }
    svg+="</g>";
    for(const [index,name,color] of [[a,"A","var(--amber)"],[b,"B","var(--blue)"]]){
      if(index<first || index>last)continue;
      const xx=x(index),dx=Math.abs(x(a)-x(b))<20?(name==="A"?-8:8):0;
      svg+=line(xx,top-5,xx,base,color,"3 3")+label(xx+dx,13,name,color);
      for(const i of visible)if(Number.isFinite(ordinate(frame,i,rows[index][i])))svg+=`<circle cx="${xx}" cy="${ranges.get(i).y(ordinate(frame,i,rows[index][i]))}" r="3.5" fill="${color}" stroke="var(--bg)" stroke-width="1.5"/>`;
    }
    plot.innerHTML=`<svg width="${w}" height="${h}" aria-hidden="true">${svg}</svg>`;
    plot.setAttribute("aria-valuenow",b);plot.setAttribute("aria-valuemax",rows.length-1);
  }
  function zoom(center,scale){
    const span=clamp(Math.round((last-first)*scale),5,rows.length-1);
    first=clamp(center-Math.floor(span/2),0,rows.length-1-span);last=first+span;
    draw();
  }
  function interact(plot){
    const local=e=>e.clientX-plot.getBoundingClientRect().left;
    const nearest=e=>{
      const px=local(e);
      let index=first;
      while(index<last && (xCoord(index,plot.clientWidth)+xCoord(index+1,plot.clientWidth))/2<px)index++;
      return index;
    };
    plot.onpointerdown=e=>{
      if(!rows.length)return;
      if(data.stream && !frozen){frozen=true;controls()}
      plot.focus();plot.setPointerCapture(e.pointerId);
      const pos=local(e),near=k=>Math.abs(pos-xCoord(k,plot.clientWidth))<8;
      drag={x:pos,first,last,key:e.shiftKey||near(a)?"a":near(b)||last-first===rows.length-1?"b":"pan"};
    };
    plot.onpointermove=e=>{
      if(!drag)return;
      if(drag.key==="pan"){
        const n=drag.last-drag.first;
        first=clamp(Math.round(drag.first+(drag.x-local(e))*n/(plot.clientWidth-left-14)),0,rows.length-1-n);
        last=first+n;
      }else{
        manual=true;
        if(drag.key==="a")a=nearest(e);else b=nearest(e);
      }
      draw();
    };
    plot.onpointerup=e=>{
      if(!drag)return;
      if(drag.key==="pan" && Math.abs(local(e)-drag.x)<4)drag.key="b";
      plot.onpointermove(e);drag=null;
    };
    plot.onlostpointercapture=()=>drag=null;
    plot.ondblclick=()=>{fit();draw()};
    plot.onwheel=e=>{
      if(!rows.length || plot.scrollHeight>plot.clientHeight+1 && !e.ctrlKey)return;
      e.preventDefault();
      zoom(nearest(e),e.deltaY>0?2:.5);
    };
    plot.onkeydown=e=>{
      if(!rows.length || !["ArrowLeft","ArrowRight"].includes(e.key))return;
      e.preventDefault();
      if(data.stream && !frozen){frozen=true;controls()}
      const next=clamp((e.shiftKey?a:b)+(e.key==="ArrowRight"?1:-1),first,last);
      manual=true;
      if(e.shiftKey)a=next;else b=next;
      draw();
    };
  }
  function configure(){
    modal(pxText("边沿触发"),`<label class="form-row">${pxText("通道")}<select id="ls-channel">${options(channels,channels[trigger.channel-1],s=>s)}</select></label>
      <label class="form-row">${pxText("边沿")}<select id="ls-edge">${options(["rise","fall"],trigger.rise?"rise":"fall",s=>s==="rise"?pxText("上升沿"):pxText("下降沿"))}</select></label>
      <label class="form-row">${pxText("阈值")}<input type="number" id="ls-level" step="any" required value="${trigger.level}"></label>
      <p class="hint">${pxText("定位可在当前窗口找到前两次越过阈值的采样点。等待触发将逐窗采集，命中后保留该窗口并停止采集。窗口之间有采样间隔。")}</p>
      <div class="modal-actions">${rows.length?button("locate","Crosshair",pxText("定位触发点"),pxText("定位触发点"),"secondary"):""}${button("arm","TriggerEdge",phase==="paused"?pxText("运行并等待触发"):pxText("等待触发"),pxText("单次触发"),"primary")}</div>`);
    const apply=(arm)=>{
      const level=document.querySelector("#ls-level");
      if(!level.reportValidity())return;
      trigger={level:level.valueAsNumber,channel:channels.indexOf(document.querySelector("#ls-channel").value)+1,rise:document.querySelector("#ls-edge").value==="rise"};
      rememberSettings();
      hidden.delete(trigger.channel);
      closeModal();fit();controls();draw();
      if(arm){
        frozen=false;
        window.sendLive({type:"sample",rate,count,continuous:false,trigger:{index:trigger.channel-1,level:trigger.level,rise:trigger.rise}});
      }else if(rows.length && hit==null)toast(pxText("当前窗口未越过指定阈值"));
    };
    if(rows.length)document.querySelector('[data-ls="locate"]').onclick=()=>apply(false);
    document.querySelector('[data-ls="arm"]').onclick=()=>apply(true);
  }
  function csv(win){
    const header=win.columns.map(name=>/[,"\n\r]/.test(name)?'"'+name.replaceAll('"','""')+'"':name);
    return [header,...win.rows].map(row=>row.join(",")).join("\n");
  }
  function act(e){
    const el=e.target.closest("[data-ls]");
    if(!el)return;
    const action=el.dataset.ls;
    switch(action){
      case "chooseSignals":return window.sendLive({type:"chooseSignals",tab});
      case "freeze":return select(frozen?null:frame);
      case "prev":case "next":{
        const list=timeline();
        return select(list[list.indexOf(frame)+(action==="prev"?-1:1)]??frame);
      }
      case "lock":reference=frame;return refresh();
      case "unlock":reference=null;return refresh();
      case "reference":return select(reference);
      case "once":case "stream":if(action==="once")frozen=false;return window.sendLive({type:"sample",rate,count,continuous:action==="stream"});
      case "stop":return window.sendLive({type:"stopSample"});
      case "scope":return showTab("scope");
      case "signal":{
        const index=+el.dataset.index;
        if(hidden.has(index))hidden.delete(index);
        else if(hidden.size>=channels.length-1)return toast(pxText("请至少保留一个可见通道"));
        else hidden.add(index);
        controls();draw();return;
      }
      case "lower":{
        const picker=find("#ls-rate");
        picker.value=data.samplingError.next;
        picker.dispatchEvent(new Event("change",{bubbles:true}));
        return;
      }
      case "relative":relative=!relative;rememberSettings();return refresh();
      case "scale":splitScale=!splitScale;rememberSettings();return refresh();
      case "trigger":return configure();
      case "export":return window.sendLive({type:"exportWindow",id:frame.id,frame});
      case "zoom":return zoom(Math.floor((a+b)/2),.5);
      case "fit":fit();draw();return;
      case "csv":
        window.sendLive({type:"copy",text:csv(frame)});
        return toast(pxText("已复制窗口 #{0} 的 {1} 组采样",frame.id,rows.length));
      case "cite":{
        const details=channels.map((name,i)=>{
          const [min,max]=stats(i+1);
          return name+" "+min+"…"+max+(frame.stats[name].frequency_hz==null?"":" · "+frequency(name)+" Hz")+" (A "+rows[a][i+1]+", B "+rows[b][i+1]+")";
        });
        const note=overlay()?pxText(" · 参考 #{0} · Δ峰峰值 {1}",reference.id,channels.map(name=>name+" "+(frame.stats[name].peak_to_peak-reference.stats[name].peak_to_peak)).join(" / ")):"";
        const recent=frames.at(-1).id-frame.id<keep;
        if(!recent && data.cited)window.sendLive({type:"citeWindow",id:null});
        return window.citeLive(pxText("窗口 #{0} · {1} · {2} Hz · {3} 点 · 迟到 {4} 帧 · A {5} ms · B {6} ms · Δt {7} ms · {8}{9}{10}{11}",frame.id,clock(frame),fmt(frame.hz),rows.length,frame.late,ms(rows[a][0]),ms(rows[b][0]),ms(rows[b][0]-rows[a][0]),relative?pxText("原始值 · "):"",details.join(" / "),note,recent?"":pxText(" · 历史窗口摘要")),recent?frame.id:undefined);
      }
    }
  }
  function mount(){
    root=document.querySelector(archive===true?"#dialog .ls-archive":"#panel-content .ls");
    if(!root)return;
    root.onclick=act;
    if(!channels.length)return;
    const picker=find("#ls-history");
    if(picker)picker.onblur=()=>{if(root && root.contains(picker))historyControls()};
    root.onchange=e=>{
      if(e.target===picker){
        const selected=picker.frames.find(f=>f.id===+picker.value);
        picker.blur();
        return select(selected);
      }
      if(e.target.id==="ls-rate"){
        rate=+e.target.value;
        count=Math.min(count,counts(rate).at(-1));
        find("#ls-count").innerHTML=options(counts(rate),count,v=>v+pxText(" 点"));
      }
      if(e.target.id==="ls-count")count=+e.target.value;
      if(e.target.id==="ls-rate" || e.target.id==="ls-count")rememberSettings();
      controls();
    };
    controls();
    if(tab==="scope"){
      const plot=find(".ls-plot");
      interact(plot);observer.observe(plot);draw();
    }else table();
  }
  function update(info,state){
    if(!root)return;
    data=info??{};phase=state;
    if(generation!==data.generation || revision!==data.signalRevision){
      const holder=root.parentElement;
      holder.innerHTML=render(tab,data,phase);
      mount();
      return;
    }
    if(!channels.length)return;
    const changed=sync();
    controls();
    if(changed){if(tab==="scope")draw();else table()}
  }
  function dispose(){observer.disconnect();drag=null;root=null}
  function save(){
    return {generation,revision,rate,count,trigger,relative,splitScale,hidden:[...hidden],
      frozen,reference,frame:frozen?frame:null,a,b,first,last,manual,scaleKey,scales:[...scales]};
  }
  function restore(info,saved){
    remember(info);
    if(!saved || saved.generation!==generation || saved.revision!==revision)return;
    const byId=new Map([...(saved.frames??[]),...frames].map(f=>[f.id,f]));
    frames=[...byId.values()].sort((x,y)=>x.id-y.id).slice(-keep);
    ({rate,count,trigger,relative,splitScale,frozen,a,b,first,last,manual,scaleKey}=saved);
    hidden=new Set(saved.hidden);
    scales.clear();
    for(const [key,value] of saved.scales)scales.set(key,value);
    reference=byId.get(saved.reference?.id)??saved.reference;
    frame=frozen?(byId.get(saved.frame?.id)??saved.frame):frames.at(-1);
    rows=frame?.rows??[];
    if(first==null || last>=rows.length || last<first)fit();
    else if(rows.length)align();
  }
  return {render,mount,dispose,update,remember,recall,save,restore};
}
if(typeof window!=="undefined")window.liveScope=createLiveScope();
if(typeof module!=="undefined")module.exports={needsLanes,scopeOptions};
