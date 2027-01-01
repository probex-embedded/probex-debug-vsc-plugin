"use strict";

// Session-scoped workspace. Recording and copying never contact a model.
(()=>{
  const host=acquireVsCodeApi();
  const post=(type,args={})=>host.postMessage({type,...args});
  const $=selector=>document.querySelector(selector);
  const esc=value=>String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const tool=(action,name,label)=>'<button class="tool" data-action="'+action+'" title="'+label+'" aria-label="'+label+'">'+icon(name,15)+'</button>';
  const automatic={id:"",get name(){return pxText("VS Code · 自动")}}, local={id:"local",get name(){return pxText("本地快照")}};
  const {model:saved,books={}}=host.getState()||{};
  let selected=saved?.id==="local"?local:saved?.id?saved:automatic, models=[], loading=false, modelError="",canQuery=false;
  let current,state,previous,pending,sequence=0,toastTimer,lastStep,book;
  const records=[], turns=[];
  const live=()=>current?.instruments||{};
  const stamp=()=>!current?pxText("未连接"):current.local?pxText("ELF 预览"):current.attached?pxText("仅附加"):current.running?pxText("运行中"):pxText("停机 #{0}",current.stop);
  const basename=s=>s?.split(/[\\/]/).at(-1);
  const position=()=>state?.browsing || (current?.pc && {...current.instruction,address:current.pc,file:current.file,line:current.line});
  const picked=()=>records.filter(r=>r.selected);
  // Webview state belongs to the workspace. Omit session generation from the
  // book key but never restore a live window handle, chat turn or selection.
  function displayStamp(value){
    const stop=/^(?:停机|Stop) #(\d+)$/.exec(value);
    if(stop)return pxText("停机 #{0}",stop[1]);
    const states={Running:"运行中","ELF Preview":"ELF 预览","Attach Only":"仅附加",Disconnected:"未连接"};
    return pxText(Object.hasOwn(states,value)?states[value]:value);
  }
  function persist(){
    if(book)books[book]=records.map(({text,kind,stamp,pos,frame,windowId,parts,interval})=>({text,kind,stamp,pos,frame,windowId,parts,interval}));
    host.setState({model:selected.id.startsWith("acp:")?undefined:selected,books});
  }
  function restore(){
    for(const entry of books[book]||[])record(entry.text,entry.windowId,false,entry);
    messages.scrollTop=0;
  }

  probeXLocale.mount($("#ai"),pxText=>'<header class="assistant-head"><div id="intro"></div><div class="record-actions">'+
    tool("history","History",pxText("调试操作历史"))+tool("snapshot","Braces",pxText("查看 JSON 快照"))+
    tool("copy","Copy",pxText("复制全部记录"))+tool("clear","Trash2",pxText("清空本次调试记录"))+'</div></header>'+
    '<div class="entry" hidden>'+
      `<textarea id="note" rows="1" placeholder="${pxText("写笔记…")}" aria-label="${pxText("写笔记")}"></textarea>`+
      tool("save","Check",pxText("保存笔记 (Enter)"))+'</div>'+
    '<main id="messages"><div id="empty"></div><section id="evidence"></section><section id="thread" role="log"></section></main>'+
    '<div id="plan"><div class="composer">'+
      `<textarea id="prompt" rows="2" maxlength="2000" aria-label="${pxText("提问")}" placeholder="${pxText("询问当前调试现场…")}"></textarea>`+
      '<div class="bar">'+tool("context","Plus",pxText("添加笔记或摘录调试数据"))+
      '<span id="context"></span><span id="selection"></span><span class="grow"></span><span id="controls"></span>'+
      '<button class="send" data-action="send"></button></div></div>'+
      `<div class="status"><button data-action="models" title="${pxText("选择模型")}" aria-haspopup="true" aria-expanded="false"><span id="modelName"></span>`+icon("ChevronDown",12)+'</button>'+
      '<span class="grow"></span>'+tool("analyze","FileSearch",pxText("用本地快照分析问题"))+'</div></div>'+
    '<div id="menu" hidden></div><dialog><header><strong id="title"></strong><span class="grow"></span>'+
      tool("save-snapshot","Download",pxText("保存调试快照…"))+tool("copy-detail","Copy",pxText("复制内容"))+tool("close","X",pxText("关闭"))+'</header>'+
      `<textarea readonly id="packet" aria-label="${pxText("快照或操作历史")}" spellcheck="false"></textarea></dialog>`+
    '<div role="status" id="notice" hidden></div>');

  const prompt=$("#prompt"),note=$("#note"),menu=$("#menu"),messages=$("#messages");
  const action=name=>$('[data-action="'+name+'"]');
  function notify(text){
    clearTimeout(toastTimer);
    $("#notice").textContent=text;
    $("#notice").hidden=false;
    toastTimer=setTimeout(()=>$("#notice").hidden=true,2200);
  }
  function copy(text){post("copy",{text});notify(pxText("已复制"))}
  function detail(title,text,canSave=false){
    action("save-snapshot").hidden=!canSave;
    $("#title").textContent=title;
    $("#packet").value=text;
    $("dialog").showModal();
    $("#packet").setSelectionRange(0,0);
    $("#packet").scrollTop=0;
  }
  function snapshot(){
    if(state?.snapshot)detail(pxText("调试快照 · {0}",stamp()),assistant.snapshotText(state),current?.hardware);
    else notify(pxText("当前没有调试快照"));
  }

  function jump(pos){
    if(!current)return "";
    const {file,line,address}=pos||{};
    const label=file&&line?basename(file)+":"+Number(line):address;
    if(!label)return "";
    const target=address!=null?'data-action="go" data-address="'+Number(address)+'"':
      'data-action="open" data-file="'+esc(file)+'" data-line="'+Number(line)+'"';
    const link=file&&line?'<span>'+esc(basename(file))+'</span><small>:'+Number(line)+'</small>':'<span>'+esc(label)+'</span>';
    return '<button class="link" '+target+' title="'+esc([file&&line?file+":"+line:file,address].filter(Boolean).join(" · "))+'">'+link+icon("ArrowUpRight",12)+'</button>';
  }
  function reference(record){
    if(!current)return "";
    if(record.pos)return jump(record.pos);
    if(record.archived)return "";
    const tab={波形:"scope",内存:"memory",寄存器:"registers",RTT:"rtt",实时变量:"watch",变量:"variables",任务:"rtos",线程:"rtos",同步对象:"rtos",定时器:"rtos",外设:"peripherals"}[record.kind];
    if(!tab)return "";
    if(record.peripheral){
      const {id,version,time}=record.peripheral;
      return `<button class="link" data-tab="peripherals" data-reg-id="${Number(id)}" data-version="${Number(version)}" data-time="${Number(time)}" title="${pxText("在外设中定位")}">${esc(pxText("外设"))}${icon("ArrowUpRight",12)}</button>`;
    }
    if(record.rtos){
      const {page,address,time}=record.rtos;
      return `<button class="link" data-tab="rtos" data-page="${esc(page)}" data-address="${esc(address)}" data-time="${esc(time)}" title="${pxText("在 RTOS 面板定位")}">${esc(pxText(record.kind))}${icon("ArrowUpRight",12)}</button>`;
    }
    const wave=record.windowId!=null;
    const label=wave?pxText("窗口 #{0}",record.windowId):pxText(record.kind);
    const attrs=wave?` data-window-id="${Number(record.windowId)}" title="${pxText("回看此窗口")}"`:` title="${pxText("打开对应仪表")}"`;
    return '<button class="link" data-tab="'+tab+'"'+attrs+'>'+esc(label)+icon("ArrowUpRight",12)+'</button>';
  }
  function intro(){
    const pos=position();
    const pc=pos?.address!=null&&Number(pos.address)===Number(current?.pc)&&!current.running&&!current.local;
    const where=pc?"PC":pos?pxText("浏览"):pxText("程序");
    const insn=pos?.mnemonic?[pos.mnemonic,pos.operands].filter(Boolean).join(" "):"";
    $("#intro").innerHTML=!current?`<strong>${pxText("调试记录")}</strong>`:'<div class="at"><small>'+where+'</small>'+
      (jump(pos)||'<span class="cut">'+esc(current.image.name)+'</span>')+'<span class="grow"></span>'+
      (insn?tool("quote-position","Pin",pxText("记录此处指令")):"")+'</div>'+
      (insn?'<div class="op"><code>'+esc(pos.address)+'</code><code class="cut" title="'+esc(insn)+'">'+esc(insn)+'</code></div>':"");
  }
  function status(){
    const hasRecords=records.length||turns.length;
    $("#context").textContent=stamp();
    $("#selection").textContent=picked().length?pxText("已选 {0} 条",picked().length):"";
    $("#empty").hidden=!!hasRecords||!!current;
    $("#empty").textContent=pxText("未连接调试会话");
    $("#modelName").textContent=selected.provider?selected.name+" · "+selected.provider:selected.name;
    action("models").title=selected.id?$("#modelName").textContent:pxText("优先使用支持工具调用的 VS Code 模型，不自动切换到 ACP");
    action("history").disabled=!current;
    action("snapshot").disabled=!state?.snapshot;
    action("clear").disabled=action("copy").disabled=!hasRecords;
    note.disabled=prompt.disabled=action("context").disabled=action("send").disabled=!current;
    action("save").disabled=!current||!note.value.trim();
    action("analyze").disabled=!current||!!pending;
    action("send").title=pending?pxText("停止回答"):pxText("发送问题 (Enter)");
    action("send").setAttribute("aria-label",action("send").title);
    action("send").innerHTML=icon(pending?"Square":"ArrowUp",15);
    const paused=state?.scene.phase==="paused"&&!current.local&&state.identity&&lastStep!==state.identity;
    $("#controls").innerHTML=paused?`<button class="tool" data-action="aiStep" data-id="${esc(state.identity)}" title="${pxText("单步执行一条指令")}" aria-label="${pxText("单步执行一条指令")}">${icon("Into",15)}</button>`:"";
  }

  // Keep a compact immutable summary with each saved trace. A later capture
  // or signal selection can replace the adapter's single live citation.
  function archive(record){
    if(record.archived||record.windowId==null||record.frame)return;
    const frame=[live().cited,live().capture].find(f=>f?.id===record.windowId);
    if(!frame)return;
    const {id,time,hz,count,channels,late,stats}=frame;
    record.frame={id,time,hz,count,channels,late,stats};
  }
  function summary(record){
    if(record.interval)return record.text+"\n"+assistant.intervalSummary(record.interval);
    if(!record.frame){
      if(record.parts)return record.parts.map(pxText.render).join(" · ");
      if(record.peripheral)return pxText("外设")+record.text.slice(record.text.indexOf(" · "));
      if(record.rtos?.summary)return TaskView.note(record.rtos.summary);
      return record.text;
    }
    const {channels,stats}=record.frame;
    return record.text+"\n"+channels.map(name=>name+" "+stats[name].min+"–"+stats[name].max+
      pxText(" · 峰峰值 ")+stats[name].peak_to_peak).join("\n");
  }
  function renderBody(item){
    const body=item.row.querySelector(".body");
    const link=reference(item);
    if(!item.frame){
      body.innerHTML=esc(summary(item))+(link?'<div class="links">'+link+'</div>':"");
      return;
    }
    const {id,hz,count,channels,stats}=item.frame;
    const rate=hz>=1000?hz/1000+" kHz":hz+" Hz";
    body.innerHTML=`<div class="wave-title">${link||pxText("窗口 #{0}",esc(id))}<span>${pxText("{0} · {1} 点",esc(rate),esc(count))}</span></div><table class="wave"><thead><tr><th scope="col">${pxText("采样范围")}</th><th scope="col">${pxText("峰峰值")}</th></tr></thead>${channels.map(name=>{
        const {min,max,peak_to_peak}=stats[name];
        return '<tbody><tr><th scope="rowgroup" colspan="2">'+esc(name)+'</th></tr>'+
          '<tr><td>'+esc(min)+' – '+esc(max)+'</td><td>'+esc(peak_to_peak)+'</td></tr></tbody>';
      }).join("")}</table><details><summary>${pxText("摘录原文")}</summary>${esc(item.text)}</details>`;
  }
  function select(record,value){
    if(value){
      if(record.windowId!=null)for(const other of records)if(other.windowId!=null)other.selected=false;
      const others=picked().filter(r=>r!==record);
      if(others.length>=6)others[0].selected=false;
    }
    record.selected=value;
    for(const r of records)r.row.querySelector("input").checked=r.selected;
    status();
  }
  function record(text,windowId,manual=false,saved,rtos,peripheral,parts,interval){
    if((!current&&!saved)||!text)return;
    const item=saved?{...saved,archived:true}:{...assistant.evidence(text,current),windowId,stamp:stamp(),rtos,peripheral,parts,interval};
    // Older workspace records embedded the complete selection in the caption.
    if(saved && item.kind==="SystemView" && !item.interval){
      const [caption,json]=text.split(" · A–B (µs)\n");
      if(json)try{
        const old=JSON.parse(json);
        if(Array.isArray(old.tracks) && Number.isFinite(old.rate)){item.interval=old;item.text=caption}
      }catch{}
    }
    if(!saved&&manual){
      item.kind="笔记";
      item.pos=position();
    }else if(!saved&&(item.kind==="指令"||item.kind==="源码")){
      const parts=text.split(" · "), ins=item.kind==="指令";
      const match=parts[ins?2:0]?.match(/^(.+):(\d+)$/);
      item.pos={file:match?.[1],line:match?.[2],address:ins?parts[0]:undefined};
    }
    archive(item);
    const row=item.row=document.createElement("article");
    renderRecord(item);
    records.push(item);
    $("#evidence").append(row);
    if(saved)return;
    select(item,true);
    persist();
    row.scrollIntoView({block:"nearest"});
  }
  function renderRecord(item){
    const {row,text}=item;
    row.innerHTML=`<div class="head"><input type="checkbox" aria-label="${pxText("提问时包含这条记录")}" title="${pxText("提问时包含这条记录")}"><strong>${esc(pxText(item.kind))}</strong><span class="muted">${item.archived?pxText("历史 · "):""}${esc(displayStamp(item.stamp))}</span><span class="grow"></span>${tool("copy-one","Copy",pxText("复制这条记录"))}<button class="tool" data-action="remove" data-remove title="${pxText("移除记录")}">${icon("X",14)}<span class="sr">${pxText("移除记录 {0}",esc(summary(item).split(" · ")[0].slice(0,32)))}</span></button></div><div class="body"></div>`;
    renderBody(item);
    item.row.querySelector(".body").classList.toggle("note",item.kind==="笔记");
    row.querySelector("input").disabled=!current;
    row.querySelector("input").checked=!!item.selected;
    row.querySelector("input").addEventListener("change",e=>select(item,e.target.checked));
  }
  function unpin(release="all"){
    post("citeWindow",{id:null,release,generation:state.scene.generation});
  }
  function save(){
    if(!current||!note.value.trim())return;
    record(note.value.trim(),undefined,true);
    note.value="";
    action("save").disabled=true;
    $(".entry").hidden=true;
    prompt.focus();
  }
  function quote(){
    const w=live().capture;
    if(!w)return;
    post("citeWindow",{generation:state.scene.generation,id:w.id});
    record(pxText("窗口 #{0} · {1} Hz · {2} 点",w.id,w.hz,w.count),w.id);
  }
  function closeMenu(){
    menu.hidden=true;
    action("models").setAttribute("aria-expanded","false");
  }
  function modelMenu(){
    const native=models.filter(m=>m.id.startsWith("vscode:"));
    const agents=models.filter(m=>m.id.startsWith("acp:"));
    const title=m=>m===automatic?pxText("优先使用支持工具调用的 VS Code 模型，不自动切换到 ACP"):
      m===local?m.name:m.name+" · "+m.id.replace(/^acp:[^:]+:\d+:(pick:)?/,"");
    const detail=m=>m===automatic?native[0]?.name:m.tools==null?m.provider:
      m.provider+" · "+(m.tools?pxText("支持工具"):pxText("仅文本"));
    const row=m=>'<button data-model="'+esc(m.id)+'" title="'+esc(title(m))+'">'+
      (m.id===selected.id?icon("Check",14):'<span class="spacer"></span>')+
      '<span class="cut">'+esc(m.name)+'</span><small>'+esc(detail(m))+'</small></button>';
    menu.innerHTML=row(automatic)+native.map(row).join("")+
      (!loading&&!native.length?`<button data-action="open-chat">${pxText("{0}在 VS Code Chat 配置模型",icon("Settings",14))}</button>`:"")+
      (current?.hardware&&state?.chatAvailable?'<button data-action="open-chat">'+icon("ArrowUpRight",14)+esc(pxText("在 VS Code Chat 使用 #probeXLive"))+'</button>':"")+
      (agents.length||canQuery?'<div class="rule"></div>':"")+
      (canQuery?'<button data-action="query-stdio" '+(loading?'disabled':'')+' title="'+esc(pxText("启动已配置的代理查询模型，不发送调试快照"))+'">'+icon("RefreshCw",14)+esc(pxText("查询 ACP 模型"))+'</button>':"")+
      agents.map(row).join("")+
      '<div id="modelStatus">'+esc(loading?pxText("正在查找模型…"):modelError||(!models.length?pxText("暂无可用模型"):""))+'</div>'+
      '<div class="rule"></div>'+row(local);
  }
  function contextMenu(){
    const {capture,rtt,memory}=live();
    menu.innerHTML=`<button data-action="write">${pxText("{0}新建笔记",icon("Plus",14))}</button>${position()?.mnemonic?`<button data-action="quote-position">${pxText("{0}指令 {1}",icon("Code",14),esc(position().address))}</button>`:""}${capture?`<button data-action="quote-wave">${pxText("{0}波形 #{1}",icon("Activity",14),capture.id)}</button>`:""}${rtt?.entries?.length?`<button data-action="quote-rtt">${pxText("{0}最近的 RTT 消息",icon("Terminal",14))}</button>`:""}${memory?`<button data-action="quote-memory">${pxText("{0}内存 {1}",icon("MemoryStick",14),esc(assistant.address(memory.address)))}</button>`:""}${state.canPropose&&state.identity?`<div class="rule"></div><button data-action="approve" data-id="${esc(state.identity)}">${pxText("{0}运行到临时断点",icon("Resume",14))}</button>`:""}`;
  }


  function appendMeasurement(turn,{operation,ok,args,result}){
    const block=document.createElement("div");
    block.className="measurement"+(ok?"":" failed");
    const details=document.createElement("details"),summary=document.createElement("summary");
    const names={probex_search:pxText("查找变量"),probex_read:pxText("读取变量"),probex_capture:pxText("采集波形"),
      probex_ram:pxText("读取内存"),probex_rtt:pxText("预览 RTT"),probex_rows:pxText("原始采样值")};
    const value=result.hz?result.count+" @ "+(result.adjustment?result.adjustment.requestedHz+" → ":"")+result.hz+" Hz":result.total??result.rows?.length??result.bytes?.length??"";
    summary.textContent=(ok?"✓ ":"✗ ")+(names[operation]??operation)+"  "+value;
    const body=document.createElement("pre");
    body.textContent=pxText("调用参数")+"\n"+args+"\n"+pxText("返回结果")+"\n"+JSON.stringify(result,null,2);
    details.append(summary,body);
    block.append(details);
    if(ok && Number.isInteger(result.id) && ["probex_capture","probex_rows"].includes(operation)){
      block.insertAdjacentHTML("beforeend",reference({kind:"波形",windowId:result.id}));
    }
    turn.row.querySelector(".measurements").append(block);
  }

  // Model markup is escaped before formatting. Only session references can navigate.
  function renderTurn(turn){
    const pinned=messages.scrollTop+messages.clientHeight>=messages.scrollHeight-60;
    if(!turn.row){
      const row=turn.row=document.createElement("article");
      row.className="turn";
      row.innerHTML='<div class="head"><span class="muted">'+esc(displayStamp(turn.stamp))+'</span><span class="grow"></span>'+
        tool("copy-one","Copy",pxText("复制问答"))+tool("remove","X",pxText("移除问答"))+'</div>'+
        '<div class="question">'+esc(turn.question)+'</div><div class="links">'+
          [...new Set(turn.items.map(reference))].join("")+'</div><div class="model"></div>'+
        '<div class="measurements"></div><div class="answer"></div><div class="result"></div>';
      $("#thread").append(row);
    }
    const row=turn.row;
    const label=row.querySelector(".model");
    label.textContent=turn.modelId==="local"?local.name:turn.model;
    label.title=turn.resolvedId||label.textContent;
    row.querySelector(".answer").innerHTML=esc(turn.reply)
      .replace(/^\s*#{1,4}\s+(.+)$/gm,"<b>$1</b>")
      .replace(/\*\*([^*\n]+)\*\*/g,"<strong>$1</strong>")
      .replace(/\x60{3}(?:[a-z]+\n)?([\s\S]*?)\x60{3}|\x60([^\x60\n]+)\x60/gi,
        (_,block,inline)=>block!=null?"<pre>"+block+"</pre>":"<code>"+inline+"</code>");
    const result=row.querySelector(".result");
    result.textContent=turn.cancelled?pxText("已停止"):pending===turn&&turn.capturing?turn.capturing+"…":pending===turn&&!turn.reply?pxText("等待回复…"):"";
    if(turn.error)result.innerHTML=`<div class="error">${esc(turn.error)}</div><button class="link" data-action="retry-local">${pxText("用本地快照重试")}</button>`;
    if(pinned)messages.scrollTop=messages.scrollHeight;
  }
  function stop(){
    if(!pending)return;
    const turn=pending;
    pending=null;
    post("cancelModel",{id:turn.id});
    turn.cancelled=true;
    renderTurn(turn);
    status();
  }
  function ask(question,model=selected,items=picked()){
    if(!current||pending)return;
    question=question.trim();
    if(!question){prompt.focus();return}
    const id="turn-"+(++sequence);
    const turn={id,question,items,stamp:stamp(),model:model.name,modelId:model.id,reply:""};
    const history=turns.filter(t=>t.reply&&t.modelId===model.id&&!t.cancelled&&!t.error).slice(-3)
      .map(({question,reply,resolvedId})=>({question,reply,resolvedId}));
    const refs=items.map(item=>({kind:item.kind,interval:item.interval,text:summary(item)+(item.archived?`
${pxText("历史记录 · {0}",item.stamp)}`:""),
      stop:item.archived?null:item.stop,windowId:item.archived&&item.windowId!=null?"archived-"+item.windowId:item.windowId}));
    turns.push(turn);
    if(model.id==="local"){
      const pinned=items.findIndex(item=>item.frame);
      const frame=items[pinned]?.frame;
      if(frame)refs[pinned].windowId=frame.id;
      const context=frame?{...current,instruments:{...live(),cited:frame}}:current;
      turn.reply=assistant.answer(question,refs,context,previous);
    }else {
      pending=turn;
      post("askModel",{id,question,items:refs,history,model:model.id});
    }
    prompt.value="";
    status();
    renderTurn(turn);
    messages.scrollTop=messages.scrollHeight;
    prompt.focus();
  }
  function reset(){
    stop();
    lastStep=previous=undefined;
    records.length=turns.length=0;
    note.value=prompt.value=$("#packet").value="";
    $(".entry").hidden=true;
    $("#evidence").replaceChildren();
    $("#thread").replaceChildren();
    closeMenu();
    $("dialog").close();
  }
  const printable=item=>[displayStamp(item.stamp),item.kind?pxText(item.kind):item.model].join(" · ")+"\n"+
    (item.kind?summary(item):item.question+"\n"+(item.reply||item.error||""));
  document.addEventListener("click",e=>{
    const b=e.target.closest("button");
    const old=menu.hidden?null:menu.dataset.mode;
    closeMenu();
    if(!b)return;
    const {action:op,tab,model,id}=b.dataset;
    if(tab==="peripherals" && b.dataset.regId!=null){
      const {regId,version,time}=b.dataset;
      const bank=live().peripherals;
      if(current?.hardware && (bank?.version!==Number(version) || !bank.rows.some(item=>item.id===Number(regId) && item.time===Number(time))))
        return notify(pxText("外设读数已更新，摘录保留的是当时的读数"));
      return post("showTab",{tab,generation:state.scene.generation,peripheral:{id:Number(regId),version:Number(version),time:Number(time)}});
    }
    if(tab==="rtos" && b.dataset.page){
      const {page,address,time}=b.dataset;
      if(live().rtos?.time!==Number(time))return notify(pxText("RTOS 已刷新，摘录保留的是当时的读数"));
      return post("showTab",{tab,generation:state.scene.generation,rtos:{page,address:Number(address),time:Number(time)}});
    }
    if(tab)return post("showTab",b.dataset.windowId==null?{tab}:{tab,windowId:Number(b.dataset.windowId),generation:state.scene.generation});
    if(model!=null){
      selected=[automatic,local,...models].find(m=>m.id===model);
      persist();
      status();
      return prompt.focus();
    }
    const row=b.closest("article");
    const list=row?.parentNode===$("#evidence")?records:turns;
    const item=row&&list.find(r=>r.row===row);
    switch(op){
      case "query-stdio":
        menu.hidden=false;
        action("models").setAttribute("aria-expanded","true");
        loading=true;
        modelMenu();
        return post("models",{queryStdio:true});
      case "models":case "context":
        if(old===op)return;
        menu.hidden=false;
        menu.dataset.mode=op;
        if(op==="context")return contextMenu();
        b.setAttribute("aria-expanded","true");
        loading=true;
        modelMenu();
        return post("models");
      case "snapshot":return snapshot();
      case "write":$(".entry").hidden=false;return note.focus();
      case "save":return save();
      case "copy":return copy([...records,...turns].map(printable).join("\n\n"));
      case "copy-one":return copy(printable(item));
      case "clear":
        if(records.some(r=>!r.archived&&r.windowId!=null))unpin();
        reset();
        persist();
        return status();
      case "remove":
        if(item===pending)stop();
        list.splice(list.indexOf(item),1);
        row.remove();
        if(!item.archived && item.windowId!=null && !records.some(r=>!r.archived && r.windowId===item.windowId))unpin(item.windowId);
        persist();
        return status();
      case "history":return detail(pxText("调试操作历史"),(state?.log||[]).map(e=>[e.stop!=null?"#"+e.stop:"",e.who,e.action].filter(Boolean).join(" · ")).join("\n")||pxText("暂无调试操作"));
      case "save-snapshot":post("saveSnapshot",{text:$("#packet").value,generation:state.scene.generation});return $("dialog").close();
      case "copy-detail":copy($("#packet").value);return $("dialog").close();
      case "close":return $("dialog").close();
      case "quote-wave":return quote();
      case "quote-rtt":{
        const text=live().rtt?.entries?.at(-1)?.text;
        if(text)record("RTT · "+text.slice(-800));
        return;
      }
      case "quote-memory":{
        const m=live().memory;
        if(m)record(pxText("内存 · {0} · {1}",assistant.address(m.address),m.bytes.slice(0,16).map(x=>x.toString(16).padStart(2,"0")).join(" ")));
        return;
      }
      case "open-chat":return post("openChat");
      case "quote-position":{
        const at=position();
        if(at?.mnemonic)record([at.address,(at.mnemonic+" "+(at.operands||"")).trim(),
          at.file&&at.line?at.file+":"+at.line:current.image.name].join(" · "));
        return;
      }
      case "open":return post("open",{file:b.dataset.file,line:Number(b.dataset.line)});
      case "go":return post("go",{address:Number(b.dataset.address)});
      case "send":return pending?stop():ask(prompt.value);
      case "analyze":return ask(prompt.value,local);
      case "retry-local":return ask(item.question,local,item.items);
      case "aiStep":case "approve":
        if(state.scene.phase!=="paused"||!id||state.identity!==id||lastStep===id)return;
        lastStep=id;
        status();
        return post(op,{identity:id});
    }
  });
  note.addEventListener("input",()=>action("save").disabled=!note.value.trim());
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape"&&!menu.hidden){closeMenu();return}
    if(e.key==="Escape"&&e.target===note&&!e.isComposing){
      $(".entry").hidden=true;prompt.focus();return;
    }
    if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing&&(e.target===prompt||e.target===note)){
      e.preventDefault();
      if(e.target===note)save();
      else ask(prompt.value);
    }
  });
  window.addEventListener("message",({data})=>{
    switch(data.type){
      case "state":{
        const next=assistant.context(data);
        const changed=next.session!==current?.session;
        if(changed)reset();
        else if(!current.running&&current.stop!==next.stop)previous=current;
        current=next;
        previous=current.previous||previous;
        state=data;
        if(changed){
          const t=data.target;
          book=JSON.stringify([t.probe?.address,t.board,t.core,t.access,t.coreId,t.image.fingerprint??t.image.name]);
          restore();
        }
        intro();
        return status();
      }
      case "browsing":
        if(!state)return;
        state.browsing=data.position;
        return intro();
      case "watch":
        if(current && state.instruments && data.identity===state.identity && data.generation===state.scene.generation)
          Object.assign(state.instruments,{watch:data.watch,protocol:data.protocol});
        return;
      case "instruments":
        if(!current||data.identity!==state.identity||data.instruments.generation!==state.scene.generation)return;
        current.instruments=state.instruments=data.instruments;
        state.snapshot=data.snapshot;
        for(const item of records){
          if(!item.archived&&item.windowId!=null&&!item.frame&&item.windowId===live().cited?.id){
            archive(item);
            renderBody(item);
            persist();
          }
        }
        return;
      case "end":reset();state=current=null;restore();intro();return status();
      case "evidence":return record(data.text,data.windowId,false,null,data.rtos,data.peripheral,data.parts,data.interval);
      case "showSnapshot":return snapshot();
      case "providerRemoved":
        if(data.prefix.startsWith("acp:stdio:"))canQuery=false;
        models=models.filter(m=>!m.id.startsWith(data.prefix));
        if(selected.id.startsWith(data.prefix)){
          selected=local;
          persist();
          status();
        }
        if(!menu.hidden&&menu.dataset.mode==="models")modelMenu();
        return;
      case "models":
        models=data.models||[];
        canQuery=!!data.canQuery;
        modelError=data.error||"";
        loading=false;
        if(!menu.hidden&&menu.dataset.mode==="models")modelMenu();
        return;
      case "modelCapture":
        if(!pending||pending.id!==data.id)return;
        pending.capturing=data.done?null:data.operation;
        if(data.done)appendMeasurement(pending,data);
        return renderTurn(pending);
      case "modelDelta":
        if(!pending||pending.id!==data.id)return;
        pending.reply+=data.text;
        return renderTurn(pending);
      case "modelEnd":{
        if(!pending||pending.id!==data.id)return;
        const turn=pending;
        pending=null;
        turn.error=data.error;
        turn.cancelled=data.cancelled;
        turn.resolvedId=data.resolvedId;
        if(data.model)turn.model=[data.provider,data.model,data.unreported?pxText("未报告模型 ID"):""].filter(Boolean).join(" · ");
        renderTurn(turn);
        status();
        return;
      }
    }
  });
  probeXLocale.onChange(()=>{
    const top=messages.scrollTop;
    intro();
    status();
    for(const item of records)renderRecord(item);
    for(const turn of turns){
      turn.row?.remove();
      turn.row=null;
      renderTurn(turn);
    }
    if(!menu.hidden)(menu.dataset.mode==="models"?modelMenu:contextMenu)();
    if($("dialog").open)$("#title").textContent=action("save-snapshot").hidden?
      pxText("调试操作历史"):pxText("调试快照 · {0}",stamp());
    messages.scrollTop=top;
  });
  status();
  post("ready");
})();
