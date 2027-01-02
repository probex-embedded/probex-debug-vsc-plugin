// The snapshot and both analysis views use the same finite set of samples.
const scope = (() => {
  const embedded=()=>document.body?.classList.contains("native-tools");
  const channels = [
    {name:"i_meas",get label(){return pxText("实测电流")},color:"var(--cyan)",offset:0x40},
    {name:"i_ref",get label(){return pxText("参考电流")},color:"var(--purple)",offset:0x44},
    {name:"i_limit",get label(){return pxText("保护阈值")},color:"var(--red)",offset:0x08}
  ];
  let rate=10, selected=[true,true,false], visible=[true,true,false], data=[];
  let trigger={edge:"rise", level:3.2}, span=20, a=12.8, b=null, capture=1;
  let center=10, drag=null, moved=false, playback=null;
  const sample = t => {
    const phase = (t - 12.8) * Math.PI / 2.2;
    const ref = 1.56 + 0.98*Math.cos(phase + 0.55);
    const signal = 1.52 + 1.02*Math.cos(phase) + 0.05*Math.sin(phase*11)
       + 0.034*Math.sin(phase*23) + 1.30*Math.exp(-(((t-12.8)/0.185)**2));
    return [t,signal,ref,3.2];
  };
  function collect() {
    data = Array.from({length:20*rate+1},(_,i)=>sample(i/rate));
    span=20; center=10; a=12.8; b=null;
  }
  let windowKey;
  function syncWindow(){
    const key=session.generation+"/"+activeTarget.id;
    if(key!==windowKey){
      windowKey=key;
      evidence();
    }
  }
  const point = t => data[Math.round(t*rate)];
  function triggerTime() {
    if (!selected[0]) return null;
    return data.find((row,i) => i && (trigger.edge==="rise"
      ? row[1]>=trigger.level && data[i-1][1]<trigger.level
      : row[1]<=trigger.level && data[i-1][1]>trigger.level))?.[0] ?? null;
  }
  function series() {
    return channels.map((c,i)=>({...c,i})).filter(c=>selected[c.i]);
  }
  function chart() {
    syncWindow();
    return `<div class="scope">
      <div class="scope-tools">
        ${series().map(c=>`<button class="legend ${visible[c.i]?"":"off"}" data-action="signal" data-value="${c.i}" title="${pxText("{0} · 显示或隐藏",c.label)}"><i style="background:${c.color}"></i>${c.name}</button>`).join("")}
        <span class="spacer"></span>
        <button class="rate" data-action="tab" data-value="sampling" title="${pxText("设置周期采样")}">${icon("Radio",15)} ${rate} kHz</button>
        <button data-action="trigger" class="trigger" title="${pxText("设置单次触发")}">${icon("Activity",15)} ${trigger.edge==="rise"?pxText("上升沿"):pxText("下降沿")} ${trigger.level.toFixed(2)} A</button>
        <span class="divider"></span>
        ${tool("zoom-in","ZoomIn",pxText("放大波形"))}${tool("fit","ScanLine",pxText("还原全窗口和游标"))}${embedded()?tool("export","FileBinary",pxText("查看和复制采样 CSV")):tool("export","Download",pxText("导出本次采样 CSV"))}
      </div>
      <div id="plot" tabindex="0" role="slider" aria-label="${pxText("电流波形，方向键移动游标，单击设置第二游标")}" aria-valuemin="0" aria-valuemax="20"></div>
      <div class="scope-caption"><button data-action="playback" title="${pxText("慢速回放本次采样")}">${pxText("{0} 回放 #{1}",icon("CirclePlay",14),capture)}</button><span class="measure"></span><span class="spacer"></span><button data-action="wave-ai">${embedded()?icon("Pin",13)+pxText(" 加入调试记录"):icon("Sparkles",13)+pxText(" 发送给 AI")}</button></div>
    </div>`;
  }
  const observer = new ResizeObserver(()=>draw());
  function draw(hover=null) {
    const plot=document.querySelector("#plot");
    if(!plot || !plot.clientWidth || !plot.clientHeight) return;
    const w=plot.clientWidth,h=plot.clientHeight;
    const left=39,right=w-19,top=20,base=h-31;
    const start=center-span/2, end=center+span/2;
    const x=t=>left+(t-start)*(right-left)/span;
    const y=v=>base-v*(base-top)/4;
    let svg="";
    const line=(x1,y1,x2,y2,stroke,dash="")=>`<path d="M${x1},${y1} L${x2},${y2}" fill="none" stroke="${stroke}" stroke-dasharray="${dash}"/>`;
    const label=(xp,yp,txt,color="#929bac",anchor="middle")=>`<text fill="${color}" x="${xp}" y="${yp}" text-anchor="${anchor}">${txt}</text>`;
    const pin=(xp,yp,txt,bg,fg)=> {
      const width=txt.length*6.65+12;
      const cx=Math.max(width/2+2,Math.min(w-width/2-2,xp));
      return `<rect x="${cx-width/2}" y="${yp-13}" width="${width}" height="19" rx="4" fill="${bg}"/>` +label(cx,yp+0.4,txt,fg);
    };
    const inRange=t=>t!==null && t>=start && t<=end;
    const ticks=w<510?4:10;
    for(let i=0;i<=ticks;i++) {
      const t=start+i*span/ticks;
      svg+=line(x(t),top,x(t),base,"#2d333c");
      if(![a,b].some(z=>inRange(z)&&Math.abs(x(t)-x(z))<43)){
        svg+=label(x(t),base+19,(+t.toFixed(2))+(i===ticks?" ms":""),"#9199a8",i===ticks?"end":"middle");
      }
    }
    for(let i=0;i<=4;i++){
      svg+=line(left,y(i),right,y(i),"#30353d")+label(left-9,y(i)+4,i===4?"4 A":i+".0","#929bac","end");
    }
    if(selected[0]){
      svg+=line(left,y(trigger.level),right,y(trigger.level),"var(--red)","5 5");
      svg+=label(left+5,y(trigger.level)-5,trigger.level.toFixed(2)+" A","var(--red)","start");
    }
    const active=series().filter(c=>visible[c.i]);
    for(const c of [...active].reverse()){
      const path=data.filter(p=>inRange(p[0])).map((p,j)=>(j?"L":"M")+x(p[0]).toFixed(2)+","+y(p[c.i+1]).toFixed(2)).join(" ");
      svg+=`<path d="${path}" stroke="${c.color}" stroke-width="${c.i===0?2:1.8}" stroke-linejoin="round" stroke-linecap="round" fill="none"/>`;
    }
    for(const t of [b,a]){
      if(!inRange(t)) continue;
      const color=t===a?"var(--amber)":"var(--blue)";
      svg+=line(x(t),top-6,x(t),base,color,"3 3");
      if (t===a || !inRange(a) || Math.abs(x(t)-x(a))>72)
        svg+=pin(x(t),base+19,t.toFixed(2)+" ms","var(--bg)",color);
      for(const c of active){
        const v=point(t)[c.i+1], cx=x(t),cy=y(v);
        const isPeak=t===a && c.i===0;
        if (isPeak) {
          svg+=`<circle cx="${cx}" cy="${cy}" r="9" fill="#ffad6a33"/>`;
          svg+=pin(cx+(cx>right-72?-40:40),Math.max(15,cy-5),v.toFixed(2)+" A","var(--bg)",color);
        }
        svg+=`<circle cx="${cx}" cy="${cy}" r="${isPeak?4:3.5}" fill="${isPeak?color:c.color}" stroke="var(--bg)" stroke-width="1.5"/>`;
      }
    }
    if(hover!==null && inRange(hover)) svg+=line(x(hover),top,x(hover),base,"#a2abb7","2 3");
    plot.innerHTML=`<svg width="${w}" height="${h}" aria-hidden="true">${svg}</svg>`;
    plot.setAttribute("aria-valuenow",b??a);
    plot.onpointerdown=e=>{
      moved=false;
      if(span<20){
        drag={clientX:e.clientX, center};
        plot.setPointerCapture(e.pointerId);
      }
    };
    plot.onpointermove=e=>{
      if(drag){
        const delta=e.clientX-drag.clientX;
        if(Math.abs(delta)>3) moved=true;
        center=Math.max(span/2,Math.min(20-span/2,drag.center-delta*span/(right-left)));
        draw();
      } else draw(readTime(e));
    };
    plot.onlostpointercapture=()=>drag=null;
    plot.onpointerleave=()=>draw();
    plot.onclick=e=>{
      if(moved)return;
      stopPlayback();
      if(e.shiftKey) a=readTime(e); else b=readTime(e);
      draw();
    };
    plot.ondblclick=()=>action("fit");
    plot.onkeydown=e=>{
      if(e.key==="ArrowRight"||e.key==="ArrowLeft"){
        e.preventDefault(); b=Math.round(Math.min(end, Math.max(start,(b??a)+(e.key==="ArrowRight"?1:-1)/rate))*rate)/rate; draw();
      }
    };
    function readTime(e){
      const dx=e.clientX-plot.getBoundingClientRect().left-left;
      return Math.round((start+Math.max(0, Math.min(1, dx/(right-left)))*span)*rate)/rate;
    }
    const t=hover??b??a;
    const values=active.map(c=>`<b style="color:${c.color}">${point(t)[c.i+1].toFixed(2)} A</b>`).join(" ");
    plot.nextElementSibling.querySelector(".measure").innerHTML=
       (b!==null?`Δt ${(b-a).toFixed(2)} ms`:hover!==null?hover.toFixed(2)+" ms":pxText("游标 A"))+"　"+values;
  }
  function config(){
    syncWindow();
    return `<div class="sample-settings">
      <div class="sample-toolbar">
        <b>${pxText("{0} 探针定时采样",icon("Radio"))}</b>
        <label>${pxText("采样率")} <select id="rate">${[5,10,20].map(r=>`<option value="${r}" ${r===rate?"selected":""}>${r} kHz</option>`).join("")}</select></label>
        <span id="interval"></span><span class="spacer"></span>
        <button data-action="capture" class="primary">${pxText("{0} 采集一窗",icon(embedded()?"SingleCapture":"Play",14))}</button>
      </div>
      <table class="data-table">
        <thead><tr><th>${pxText("选择变量")}</th><th>${pxText("地址 · {0}",activeTarget.access)}</th><th>${pxText("类型")}</th><th>${pxText("最小值")}</th><th>${pxText("最大值")}</th></tr></thead>
        <tbody>${channels.map((c,i)=> {
          const values=data.map(row=>row[i+1]);
          return `<tr><td><label><input type="checkbox" data-index="${i}" ${selected[i]?"checked":""}> <span style="color:${c.color}">${c.name}</span></label></td><td>${hex(activeTarget.ram+c.offset)}</td><td>float</td><td>${selected[i]?Math.min(...values).toFixed(2)+" A":"—"}</td><td>${selected[i]?Math.max(...values).toFixed(2)+" A":"—"}</td></tr>`;
        }).join("")}</tbody>
      </table>
      <div class="sample-summary">${pxText("窗口 #{0} · {1} kHz · {2} 组 · 20 ms · 模拟回放",capture,rate,data.length)} <span class="spacer"></span><button data-action="tab" data-value="scope">${pxText("{0} 查看波形",icon("Activity"))}</button><button data-action="export">${icon(embedded()?"FileBinary":"Download")} CSV</button></div>
      <p class="hint">${pxText("按同一采样周期依次读取所选地址。调节配置后，点击「采集一窗」重放故障前的 20 ms。")}</p>
    </div>`;
  }
  function mount(){
    stopPlayback();
    drag=null;
    observer.disconnect();
    const plot=document.querySelector("#plot"),rateInput=document.querySelector("#rate");
    if(plot){
      observer.observe(plot);
      plot.title=pxText("单击设置第二游标，Shift + 单击移动主游标，放大后拖动，双击复位");
      draw();
    }
    if(rateInput) {
      rateInput.onchange=()=>document.querySelector("#interval").textContent=pxText("每 {0} µs",1000/rateInput.value);
      rateInput.onchange();
    }
  }
  function stopPlayback(){
    clearInterval(playback);
    playback=null;
    const btn=document.querySelector('[data-action="playback"]');
    if(btn) btn.innerHTML=icon("CirclePlay",14)+pxText(" 回放 #")+capture;
  }
  function playWindow(){
    if(playback!==null) return stopPlayback();
    const btn=document.querySelector('[data-action="playback"]');
    btn.innerHTML=icon("CirclePause",14)+pxText(" 暂停");
    span=20;center=10;
    let index=0;
    playback=setInterval(()=>{
      b=data[index++][0];
      draw();
      if(index>=data.length)stopPlayback();
    },4000/data.length);
  }
  function csv(){
    return ["time_ms,"+series().map(c=>c.name+"_A").join(","),...data.map(row=>[row[0].toFixed(3),...series().map(c=>row[c.i+1].toFixed(5))].join(","))].join("\n");
  }
  function action(name,value){
    syncWindow();
    if(name!=="playback")stopPlayback();
    switch(name){
      case "playback":return playWindow();
      case "signal":
        if(visible.filter(Boolean).length===1 && visible[value]) return toast(pxText("请至少保留一条曲线"));
        visible[value]=!visible[value]; renderPanel(); break;
      case "fit": center=10; span=20; a=12.8; b=null; draw(); break;
      case "zoom-in":
        span=span<=2.5?20:span/2;
        center=Math.min(20-span/2,Math.max(span/2,b??a));draw();break;
      case "capture":{
        const checks=[...document.querySelectorAll(".sample-settings [data-index]")].map(e=>e.checked);
        if(!checks.includes(true)) return toast(pxText("请至少选择一个变量"));
        rate=Number(document.querySelector("#rate").value);
        selected=checks; visible=[...checks]; capture++; collect();
        showTab("scope");
        toast(pxText("已回放 {0} 组 · {1} kHz · 20 ms",data.length,rate));break;
      }
      case "trigger":
        if(!selected[0]) return toast(pxText("请在周期采样中启用 i_meas"));
        modal(pxText("单次触发"),`<div class="form-row">${pxText("通道")} <code>i_meas</code></div>
          <label class="form-row">${pxText("方向")} <select id="edge"><option value="rise">${pxText("上升沿")}</option><option value="fall" ${trigger.edge==="fall"?"selected":""}>${pxText("下降沿")}</option></select></label>
          <label class="form-row">${pxText("电平 (A)")} <input id="level" required type="number" min="0" max="4" step="any" value="${trigger.level}"></label>
          <p class="hint">${pxText("从当前窗口的起点开始，定位第一次跨越触发电平的采样点。")}</p>
          <div class="modal-actions"><button class="primary" data-action="trigger-set">${pxText("定位触发点")}</button></div>`); break;
      case "trigger-set":{
        const level=document.querySelector("#level").valueAsNumber;
        if(!(level>=0&&level<=4)) {
          document.querySelector("#level").reportValidity();
          return;
        }
        trigger={edge:document.querySelector("#edge").value,level};
        const t=triggerTime();
        if(t!==null){a=t;b=null}
        span=20;center=10;closeModal();renderPanel();
        toast(t===null?pxText("当前窗口未触发，保留原游标"):pxText("首次触发 · {0} ms",a.toFixed(2)));break;
      }
      case "wave-ai":
        attachEvidence(pxText("窗口 #{0} · {1} ms · {2}",capture,(b??a).toFixed(2),series().filter(c=>visible[c.i]).map(c=>c.name+" "+point(b??a)[c.i+1].toFixed(2)+" A").join(" / ")));break;
      case "export":{
        if (document.documentElement.classList.contains("webview")){
          modal(pxText("采样数据 · CSV"),`<p class="hint">${pxText("复制当前窗口的 {0} 组样本，保存为 CSV。",data.length)}</p><textarea class="csv" readonly>${csv()}</textarea>`);
          document.querySelector(".csv").select();break;
        }
        const link=document.createElement("a");
        link.href=URL.createObjectURL(new Blob([csv()],{type:"text/csv;charset=utf-8"}));
        link.download=`probex-window-${capture}.csv`;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1500);break;
      }
    }
  }
  function evidence(){
    stopPlayback();
    selected=[true,true,false];visible=[true,true,false];trigger={edge:"rise",level:3.2};
    rate=10;capture=1;collect();
  }
  return {chart,config,mount,action,evidence};
})();
