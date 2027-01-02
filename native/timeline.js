// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const host=acquireVsCodeApi(),$=s=>document.querySelector(s);
const canvas=$("canvas"),ctx=canvas.getContext("2d"),events=$("#events"),list=$("#events>div");
let occupancy,data,rows=[],lanes=[],cursor,selected,left,right;
const topY=30,rowH=31;
const t=(zh,en)=>probeXLocale.language==="en"?en:zh;
const us=v=>Number(v.toFixed(3))+" µs";
const width=()=>data.to-data.from;
const x=time=>left+(time-data.from)*(right-left)/(width()||1);
const at=p=>data.from+width()*(p-left)/(right-left);
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const formatTime=v=>Math.abs(v)>=1e6?Number((v/1e6).toFixed(6))+" s":Math.abs(v)>=1000?Number((v/1000).toFixed(3))+" ms":us(v);
const toolbar=document.createElement("div"),filters=document.createElement("div");
$("header").append(toolbar,filters);
function dropdown(parent){
  const el=document.createElement("select");
  parent.append(el);
  return el;
}
function options(el,items){
  const signature=JSON.stringify(items);
  if(el.signature===signature)return;
  el.signature=signature;
  const previous=el.value;
  el.replaceChildren(...items.map(([value,label])=>new Option(label,value)));
  if(items.some(([v])=>String(v)===previous))el.value=previous;
}
function button(label,click,parent=toolbar){
  const el=document.createElement("button");
  el.textContent=label;
  el.onclick=click;
  parent.append(el);
  return el;
}
const title=document.createElement("strong"),search=document.createElement("input");
search.type="search";
toolbar.append(title);
const prev=button("‹",()=>move(-1)),next=button("›",()=>move(1));
const minus=button("−",()=>zoom(2)),scale=dropdown(toolbar),plus=button("+",()=>zoom(.5));
const follow=button("",()=>data && request(data.from,width(),!data.follow));
const stream=button("",()=>host.postMessage({type:"liveTimeline"}));
const capture=button("",()=>host.postMessage({type:data?.recording?"stopCapture":"recordTimeline"}));
const openFile=button("",()=>host.postMessage({type:"openTimeline"}));
const csv=button("CSV",()=>host.postMessage({type:"exportCsv"}));
const clearView=button("",()=>{
  const restore=data.cleared;
  marks=[];armed=false;selected=cursor=undefined;
  $("footer").textContent="";
  updateMeasurement();
  host.postMessage({type:"range",clear:!restore,restore,from:0,span:0,follow:!restore});
});
const pages=document.createElement("span");
const before=button("‹",()=>pageBy(-1),pages),pageLabel=document.createElement("span");
pages.append(pageLabel);
const after=button("›",()=>pageBy(1),pages);
function pageBy(dir){
  host.postMessage({type:"range",from:data.from,span:width(),page:data.page+dir});
}
// Keep the Insight window presets in microseconds, independently of target clock.
const presets=[20,50,100,200,500,1000,2000,5000,10000,50000,100000,500000,1000000,5000000,10000000];
const kind=dropdown(filters),laneFilter=dropdown(filters),api=dropdown(filters);
filters.append(search);
const clear=button("",()=>{
  kind.value=laneFilter.value=api.value=search.value="";
  filterChanged();
},filters);
const names=new Set();
const columns=document.createElement("div");
columns.className="row columns";
events.before(columns);
const overview=document.createElement("canvas"),bar=document.createElement("div"),stats=document.createElement("div");
overview.id="overview";bar.id="measurement";stats.id="stats";
$("#lanes").before(overview);
$("#pan").replaceWith(bar);
stats.hidden=true;
events.after(stats);
let marks=[],armed=false,editing,nav,result,serial=0,showStats=false;
const measure=button("",()=>{armed=!armed;controls()},bar);
const readout=document.createElement("span");
bar.append(readout);
const fit=button("",()=>request(Math.min(...marks),delta()),bar);
const toggle=button("",()=>{showStats=!showStats;controls();table()},bar);
const reset=button("",()=>{marks=[];armed=false;updateMeasurement()},bar);
const delta=()=>Math.abs(marks[0]-marks[1]);
const colors=[];
function controls(){
  measure.textContent=t("测量","Measure");
  measure.title=t("依次点击时间线或事件放置 A、B，拖动游标调整","Click the timeline or events for A and B. Drag markers to adjust.");
  measure.setAttribute("aria-pressed",String(armed));
  readout.replaceChildren();
  marks.forEach((value,i)=>{
    const el=button("AB"[i]+" "+formatTime(value),()=>request(value-width()/2,width()),readout);
    el.style.color=i?"var(--amber)":"var(--blue)";
    el.title=t("居中显示游标","Center on cursor");
  });
  if(marks.length===2)readout.append("Δ "+formatTime(delta()));
  else if(armed)readout.append(t("点击轨道或事件放置 ","Click track or event for ")+"AB"[marks.length]);
  fit.textContent=t("放大区间","Zoom to A–B");
  toggle.textContent=showStats?t("事件列表","Events"):t("区间统计","Statistics");
  fit.hidden=toggle.hidden=!delta();
  reset.textContent=t("清除游标","Clear cursors");reset.hidden=!marks.length;
  columns.hidden=events.hidden=showStats;
  stats.hidden=!showStats;
  if(showStats)renderStats();
}
function updateMeasurement(){
  result=undefined;
  if(!delta())showStats=false;
  host.postMessage({type:"measure",id:++serial,from:delta()?Math.min(...marks):0,to:delta()?Math.max(...marks):0});
  controls();draw();
}
function place(time){
  if(marks.length===2)marks=[];
  marks.push(time);
  if(marks.length===2){armed=false;showStats=!!delta()}
  if(data.follow)request(data.from,width());
  updateMeasurement();
}
function renderStats(){
  stats.replaceChildren();
  if(!result || result.error){stats.textContent=result?.error??t("统计中…","Calculating…");return}
  const title=document.createElement("div");
  title.textContent=t("全部轨道","All tracks")+" · "+result.count+t(" 个事件"," events")+" · "+t("缺口 ","Gaps ")+result.gaps;
  title.append(" · "+t("非空闲 ","Non-idle ")+result.activePct.toFixed(3)+"% · "+t("切换 ","Switches ")+result.switches+" ("+result.rate.toFixed(1)+"/s) · "+t("中断嵌套 ","IRQ depth ")+result.depth+" ");
  button(data.session?t("引用到 AI","Share with AI"):t("复制区间","Copy interval"),()=>host.postMessage({type:"shareInterval"}),title);
  stats.append(title);
  const table=document.createElement("table");
  const row=values=>{
    const line=table.insertRow();
    for(const value of values)line.insertCell().textContent=value;
    return line;
  };
  row([t("轨道","Track"),t("运行时间","Run time"),t("区间占比","Share"),t("最长就绪等待","Max ready delay"),t("完整片段","Complete"),t("执行 最短 / 平均 / 最长","Run min / avg / max"),t("中断抢占","IRQ preemptions"),t("调度间隔极差","Start interval range")]);
  for(const l of result.tracks){
    const percent=l.us/delta()*100;
    const m=l.execution;
    const line=row([l.name,formatTime(l.us),percent>0 && percent<.01?"<0.01%":percent.toFixed(2)+"%",l.delay==null?"—":formatTime(l.delay),
      m?.count??0,m?[m.min,m.sum/m.count,m.max].map(formatTime).join(" / "):"—",l.preemptions,
      l.period?.count>1?formatTime(l.period.max-l.period.min):"—"]);
    if(data.session && data.lanes.some(lane=>lane.id===l.id && lane.kind==="task")){
      line.cells[0].textContent="";
      const locate=button(l.name+" ↗",()=>host.postMessage({type:"task",id:l.id,name:l.name}),line.cells[0]);
      locate.title=t("定位当前停机任务和源码","Locate task and source at current stop");
    }
    table.rows[table.rows.length-1].cells[2].style.setProperty("--share",percent+"%");
  }
  stats.append(table);
}
function drawOverview(){
  const w=overview.clientWidth,h=overview.clientHeight,r=window.devicePixelRatio||1;
  if(!w || !data.duration)return;
  overview.width=w*r;overview.height=h*r;
  const c=overview.getContext("2d");
  c.scale(r,r);
  const {bins,step,origin=0}=data.overview;
  const peak=Math.max(1,...Array.from(bins,v=>v||0));
  const scaleX=w/(data.duration-origin||1),px=v=>(v-origin)*scaleX;
  c.fillStyle=getComputedStyle(document.body).getPropertyValue("--vscode-charts-blue").trim()||"#539fcf";
  c.globalAlpha=.65;
  bins.forEach((n,i)=>{if(n)c.fillRect(px(origin+i*step),h,Math.max(1,step*scaleX),(4-h)*n/peak)});
  const start=px(nav?.from??data.from),end=px(nav?.to??data.to);
  c.globalAlpha=.16;c.fillRect(start,0,end-start,h);
  c.globalAlpha=1;c.strokeStyle=c.fillStyle;
  c.strokeRect(start+.5,.5,Math.max(1,end-start-1),h-1);
  for(const edge of [start,end])c.fillRect(clamp(edge-2,0,w-4),h/2-7,4,14);
  marks.forEach((v,i)=>{c.fillStyle=colors[i];c.fillRect(px(v),0,2,h)});
}
overview.onpointerdown=e=>{
  if(e.button!==0 || !data?.duration)return;
  overview.setPointerCapture(e.pointerId);
  const unit=(data.duration-data.floor)/overview.clientWidth,p=data.floor+e.offsetX*unit;
  const edge=width()>14*unit && Math.min(Math.abs(p-data.from),Math.abs(p-data.to))<6*unit;
  nav={unit,from:data.from,to:data.to,span:width(),offset:p>=data.from && p<=data.to?p-data.from:width()/2,
    edge:edge?(p<(data.from+data.to)/2?"from":"to"):null};
  overview.onpointermove(e);
};
overview.onpointermove=e=>{
  if(!data?.duration)return;
  if(!nav){
    const p=data.floor+e.offsetX*(data.duration-data.floor)/overview.clientWidth;
    overview.title=formatTime(p)+" / "+formatTime(data.duration)+" · "+t("全局事件密度 · 拖动视窗或边缘","Event density · Drag window or edges");
    overview.style.cursor=Math.min(Math.abs(p-data.from),Math.abs(p-data.to))*overview.clientWidth/(data.duration-data.floor||1)<6?"ew-resize":"grab";
    return;
  }
  const p=data.floor+e.offsetX*nav.unit;
  if(nav.edge==="from")nav.from=clamp(p,data.floor,nav.to-nav.unit);
  else if(nav.edge==="to")nav.to=clamp(p,nav.from+nav.unit,data.duration);
  else{
    nav.from=clamp(p-nav.offset,data.floor,data.duration-nav.span);
    nav.to=nav.from+nav.span;
  }
  drawOverview();
};
overview.onpointerup=e=>{
  if(!nav)return;
  overview.onpointermove(e);
  request(nav.from,nav.to-nav.from);
  nav=undefined;
};
overview.onpointercancel=()=>{nav=undefined;drawOverview()};
overview.tabIndex=0;
overview.onkeydown=e=>{
  if(e.key==="ArrowLeft" || e.key==="ArrowRight"){e.preventDefault();move(e.key==="ArrowLeft"?-1:1)}
};
function drawMarks(h,background){
  if(!marks.length)return;
  if(delta()){
    ctx.fillStyle=colors[0];ctx.globalAlpha=.09;
    const bound=v=>clamp(x(v),left,right);
    ctx.fillRect(bound(marks[0]),21,bound(marks[1])-bound(marks[0]),h);
    ctx.globalAlpha=1;
  }
  marks.forEach((v,i)=>{
    if(v<data.from || v>data.to)return;
    const p=x(v),label=clamp(p-7,left,right-14);
    ctx.fillStyle=colors[i];ctx.fillRect(p,17,1,h);ctx.fillRect(label,2,14,16);
    ctx.fillStyle=background;ctx.fillText("AB"[i],label+3,14);
  });
}

function filterChanged(){
  if(!data)return;
  events.scrollTop=0;
  render();
}
kind.onchange=()=>{laneFilter.value="";filterChanged()};
laneFilter.onchange=api.onchange=search.oninput=filterChanged;
scale.onchange=()=>{
  if(!data)return;
  if(scale.value==="start")request(0,0);
  else if(scale.value)zoom(Number(scale.value)/(width()||1));
};
function request(from,span,follow=false){
  host.postMessage({type:"range",from,span,follow});
}
function move(dir){if(data)request(data.from+width()*dir,width())}
function zoom(k,point){
  if(!data?.duration)return;
  const time=point??(cursor>=data.from && cursor<=data.to?cursor:(data.from+data.to)/2);
  const span=clamp(width()*k,Math.min(.001,data.duration),data.duration);
  request(time-(time-data.from)*span/(width()||1),span,data.follow && point==null);
}
for(const el of [prev,next,plus,minus,follow])el.disabled=true;
function labels(){
  if(!toolbar.isConnected)return;
  controls();overview.setAttribute("aria-label",t("全局事件密度，左右键翻页","Event density, left and right arrows to page"));
  columns.replaceChildren(...[t("时间 (µs)","Time (µs)"),t("上下文","Context"),t("事件","Event"),t("详情","Details")].map(text=>{
    const cell=document.createElement("span");cell.textContent=text;return cell;
  }));
  title.textContent=t("RTOS 时间线","RTOS Timeline");
  search.placeholder=t("筛选任务、中断或事件","Filter task, IRQ or event");
  search.setAttribute("aria-label",search.placeholder);
  clear.textContent=t("清除","Clear");
  options(kind,[["",t("全部轨道","All tracks")],["task",t("任务","Tasks")],["isr",t("中断","Interrupts")],["idle",t("空闲","Idle")]]);
  clearView.title=t("仅清空视窗，保留原始录制","Clear view only, keep the recording");
  openFile.textContent=t("打开","Open");
  csv.title=t("导出全部事件","Export all events");
  before.title=t("上一页事件","Previous event page");
  after.title=t("下一页事件","Next event page");
  for(const [el,label] of [[scale,t("时间窗 · 拖选放大，双击还原","Time window · Drag to zoom, double-click to reset")],[kind,t("轨道类别","Track type")],[laneFilter,t("轨道","Track")],[api,t("事件类型","Event type")],[prev,t("上一段","Previous")],[next,t("下一段","Next")],[minus,t("缩小","Zoom out")],[plus,t("放大","Zoom in")]]){
    el.title=label;el.setAttribute("aria-label",label);
  }
  if(!data)$("#status").textContent=t("等待 SystemView 数据…","Waiting for SystemView…");
  else render();
}
function render(){
  const q=search.value.toLowerCase().trim();
  const available=data.lanes.filter(l=>!kind.value || kind.value===l.kind);
  options(laneFilter,[["",t("所有名称","All names")],...available.map(l=>[String(l.id),l.name])]);
  options(api,[["",t("全部事件","All events")],...[...names].sort().map(n=>[n,n])]);
  const tracks=available.filter(l=>!laneFilter.value || String(l.id)===laneFilter.value);
  const allowed=new Set(tracks.map(l=>l.id));
  const restricted=kind.value || laneFilter.value;
  const match=e=>(!restricted || allowed.has(e.laneId)) && (!api.value || api.value===e.apiName)
    && (!q || (e.contextName+" "+e.apiName+" "+e.detail).toLowerCase().includes(q));
  rows=data.events.filter(match);
  const ids=new Set(rows.map(e=>e.laneId));
  lanes=tracks.filter(l=>ids.has(l.id) || (!api.value && (!q || l.name.toLowerCase().includes(q))));
  clear.disabled=!(restricted || api.value || q);
  if(selected!=null && !rows.some(e=>e.id===selected)){selected=cursor=undefined;$("footer").textContent=""}
  scale.disabled=!data.duration;
  options(scale,[["",""],["start",t("重置视窗","Reset window")],...presets.filter(n=>n<data.duration && n!==width()).map(n=>[n,formatTime(n)])]);
  scale.options[0].text=formatTime(width());
  scale.value="";
  updateStatus();
  events.dataset.empty=rows.length?"":clear.disabled?t("当前时间窗内没有事件","No events in this window"):t("没有匹配的事件","No matching events");
  list.style.height=24*rows.length+"px";
  if(data.follow && selected==null && clear.disabled)events.scrollTop=list.offsetHeight;
  draw();table();
}
function updateStatus(){
  const status=$("#status");
  clearView.hidden=!data.recording && !data.cleared;
  clearView.textContent=data.cleared?t("恢复全程","Restore all"):t("清屏","Clear view");
  stream.hidden=data.recording;
  stream.textContent=t("实时采集","Live capture");
  capture.textContent=data.stream && data.recording?t("停止采集","Stop capture"):data.recording?t("停止录制","Stop recording"):t("录制","Record");
  capture.classList.toggle("recording",data.recording);
  follow.textContent=data.follow?t("实时跟随","Live"):t("跟随末尾","Follow end");
  follow.title=data.follow?t("冻结视窗，继续采集","Freeze view, keep capturing"):t("跳到最新事件","Jump to latest");
  follow.hidden=data.finished;
  follow.disabled=!data.duration;
  status.className=data.error || data.lost || data.gaps?"warn":"";
  status.textContent=[data.recording && !data.total?t("等待 SystemView 数据…","Waiting for SystemView…"):"",formatTime(data.from)+" – "+formatTime(data.to),rows.length+" / "+data.events.length+" "+(data.page==null?t("窗口事件","in window"):t("本页事件","on page")),t("总计 ","Total ")+data.total,
    t("丢失","Lost")+" "+data.lost,t("缺口","Gaps")+" "+data.gaps,data.error].filter(Boolean).join("   ·   ");
  prev.disabled=data.from<=data.cutoff;next.disabled=data.to>=data.duration;
  plus.disabled=width()<=.001;minus.disabled=width()>=data.duration-data.cutoff;
  follow.setAttribute("aria-pressed",String(data.follow));
  if(data.page!=null){
    pageLabel.textContent=(data.page-data.pageFirst+1)+" / "+(data.pageLast-data.pageFirst+1);
    pages.title=formatTime(data.detailFrom)+" – "+formatTime(data.detailTo);
    before.disabled=data.page===data.pageFirst;after.disabled=data.page===data.pageLast;
    status.append(pages);
  }
}
function draw(){
  if(!data)return;
  const theme=getComputedStyle(document.body);
  colors[0]=theme.getPropertyValue("--blue").trim();
  colors[1]=theme.getPropertyValue("--amber").trim();
  drawOverview();
  const h=topY+lanes.length*rowH+1;
  canvas.style.height=h+"px";
  const w=$("#lanes").clientWidth,ratio=window.devicePixelRatio||1;
  if(w<1)return;
  canvas.style.width=w+"px";canvas.width=w*ratio;canvas.height=h*ratio;
  ctx.scale(ratio,ratio);
  left=Math.min(164,w*.31);right=w-8;
  const fg=theme.color;
  const color=(k,fallback)=>theme.getPropertyValue("--vscode-charts-"+k).trim()||fallback;
  const palette=[color("blue","#56a8ed"),color("green","#40bfa2"),color("purple","#b193ea"),color("yellow","#e6b85e")];
  ctx.font="12px "+theme.fontFamily;
  const target=(width()||1)/Math.max(1,(right-left)/105);
  const base=10**Math.floor(Math.log10(target));
  const step=base*([1,2,5,10].find(n=>n*base>=target)??10);
  ctx.fillStyle=fg;
  ctx.textAlign="center";
  const first=Math.ceil(data.from/step);
  for(let j=0;j<=Math.ceil(width()/step);j++){
    const i=first+j;
    if(i*step>data.to)break;
    const px=x(i*step),label=formatTime(i*step),half=ctx.measureText(label).width/2;
    ctx.globalAlpha=.16;ctx.fillRect(px,23,1,h);
    ctx.globalAlpha=1;
    const obscured=marks.some(v=>v>=data.from && v<=data.to && Math.abs(x(v)-px)<half+17);
    if(!obscured && px-half>=left-5 && px+half<=right+5)ctx.fillText(label,px,16);
  }
  ctx.textAlign="left";ctx.fillText(t("执行时间","Run time"),4,16);
  const tracks=new Map();
  lanes.forEach((l,j)=>{
    const y=topY+j*rowH;
    const c=l.kind==="isr"?color("orange","#f28a53"):l.kind==="idle"?color("foreground","#999"):palette[l.colorIdx%4];
    tracks.set(l.id,{y,c,idle:l.kind==="idle"});
    ctx.fillStyle=fg;ctx.globalAlpha=.11;ctx.fillRect(0,y+rowH-1,w,1);
    ctx.globalAlpha=1;ctx.fillText(l.name,4,y+12,left-10);
    ctx.globalAlpha=.72;ctx.fillText(formatTime(l.us),4,y+26,left-10);ctx.globalAlpha=1;
  });
  // Integrate time, not event counts. Narrow runs share a pixel instead
  // of painting an opaque, full-height bar for each occurrence.
  const plot=Math.max(1,Math.ceil(right-left));
  for(const s of data.segments){
    const track=tracks.get(s.laneId);
    if(!track)continue;
    const a=x(s.startUs),b=x(s.endUs),length=s.endUs-s.startUs;
    if(length<=0)continue;
    if(s.us!=null || b-a<1){
      const bins=track.bins??=new Float64Array(plot);
      const fraction=(s.us??length)/length;
      for(let i=Math.max(0,Math.floor(a-left));i<plot && i+left<b;i++)
        bins[i]+=fraction*(Math.min(b,i+left+1)-Math.max(a,i+left));
      continue;
    }
    ctx.fillStyle=track.c;ctx.globalAlpha=track.idle ? .3 : .9;
    ctx.fillRect(a,track.y+6,b-a,18);ctx.globalAlpha=1;
    const label=formatTime(length);
    if(!track.idle && b-a>ctx.measureText(label).width+10){
      ctx.fillStyle=theme.backgroundColor;ctx.fillText(label,a+5,track.y+19);
    }
  }
  for(const track of tracks.values()){
    if(!track.bins)continue;
    ctx.fillStyle=track.c;
    for(let i=0;i<plot;i++){
      const load=Math.min(1,track.bins[i]);
      if(!load)continue;
      ctx.globalAlpha=track.idle ? .3 : .9;
      ctx.fillRect(left+i,track.y+24,1,-Math.max(1,18*load));
    }
    ctx.globalAlpha=1;
  }
  occupancy=tracks;
  if(data.page==null)for(const e of rows){
    const track=tracks.get(e.laneId);
    if(!clear.disabled && track){
      ctx.fillStyle=track.c;ctx.fillRect(x(e.timestampUs)-1,track.y+24,2,5);
    }
    if(e.apiName==="Overflow"){
      ctx.fillStyle=color("red","#ee5656");ctx.fillRect(x(e.timestampUs),20,2,h);
    }else if(track && (e.type==="TASK_READY" || e.apiName==="Task wait")){
      ctx.fillStyle=e.type==="TASK_READY"?color("green","#40bfa2"):color("yellow","#e6b85e");
      ctx.fillRect(x(e.timestampUs)-2,track.y,4,4);
    }
  }
  if(drag){
    ctx.fillStyle=color("blue","#56a8ed");ctx.globalAlpha=.28;
    ctx.fillRect(drag.start,20,drag.end-drag.start,h);ctx.globalAlpha=1;
  }
  if(cursor>=data.from && cursor<=data.to){ctx.fillStyle=fg;ctx.fillRect(x(cursor),21,1,h)}
  drawMarks(h,theme.backgroundColor);
}
function detail(e){
  return e.readyUs==null?e.detail:t("就绪至运行 ","Ready to run ")+us(e.readyUs)+"  "+e.detail;
}
function table(){
  const start=Math.max(0,Math.floor(events.scrollTop/24)-1);
  list.replaceChildren();
  for(let j=start;j<Math.min(rows.length,start+Math.ceil(events.clientHeight/24)+3);j++){
    const e=rows[j],line=document.createElement("div");
    line.className="row"+(selected===e.id?" active":"");line.style.top=j*24+"px";
    for(const text of [us(e.timestampUs),e.contextName,e.apiName,detail(e)]){
      const cell=document.createElement("span");cell.textContent=text;cell.title=text;line.append(cell);
    }
    line.onclick=()=>armed?place(e.timestampUs):select(e);list.append(line);
  }
}
function select(e){
  if(!e)return;
  selected=e.id;cursor=e.timestampUs;
  if(data.follow)request(data.from,width());
  $("footer").textContent=[us(cursor),e.contextName,e.apiName,detail(e)].join(" · ");
  draw();table();
}
let drag;
canvas.onpointerdown=e=>{
  if(!data?.duration || !width() || e.button!==0 || e.offsetX<left)return;
  canvas.setPointerCapture(e.pointerId);
  const hit=marks.findIndex(v=>Math.abs(x(v)-e.offsetX)<=5);
  if(hit>=0 && !armed)editing={hit,original:marks[hit]};
  else drag={start:e.offsetX,end:e.offsetX};
  if(data.follow)request(data.from,width());
};
canvas.onpointermove=e=>{
  if(editing){
    marks[editing.hit]=at(clamp(e.offsetX,left,right));
    if(marks.length===2)readout.lastChild.textContent="Δ "+formatTime(delta());
    readout.children[editing.hit].textContent="AB"[editing.hit]+" "+formatTime(marks[editing.hit]);
    draw();return;
  }
  if(!drag)return;
  drag.end=clamp(e.offsetX,left,right);
  draw();
};
canvas.onpointercancel=()=>{if(editing)marks[editing.hit]=editing.original;editing=drag=undefined;controls();draw()};
canvas.ondblclick=e=>{if(data && e.offsetX>=left)request(0,0)};
canvas.onpointerup=e=>{
  if(e.button!==0)return;
  if(editing){marks[editing.hit]=at(clamp(e.offsetX,left,right));editing=undefined;updateMeasurement();return}
  if(drag){
    const {start}=drag,end=clamp(e.offsetX,left,right);
    drag=undefined;
    draw();
    if(Math.abs(end-start)>4){
      request(at(Math.min(start,end)),Math.max(.001,Math.abs(at(end)-at(start))));
      return;
    }
  }
  if(!data || !width())return;
  const lane=lanes[Math.floor((e.offsetY-topY)/rowH)];
  if(e.offsetX<left && lane){laneFilter.value=laneFilter.value===String(lane.id)?"":String(lane.id);filterChanged();return}
  if(armed && e.offsetX>=left){place(at(clamp(e.offsetX,left,right)));return}
  const time=at(e.offsetX);
  if(data.page!=null){request(time-width()/16,width()/8);return}
  const segment=data.segments.find(s=>s.laneId===lane?.id && s.startUs<=time && s.endUs>time);
  const nearest=items=>items.reduce((a,b)=>!a || Math.abs(b.timestampUs-time)<Math.abs(a.timestampUs-time)?b:a,null);
  const event=rows.find(r=>r.id===segment?.id)??nearest(rows.filter(r=>r.laneId===lane?.id))??nearest(rows);
  select(event);
  if(event)events.scrollTop=rows.indexOf(event)*24-events.clientHeight/2;
};
canvas.onmousemove=e=>{
  if(!data || drag)return;
  const lane=lanes[Math.floor((e.offsetY-topY)/rowH)],time=at(e.offsetX);

  if(data.page!=null){
    const load=occupancy?.get(lane?.id)?.bins?.[Math.floor(e.offsetX-left)]??0;
    canvas.title=[lane?.name,formatTime(time),(Math.min(1,load)*100).toFixed(3)+"%",t("点击放大查看明细","Click for detail")].filter(Boolean).join(" · ");
    return;
  }
  const s=data.segments.find(s=>s.laneId===lane?.id && s.startUs<=time && s.endUs>time);
  const summary=lane?.maxReadyUs==null?"":t(" · 最长就绪等待 "," · Max ready delay ")+us(lane.maxReadyUs);
  canvas.title=(s?[lane.name,us(s.startUs)+" – "+us(s.endUs),us(s.endUs-s.startUs)].join(" · "):lane?.name??"")+summary;
};
canvas.onwheel=e=>{if(data && (e.ctrlKey || e.metaKey)){e.preventDefault();zoom(e.deltaY>0?1.6:.625,at(e.offsetX))}};
events.onscroll=table;

window.onmessage=({data:m})=>{
  if(m.type==="start"){
    const start=document.createElement("main");
    const heading=document.createElement("h2");
    start.append(heading);
    const startLive=button("",()=>host.postMessage({type:"liveTimeline"}),start);
    const open=button("",()=>host.postMessage({type:"openTimeline"}),start);
    const record=button("",()=>host.postMessage({type:"recordTimeline"}),start);
    const localize=()=>{
      startLive.textContent=t("实时采集","Live capture")+" · SystemView RTT";
      heading.textContent=pxText("RTOS 时间线");
      open.textContent=pxText("打开 RTOS 时间线")+" (.svdat)";
      record.textContent=pxText("录制时间线")+" · SystemView RTT";
    };
    document.body.replaceChildren(start);
    probeXLocale.onChange(localize);localize();
    return;
  }
  if(m.type==="stats" && m.id===serial){result=m;if(showStats)renderStats();return}
  if((m.type==="progress" || m.type==="trace") && marks.some(v=>v<m.floor)){
    marks=[];armed=false;updateMeasurement();
  }
  if(m.type==="progress" && data){
    Object.assign(data,m);updateStatus();drawOverview();return;
  }
  if(m.type==="error")$("#status").textContent=m.message;
  if(m.type!=="trace")return;
  data=m;
  for(const e of m.events)if(e.apiName)names.add(e.apiName);
  if(data.page!=null && !data.follow)events.scrollTop=0;
  if(showStats && !data.recording)renderStats();
  if(!data.events.some(e=>e.id===selected)){selected=cursor=undefined;$("footer").textContent=""}
  render();
};
new ResizeObserver(()=>{if(data){draw();table()}}).observe($("#lanes"));
new MutationObserver(draw).observe(document.body,{attributes:true,attributeFilter:["class","style","data-probex-theme"]});
probeXLocale.onChange(labels);labels();
host.postMessage({type:"ready"});
