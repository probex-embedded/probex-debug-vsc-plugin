"use strict";

// Views over the adapter's instrument snapshot. Keep form elements
// in place while the adapter pushes new readings, including while the CPU runs.
window.liveTools = (() => {
  const addr = n => assistant.address(n);
  const hexDigits = (n,width) => n.toString(16).toUpperCase().padStart(width,"0");
  const stamp = ms => new Date(ms).toTimeString().slice(0,8)+"."+String(ms%1000).padStart(3,"0");
  const symbols = new Map();
  let addressEntries=[];
  let width,selection,origin,priorRam,ram,fixedRam,changes,pendingPage,littleEndian,float32;
  let follow,filter,tx,errorsOnly,position;
  function saveRtt(){
    const log=$("#rttLog");
    const top=log?.getBoundingClientRect().top;
    const anchor=log && !follow && [...log.children].find(row=>row.getBoundingClientRect().bottom>top);
    return {follow,filter,tx,errorsOnly,newline,pendingTx,txSeq,position:{
      selected:log?.querySelector(".selected")?.key,top:log?.scrollTop,
      key:anchor?.key,offset:anchor?anchor.getBoundingClientRect().top-top:0
    }};
  }
  function restoreRtt(saved){
    if(saved)({follow,filter,tx,errorsOnly,newline,pendingTx,txSeq,position}=saved);
  }
  let newline="lf",pendingTx,txSeq=0;
  const eol=()=>({none:"",lf:"\n",crlf:"\r\n",cr:"\r"})[newline];
  function reset(){
    pendingTx=null;
    window.registerTools.reset();
    symbols.clear();addressEntries=[];
    width=4;littleEndian=true;float32=false;selection=origin=priorRam=ram=fixedRam=pendingPage=null;changes=[];
    position=null;follow=true;errorsOnly=false;filter=tx="";
  }
  reset();
  const bookmarkKey=()=>JSON.stringify([activeTarget.board,activeTarget.coreId,activeTarget.image?.name]);
  const bookmarks=()=>host.getState()?.bookmarks?.[bookmarkKey()]??[];
  function symbolOptions(){
    const marked=bookmarks();
    const option=(n,label)=>`<option value="${esc(n)}">${esc(label)}</option>`;
    return option("",pxText("符号"))+marked.map(n=>option(n,"★ "+n)).join("")+
      [...symbols].filter(([name,a])=>a!=null && !marked.includes(name)).map(([n])=>option(n,n)).join("");
  }
  function memory(data){
    const m=data.memory;
    const lengths=[64,128,256,512,1024];
    if(m?.bytes.length && !lengths.includes(m.bytes.length))lengths.unshift(m.bytes.length);
    const options=(values,selected,label)=>values.map(value=>
      '<option value="'+esc(value)+'" '+(value===selected?"selected":"")+'>'+esc(label(value))+'</option>').join("");
    return `<div class="li-view"><form id="ramForm" class="li-bar">
      <input id="ramAddress" autocomplete="off" spellcheck="false" aria-label="${pxText("内存地址或符号")}" placeholder="${pxText("地址或符号")}" value="${addr(m?.address??data.ram)}">
      <select id="ramSymbol" aria-label="${pxText("按 ELF 符号定位")}">${symbolOptions()}</select>
      <button type="button" data-action="ram-bookmark" title="${pxText("添加或移除地址书签")}">☆</button>
      <button type="button" data-action="ram-map" title="${pxText("查看内存映射与 ELF 段")}">${pxText("{0} 映射",icon("ListTree",14))}</button>
      <button class="primary" type="submit">${pxText("读取")}</button>
      <select id="ramRate" title="${pxText("自动刷新")}" aria-label="${pxText("刷新间隔")}">${options([0,100,250,500,1000,2000],data.memoryInterval??0,n=>!n?pxText("手动刷新"):n>=1000?n/1000+" s":n+" ms")}</select>
      <select id="ramLength" aria-label="${pxText("读取字节数")}">${options(lengths,m?.bytes.length??128,n=>n+" B")}</select>
      <select id="ramWidth" aria-label="${pxText("显示格式")}">${options([1,2,4,"f32"],float32?"f32":width,n=>n==="f32"?"Float32":n*8+pxText(" 位"))}</select>
      <button type="button" id="ramEndian" data-action="ram-endian" title="${pxText("切换字节序 · LE 小端 / BE 大端")}" ${width===1?"disabled":""}>${littleEndian?"LE":"BE"}</button>
      <div id="ramControls" class="li-controls" hidden>
        ${tool("ram-prev","ArrowLeft",pxText("上一页"))}${tool("ram-next","ArrowRight",pxText("下一页"))}${tool("ram-refresh","RefreshCw",pxText("重新读取目标内存"))}
        <button type="button" data-action="ram-pin" id="ramPin">${icon("GitCompareArrows",14)}<span></span></button>
      </div>
      <span class="spacer"></span><small id="ramStamp"></small></form>
      <div id="ramGrid" tabindex="0" aria-label="${pxText("内存数据，F7 下一处变化，Shift+F7 上一处变化")}"></div>
      <div id="ramDetails" class="li-foot" hidden>
        <code></code><div class="li-actions">${tool("ram-watch","Radio",pxText("添加实时变量"),"",14)}${tool("ram-copy","Copy",pxText("复制选中值"),"",14)}${tool("ram-cite","Pin",pxText("将选中值加入调试记录"),"",14)}${tool("ram-export","Download",pxText("保存当前内存窗口"),"",14)}</div>
        <span class="spacer"></span><small id="ramDiff"></small>
        <button type="button" class="link" data-action="ram-return" title="${pxText("重新读取基准地址的内存")}" hidden>${pxText("返回基准地址")}</button>
        <div id="ramNavigate" class="li-controls" hidden>
          ${tool("ram-diff-prev","ArrowUp",pxText("上一处变化 (Shift+F7)"), "",14)}${tool("ram-diff-next","ArrowDown",pxText("下一处变化 (F7)"),"",14)}
        </div>
      </div></div>`;
  }
  function inputAddress(){
    return InsightMemory.parseMemoryAddressInput($("#ramAddress").value,
      Array.from(symbols,([name,value])=>({name,value})));
  }
  function wordType(){
    return (width===1?"":littleEndian?pxText("小端 · "):pxText("大端 · "))+(float32?"float32":"uint"+width*8);
  }
  function openAddress(location){
    const input=$("#ramAddress");
    input.value=addr(location.address)??location.name??"";
    if(location.address==null){input.select();return}
    readRam(0,location);
  }
  function readRam(delta=0,location){
    const address=location?.address??(delta && ram?ram.address:inputAddress());
    if(address==null){
      const expression=$("#ramAddress").value.trim();
      if(expression)return window.sendLive({type:"memoryExpression",expression});
      return toast(pxText("请输入有效的十六进制地址或当前 ELF 符号"));
    }
    const selector=$("#ramLength");
    let length=Number(selector.value);
    const region=SegmentView.locate(activeTarget.plan,address)?.region;
    if(region && !delta && length>region.end-region.start){
      length=region.end-region.start;
      if(![...selector.options].some(o=>Number(o.value)===length))selector.add(new Option(length+" B",length));
      selector.value=String(length);
    }
    const page=SegmentView.page(activeTarget.plan,address,length,delta);
    if(!page)return toast(delta?pxText("已到当前内存区域边界"):pxText("地址或读取长度超出目标内存映射"));
    pendingPage={...page,location,length};
    $("#ramAddress").value=addr(page.start);
    window.sendLive({type:"readRam",address:page.start,length,interval:Number($("#ramRate").value)});
  }
  function setFormat(format){
    float32=format==="f32";
    width=float32?4:Number(format);
    $("#ramWidth").value=String(format);
    $("#ramEndian").disabled=width===1;
  }

  // Compare by target address, not by column. A pinned window survives a
  // page/width change, but only fully covered cells participate in a diff.
  const compactMemory=window.matchMedia("(max-width: 575px)");
  compactMemory.onchange=()=>{
    if(ram && $("#ramGrid")){
      updateRam(ram,true);
      selectWord(selection,true);
    }
  };
  function updateRam(m,force=false) {
    const grid=$("#ramGrid");
    if(!m) {
      selection=ram=priorRam=fixedRam=null;
      changes=[];
      $("#ramControls").hidden=$("#ramDetails").hidden=true;
      $("#ramStamp").textContent="";
      $("#ramDetails code").textContent="";
      grid.innerHTML=`<div class="idle">${pxText("{0} 输入地址或选择 ELF 符号，读取内存。",icon("MemoryStick",16))}</div>`;
      return;
    }
    const same=ram && m.valid===ram.valid && m.time===ram.time && m.address===ram.address && m.bytes.length===ram.bytes.length &&
      m.bytes.every((v,i)=>v===ram.bytes[i]);
    const requested=pendingPage?.start===m.address && pendingPage.length===m.bytes.length && !force && !same;
    if(!force && !requested && same && grid.querySelector(".li-table"))return;
    $("#ramControls").hidden=$("#ramDetails").hidden=false;
    const moved=m.address!==ram?.address;
    if(moved && ram && $("#ramAddress").value===addr(ram.address))$("#ramAddress").value=addr(m.address);
    if(!same)priorRam=moved?null:ram;
    ram=m;
    if(moved || selection==null || selection<ram.address || selection>=ram.address+ram.bytes.length)selection=m.address;
    if(requested){
      selection=pendingPage.selection;
      origin=pendingPage.location;
      setFormat(SegmentView.cellFormat(pendingPage,m.bytes.length,origin,float32?"f32":width));
      pendingPage=null;
    }else if(moved)origin=null;
    selection-=(selection-m.address)%width;
    const pin=$("#ramPin");
    pin.setAttribute("aria-pressed",!!fixedRam);
    pin.querySelector("span").textContent=fixedRam?pxText("取消基准"):pxText("固定基准");
    pin.title=fixedRam?pxText("取消固定 · {0} · {1}",addr(fixedRam.address),stamp(fixedRam.time)):pxText("以当前内存窗口为基准，持续比较后续读数");
    const reference=fixedRam??priorRam;
    const before=reference && new DataView(Uint8Array.from(reference.bytes).buffer);
    const data=new DataView(Uint8Array.from(m.bytes).buffer);
    const rowBytes=compactMemory.matches?8:16;
    const getter="getUint"+(width*8), rows=[];
    let headings="",compared=0;
    for(let i=0;i<rowBytes;i+=width)headings+='<span>+'+hexDigits(i,2)+'</span>';
    rows.push(`<div class="li-row li-heading"><span>${pxText("地址")}</span>${headings}<span>ASCII</span></div>`);
    changes=[];
    for(let i=0;i<m.bytes.length;i+=rowBytes){
      let cells="";
      for(let j=i;j<i+rowBytes;j+=width){
        if(j+width>m.bytes.length){cells+='<span></span>';continue}
        const value=data[getter](j,littleEndian);
        const address=m.address+j;
        const index=reference?address-reference.address:-1;
        const old=index>=0 && index+width<=before.byteLength?before[getter](index,littleEndian):undefined;
        if(old!==undefined)compared++;
        const changed=old!==undefined && old!==value;
        if(changed)changes.push(address);
        const word=width===1?hexDigits(value,2):width===2?InsightMemory.formatU16(m.bytes[j],m.bytes[j+1],littleEndian).toUpperCase():
          InsightMemory.formatWord32(m.bytes.slice(j,j+4),float32?"f32":"u32",littleEndian);
        const delta=changed?"0x"+hexDigits(old,width*2)+" → ":"";
        const title=addr(address)+" · "+delta+"0x"+hexDigits(value,width*2)+" = "+(float32?data.getFloat32(j,littleEndian):value);
        cells+=`<button type="button" data-ram="${address}" class="${changed?"changed":""}" title="${title}">${float32?word:word.toUpperCase()}</button>`;
      }
      const ascii=m.bytes.slice(i,i+rowBytes).map(v=>v>=32&&v<=126?String.fromCharCode(v):"·").join("");
      rows.push('<div class="li-row"><span>'+addr(m.address+i)+'</span>'+cells+'<span>'+esc(ascii)+'</span></div>');
    }
    const y=grid.scrollTop,x=grid.scrollLeft;
    grid.style.setProperty("--ram-cols",rowBytes/width);
    grid.style.setProperty("--ram-word",(float32?12:2*width+1.6)+"ch");
    grid.innerHTML='<div class="li-table">'+rows.join("")+'</div>';
    grid.scrollTop=moved?0:y;grid.scrollLeft=x;
    const region=SegmentView.locate(activeTarget.plan,m.address)?.region;
    $("#ramStamp").textContent=(m.valid===false?pxText("上次有效值 · "):"")+(region?region.name.toUpperCase()+" · ":"")+(m.phase==="attached"?pxText("读取"):m.phase==="running"?pxText("运行中"):pxText("停机 #{0}",m.stop))+" · "+stamp(m.time)+(m.access==="bus"?pxText(" · 总线值"):m.access==="progbuf"?" · CPU":m.access==="mem-ap"?" · MEM-AP":" · SBA");
    $("#ramStamp").title=m.coherence==="unknown" || m.access==="bus"?pxText("此区域可能使用数据缓存。总线值可能与 CPU 当前看到的值不同。"):m.access==="progbuf"?pxText("暂停时由处理器读取"):m.access==="mem-ap"?"ProbeX MEM-AP":"ProbeX SBA";
    const overlap=compared*width!==m.bytes.length;
    $("#ramDiff").textContent=!reference?wordType():!compared?pxText("当前窗口未覆盖基准"):
      (fixedRam?pxText("基准 {0}",stamp(reference.time)):pxText("上次读取"))+" · "+(overlap?pxText("重叠 {0} B · ",compared*width):"")+changes.length+pxText(" 处变化");
    $("#ramDiff").title=reference?addr(reference.address)+" · "+reference.bytes.length+" B · "+stamp(reference.time):"";
    $("#ramNavigate").hidden=!changes.length;
    $('[data-action="ram-return"]').hidden=!(fixedRam && (fixedRam.address!==m.address || fixedRam.bytes.length!==m.bytes.length));
    selectWord(selection,requested && selection!==m.address);
  }
  function selectWord(address,reveal=false){
    const cell=$('#ramGrid [data-ram="'+address+'"]');
    if(!cell)return;
    selection=address;
    const watch=$('[data-action="ram-watch"]');
    const region=SegmentView.locate(activeTarget.plan,address)?.region;
    watch.disabled=region?.type!=="ram" || address+width>region.end || (!littleEndian && width>1);
    watch.title=watch.disabled?pxText("实时变量支持 RAM 中的小端数值"):pxText("添加实时变量");
    $('#ramGrid [aria-pressed="true"]')?.setAttribute("aria-pressed","false");
    cell.setAttribute("aria-pressed","true");
    const symbol=origin?.address===selection && origin.name || [...symbols.keys()].find(key=>symbols.get(key)===selection);
    const detail=$("#ramDetails code");
    detail.textContent=(symbol?symbol+" · ":"")+cell.title;
    detail.title=detail.textContent;
    if(reveal)cell.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  function nextChange(backward){
    if(!changes.length)return;
    const address=backward?changes.findLast(a=>a<selection)??changes.at(-1):changes.find(a=>a>selection)??changes[0];
    selectWord(address,true);
  }
  function terminal({rtt}){
    const attach=activeTarget.request==="attach";
    const previewOnly=activeTarget.plan.ramRanges.some(r=>r.bus!=null && r.bus!==r.start);
    return `<div class="li-view"><div class="li-bar" id="rttBar">
      <b class="cyan" id="rttChannel">RTT</b><select id="rttUp" title="${pxText("选择上行通道")}" aria-label="${pxText("上行通道")}" hidden></select><code title="${pxText("SEGGER RTT 控制块")}">${rtt.address==null?"":addr(rtt.address)}</code><small id="rttBytes"></small><small id="rttLimit" hidden></small>
      <span class="spacer"></span>
      <div id="rttFilters" class="li-controls" hidden>
        <input id="rttFilter" type="search" placeholder="${pxText("筛选日志")}" title="${pxText("筛选日志 (Ctrl+F)")}" aria-label="${pxText("筛选 RTT 日志")}" value="${esc(filter)}">
        <button type="button" id="rttErrors" title="${pxText("只显示错误和异常")}" aria-pressed="${errorsOnly}" hidden>${icon("TriangleAlert",14)}<span></span></button>
        <label title="${pxText("手动上滚会暂停跟随，勾选后回到末行")}"><input type="checkbox" id="rttFollow" ${follow?"checked":""}> ${pxText("跟随")}</label>
      </div>
      ${attach||previewOnly?`<button class="secondary" data-action="rtt-peek" title="${pxText("预览所选上行通道，不移动板端读指针")}">${pxText("只读预览")}</button>`:""}
      ${previewOnly?"":`<div class="li-controls" id="rttReceive">
        <button type="button" class="secondary" data-action="rtt-read" title="${pxText("接收一次并推进板端读指针")}">${pxText("{0} 接收一次",icon("ArrowDown",14))}</button>
        <button type="button" class="secondary" data-action="rtt-start" title="${pxText("连续接收并推进板端读指针")}">${pxText("{0} 连续接收",icon("Radio",14))}</button>
        <button type="button" class="secondary" data-action="rtt-stop" hidden>${pxText("{0} 停止接收",icon("CircleStop",14))}</button>
        ${attach?`<small>${pxText("接收会推进读指针")}</small>`:""}
      </div>`}
      <div class="li-controls" id="rttActions" hidden>${tool("rtt-copy","Copy",pxText("复制筛选后的日志"))}${tool("rtt-export","Download",pxText("保存当前显示的日志"))}${tool("rtt-clear","Trash2",pxText("清空本地日志"))}
        <button type="button" class="tool" data-action="rtt-cite" title="${pxText("将选中行加入调试记录")}" aria-label="${pxText("将选中行加入调试记录")}" hidden>${icon("Pin",14)}</button></div></div>
      <div id="rttLog" role="log" aria-label="${pxText("RTT 日志")}" tabindex="0"></div>
      <form id="rttSend" class="li-foot" hidden><code>TX</code><select id="rttDown" title="${pxText("选择下行通道")}" aria-label="${pxText("下行通道")}" hidden></select><input id="rttInput" placeholder="${pxText("输入消息，按 Enter 发送")}" value="${esc(tx)}" autocomplete="off" aria-label="${pxText("RTT 下行消息")}">
        <select aria-label="${pxText("发送换行符")}" id="rttEnding">${Object.entries({lf:"LF",crlf:"CRLF",cr:"CR",none:pxText("不换行")}).map(([key,value])=>`<option value="${key}" ${newline===key?"selected":""}>${value}</option>`).join("")}</select>
        <small id="rttHint"></small><button type="button" class="secondary" id="rttDiscard" hidden>${pxText("放弃余下数据")}</button><button type="submit" class="primary">${icon("SendHorizontal",13)} <span>${pxText("发送")}</span></button></form></div>`;
  }

  // RTT transport chunks need not align with text lines. Join continuations
  // only within the same channel and direction, never between RX and TX.
  function logLines(entries){
    const lines=[],open=new Map();
    for(const {time,dir,channel,text} of entries){
      const key=dir+":"+channel,parts=text.split("\n");
      for(const [i,part] of parts.entries()){
        const end=i<parts.length-1;
        if(!part&&!end)continue;
        let line=open.get(key);
        if(!line){
          line={time,dir,channel,text:""};
          lines.push(line);
          open.set(key,line);
        }
        line.text+=part;
        if(end){
          line.text=line.text.replace(/\r$/,"");
          open.delete(key);
        }
      }
      // A send without a newline is still a distinct terminal command.
      // Only receive chunks can span successive messages.
      if(dir==="tx")open.delete(key);
    }
    return lines;
  }
  const errorPattern=/\b(err(?:or)?|fatal|(?:hard|bus|usage|memmanage)?fault|panic|assert(?:ion)?|fail(?:ed|ure)?|exception|timeout)\b|错误|失败|异常|超时/i;
  function updateRtt(rtt) {
    const log=$("#rttLog"),query=filter.trim().toLowerCase();
    function channelPicker(id,dir,prefix,selected){
      const list=rtt.channels?.[dir]??[];
      const picker=$(id),key=JSON.stringify(list);
      picker.hidden=list.length<2;
      if(picker.key!==key){
        picker.key=key;
        picker.innerHTML=list.map(c=>`<option value="${c.index}">${prefix} ${c.index}${c.name?" · "+esc(c.name):""}</option>`).join("");
      }
      if(picker.value!==String(selected))picker.value=selected;
      return list.length>=2;
    }
    const up=channelPicker("#rttUp","up","RX",rtt.upChannel);
    const down=channelPicker("#rttDown","down","TX",rtt.downChannel);
    $("#rttChannel").textContent=(up?"":rtt.up?"RX "+rtt.upChannel:"RTT")+(rtt.peek?(up?pxText("只读"):pxText(" · 只读")):"");
    $("#rttChannel").title=(rtt.name??pxText.value(rtt,"status"))+(rtt.binary?pxText(" · 已排除 SysView 二进制通道"):"");
    $("#rttChannel").hidden=up && !rtt.peek;
    $("#rttSend").hidden=!rtt.down;
    $("#rttSend code").hidden=down;
    $("#rttSend code").textContent=rtt.down?"TX "+rtt.downChannel:"TX";
    if(pendingTx && rtt.ack?.id===pendingTx.id){
      const n=rtt.ack.accepted;
      if(n>0 && tx===pendingTx.input)tx=$("#rttInput").value="";
      pendingTx=null;
    }
    const tail=rtt.remaining;
    $("#rttInput").disabled=$("#rttEnding").disabled=!!pendingTx||!rtt.down||!!tail;
    $("#rttInput").placeholder=tail?pxText("剩余 {0} 字节，继续发送时保留原换行符",tail.length):pxText("输入消息，按 Enter 发送");
    $("#rttSend button[type=submit]").disabled=$("#rttDiscard").disabled=!!pendingTx||!rtt.down;
    $("#rttDown").disabled=$("#rttUp").disabled=!!pendingTx;
    $("#rttSend button[type=submit] span").textContent=tail?pxText("继续发送"):pxText("发送");
    $("#rttDiscard").hidden=!tail;
    const read=$('[data-action="rtt-read"]'),peek=$('[data-action="rtt-peek"]');
    if(read){
      const start=$('[data-action="rtt-start"]'),stop=$('[data-action="rtt-stop"]');
      $("#rttReceive").hidden=rtt.address==null;
      const active=rtt.streaming && current.running;
      read.hidden=start.hidden=!!active;
      start.disabled=!current.running || (rtt.ready && !rtt.up);
      stop.hidden=!active;
    }
    if(peek)peek.hidden=rtt.address==null || rtt.streaming;
    $("#rttBytes").textContent=!rtt.ready?"":rtt.peek?rtt.rx+" / "+rtt.available+" B":"↓ "+rtt.rx+" B  ·  ↑ "+rtt.tx+" B";
    $("#rttBytes").title=rtt.peek?pxText.value(rtt,"status")+" · Rd "+rtt.readOffset+" · Wr "+rtt.writeOffset:pxText("接收 {0} B · 发送 {1} B",rtt.rx,rtt.tx);
    if(rtt.down)$("#rttHint").textContent=tail?tail.length+" B":(current.running?"":pxText("运行后接收 · "))+new TextEncoder().encode(tx+eol()).length+"/"+rtt.maxWrite+" B";
    const revision=JSON.stringify([current.running,pxText.value(rtt,"status"),rtt.upChannel,rtt.downChannel,rtt.streaming,query,errorsOnly,rtt.entries]);
    if(log.revision===revision)return;
    log.revision=revision;
    // A transport chunk can contain thousands of lines. Search the full
    // buffer, but bound the number of rows and interactive controls in DOM.
    const limit=1000,matched=[];
    let errors=0,count=0;
    for(const e of logLines(rtt.entries)){
      const error=errorPattern.test(e.text);
      if(e.channel!==(e.dir==="rx"?rtt.upChannel:rtt.downChannel))continue;
      if(error)errors++;
      if((!errorsOnly||error)&&(!query||e.text.toLowerCase().includes(query)))matched[count++%limit]=e;
    }
    const start=count>limit?count%limit:0;
    const entries=start?matched.slice(start).concat(matched.slice(0,start)):matched;
    $("#rttLimit").hidden=count<=limit && !rtt.trimmed;
    $("#rttLimit").textContent=count>limit?pxText("最近 {0} 行",limit):pxText("已截断旧日志");
    $("#rttLimit").title=count+pxText(" 行匹配，可进一步筛选日志");
    $("#rttFilters").hidden=$("#rttActions").hidden=!rtt.entries.length;
    $("#rttErrors").hidden=!errors&&!errorsOnly;
    $("#rttErrors").setAttribute("aria-pressed",errorsOnly);
    $("#rttErrors span").textContent=pxText("错误 {0}",errors);
    $('[data-action="rtt-export"]').disabled=$('[data-action="rtt-copy"]').disabled=!entries.length;
    if(!entries.length) {
      $('[data-action="rtt-cite"]').hidden=true;
      const empty=!rtt.ready?pxText.value(rtt,"status"):!rtt.up?pxText("无上行通道"):rtt.entries.length && (filter || errorsOnly)?pxText("没有匹配的日志"):rtt.peek?pxText("通道 {0} 暂无数据",rtt.upChannel):current.running?rtt.streaming?pxText("等待 RTT 上行数据"):pxText("尚未接收该通道的数据"):pxText("目标已暂停，按 F5 运行以接收数据");
      log.innerHTML='<div class="idle">'+esc(empty)+'</div>';
      return;
    }
    log.querySelector(".idle")?.remove();
    // Stable keys keep retained lines, selection and the scroll anchor when
    // the device produces new data or when the ring drops old entries.
    const old=new Map([...log.children].map(row=>[row.key,row]));
    const occurrences=new Map();
    const keys=entries.map(({dir,channel,time,text})=>{
      const key=JSON.stringify([dir,channel,time,text]);
      const n=occurrences.get(key)??0;
      occurrences.set(key,n+1);
      return n+key;
    });
    const retained=new Set(keys);
    for(const [key,row] of old)if(!retained.has(key))row.remove();
    for(const [i,e] of entries.entries()){
      if(old.has(keys[i]))continue;
      const row=document.createElement("div");
      row.key=keys[i];
      row.className=(e.dir==="tx"?"tx":"rx")+(errorPattern.test(e.text)?" rtt-error":"");
      const title=stamp(e.time)+" · "+e.dir.toUpperCase();
      row.innerHTML='<time>'+stamp(e.time)+'</time><b>'+esc(e.dir.toUpperCase()+" "+e.channel)+'</b><span class="rtt-text">'+esc(e.text)+'</span>'+
        '<div class="li-actions">'+tool("rtt-copy-line","Copy",pxText("复制此行"),"",14)+tool("rtt-quote","Pin",pxText("将此行加入调试记录"),"",14)+'</div>';
      row.dataset.quote="RTT · CH"+e.channel+" · "+title+" · "+e.text;
      log.insertBefore(row,log.children[i]??null);
    }
    $('[data-action="rtt-cite"]').hidden=!log.querySelector(".selected");
    if(follow)log.scrollTop=log.scrollHeight;
  }
  function sendRtt(discard=false){
    const {maxWrite,remaining,downChannel}=state.instruments.rtt;
    if(pendingTx||(!remaining&&!tx))return;
    const text=remaining?undefined:tx+eol();
    if(text && new TextEncoder().encode(text).length>maxWrite)return toast(pxText("含换行最多发送 {0} 个 UTF-8 字节",maxWrite));
    pendingTx={id:++txSeq,input:tx};
    window.sendLive({type:"sendRtt",text,channel:downChannel,id:pendingTx.id,continuation:remaining?.id,discard});
    updateRtt(state.instruments.rtt);
  }
  function protocolView({protocol:p,rtt,memory,capture,sampleVariables}){
    const arm=p.memoryPath==="MEM-AP";
    const rows=[
      [pxText("寄存器"),arm?"GPR / xPSR":"GPR / CSR",p.registerReads?p.registerReads+pxText(" 次快照"):pxText("未读取")],
      [pxText("内存"),arm?(p.batchReads?"MEM-AP · 0x0B":"MEM-AP"):p.batchReads?pxText("SBA · 0x26 批读"):p.capabilities.includes("memory_batch")?pxText("SBA · 支持批读"):"SBA",p.memoryReads?
        p.memoryReads+pxText(" 次 · ")+p.readBytes+" B"+(p.batchReads?pxText(" · {0} 批 / {1} 字",p.batchReads,p.batchWords):"")+(memory?pxText(" · 最近 {0}",addr(memory.address)):""):pxText("未读取")],
      ...(p.peripheralReads?[[pxText("外设"),pxText("精确读取"),p.peripheralReads+pxText(" 个寄存器")]]:[]),
      ["SEGGER RTT",rtt.peek?pxText("只读预览"):rtt.ready?pxText("终端"):pxText("控制块"),rtt.ready?
        pxText("接收 {0} B · 发送 {1} B",rtt.rx,rtt.tx):pxText.value(rtt,"status")],
      ...(p.boundaries && capture?[[pxText("跨窗间隔"),p.scopeSlots?"GPTMR":"Δt",
        pxText("最大 {0} µs · 超差 {1}/{2}",p.boundaries.maxUs.toFixed(2),p.boundaries.gaps,p.boundaries.count)]]:[]),
      [pxText("周期采样"),(capture?.command?capture.command+" · ":"")+sampleVariables.length+pxText(" 个通道"),capture?
        p.captures+pxText(" 窗 · ")+p.samples+pxText(" 组 · ")+(capture.hz??"—")+pxText(" Hz · 迟到 ")+p.lateFrames+pxText(" 帧"):
        sampleVariables.length?pxText("未采集"):activeTarget.sampleCandidateCount===0?pxText("当前 ELF 中没有可采样的变量"):pxText("未选择通道")]
    ];
    const meta=[activeTarget.probe.name,activeTarget.link+" "+p.clockMHz+" MHz",activeTarget.access].join(" · ");
    const attached=activeTarget.request==="attach";
    const expanded=$("#liveProtocol details")?.open;
    return `<div class="protocol-title">${icon("Cable",15)}<b>${esc(meta)}</b><span class="spacer"></span><small>${attached?pxText("仅附加"):pxText("下载并调试")}</small></div>
      <table class="data-table"><thead><tr><th>${pxText("功能")}</th><th>${pxText("通道")}</th><th>${pxText("状态")}</th></tr></thead><tbody>
      ${rows.map(row=>'<tr>'+row.map(v=>'<td>'+esc(v)+'</td>').join("")+'</tr>').join("")}</tbody></table>
      ${p.version?`<details ${expanded?"open":""}><summary>${pxText("协议版本 {0} · 探针支持 {1} 项能力",esc(p.version),p.capabilities.length)}</summary>
        <div class="li-caps">${p.capabilities.map(key=>'<code>'+esc(key)+'</code>').join("")}</div></details>`:
        '<p class="hint">'+(attached?pxText("按需读取目标数据"):pxText("本次连接未返回协议版本"))+'</p>'}`;
  }
  function memorySymbols(entries){
    addressEntries=entries;
    for(const [name,address] of entries)symbols.set(name,address);
    const select=$("#ramSymbol");
    if(select)select.innerHTML=symbolOptions();
  }
  function render(tab,data){
    if(tab==="registers")return window.registerTools.render();
    symbols.clear();
    for(const {name,address} of [...(data.variables??[]),...(data.sampleVariables??[]),...(data.watch?.variables??[])])symbols.set(name,address);
    if(data.rtt?.address!=null && activeTarget.plan.rttSymbol)symbols.set(activeTarget.plan.rttSymbol,data.rtt.address);
    if(data.entry!=null)symbols.set(pxText("ELF 入口"),data.entry);
    if(tab==="memory"){
      for(const [name,address] of addressEntries)symbols.set(name,address);
      return memory(data);
    }
    if(tab==="rtt")return terminal(data);
    return '<div id="liveProtocol" class="protocol"></div>';
  }
  function update(data){
    if($("#ramGrid")){
      const rate=$("#ramRate");
      rate.disabled=session.scene.phase==="paused";
      rate.value=String(data.memoryInterval??0);
      updateRam(data.memory);
    }
    if($("#rttLog"))updateRtt(data.rtt);
    if($("#liveProtocol"))$("#liveProtocol").innerHTML=protocolView(data);
  }
  function copy(text,label){
    window.sendLive({type:"copy",text});
    toast(pxText("已复制{0}",label));
  }
  function action(button){
    const row=button.closest("[data-quote]");
    switch(button.dataset.action){
      case "trap-pc":return window.sendLive({type:"go",address:Number(button.dataset.value)});
      case "reg-copy":return copy(button.dataset.value,pxText("读数"));
      case "ram-bookmark":{
        const name=$("#ramAddress").value.trim();
        if(!name)return;
        const state=host.getState()??{},marked=new Set(bookmarks());
        if(!marked.delete(name))marked.add(name);
        host.setState({...state,bookmarks:{...state.bookmarks,[bookmarkKey()]:[...marked]}});
        $("#ramSymbol").innerHTML=symbolOptions();
        button.textContent=marked.has(name)?"★":"☆";
        return;
      }
      case "ram-map":{
        const input=inputAddress();
        const address=ram && input===ram.address?selection:input;
        const plan=activeTarget.plan;
        modal(pxText("内存映射 · {0}",plan.board.toUpperCase()),SegmentView.table(plan,true,address)+
          `<small>${pxText("点击地址填入输入框，按“读取”访问目标。")}</small>`);
        $("#dialog .segment-table .mapped")?.scrollIntoView({block:"nearest"});
        return;
      }
      case "ram-fill":
        closeModal();
        $("#ramAddress").value=addr(Number(button.dataset.value));
        $("#ramAddress").focus();
        return;
      case "ram-endian":
        littleEndian=!littleEndian;
        button.textContent=littleEndian?"LE":"BE";
        return updateRam(ram,true);
      case "ram-export":
        if(ram)return window.sendLive({type:"exportMemory",address:ram.address,time:ram.time});
        return;
      case "ram-refresh":
        if(ram)$("#ramAddress").value=addr(ram.address);
        return readRam();
      case "ram-prev":return readRam(-1);
      case "ram-next":return readRam(1);
      case "ram-pin":
        if(!ram)return;
        fixedRam=fixedRam?null:{address:ram.address,time:ram.time,bytes:[...ram.bytes]};
        return updateRam(ram,true);
      case "ram-return":
        if(!fixedRam)return;
        $("#ramAddress").value=addr(fixedRam.address);
        $("#ramLength").value=String(fixedRam.bytes.length);
        return readRam();
      case "ram-diff-prev":return nextChange(true);
      case "ram-diff-next":return nextChange(false);
      case "ram-watch":
        if(ram && selection!=null)window.sendLive({type:"watchAddress",address:selection,format:float32?"f32":"u"+width*8});
        return;
      case "ram-copy":
        if(ram){
          const cell=$('#ramGrid [aria-pressed="true"]');
          return copy(float32?cell.title.split(" = ").at(-1):"0x"+cell.textContent,pxText("选中值"));
        }
        return;
      case "ram-cite":
        if(!ram)return;
        return window.citeLive(pxText("内存 · {0} · {1} · {2}{3}",$("#ramStamp").textContent,wordType(),$("#ramDetails code").textContent,fixedRam?pxText(" · 基准 {0}",stamp(fixedRam.time)):""));
      case "rtt-copy-line":return copy(row.querySelector(".rtt-text").textContent,pxText("当前行"));
      case "rtt-quote":return window.citeLive(row.dataset.quote);
      case "rtt-cite":{
        const selected=$("#rttLog .selected");
        if(selected)return window.citeLive(selected.dataset.quote);
        return;
      }
      case "rtt-peek":return window.sendLive({type:"peekRtt"});
      case "rtt-read":return window.sendLive({type:"readRtt"});
      case "rtt-start":return window.sendLive({type:"startRtt"});
      case "rtt-stop":return window.sendLive({type:"stopRtt"});
      case "rtt-clear":return window.sendLive({type:"clearRtt"});
      case "rtt-export":case "rtt-copy":{
        const entries=[...document.querySelectorAll("#rttLog [data-quote]")].map(node=>node.dataset.quote);
        if(entries.length && button.dataset.action==="rtt-export")return window.sendLive({type:"exportRtt",text:entries.join("\n")+"\n"});
        if(entries.length)return copy(entries.join("\n"),pxText("可见日志"));
      }
    }
  }
  function shortcut(e){
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="f"){
      const field=$("#regSearch")??$("#svd-search")??$("#rttFilter")??$("#ramAddress");
      if(field?.getClientRects().length){
        e.preventDefault();field.focus();field.select();
      }
    }
    if(e.key==="F7" && $("#ramGrid") && changes.length){
      e.preventDefault();nextChange(e.shiftKey);
    }
  }
  function mount(data){
    $("#panel-content").onkeydown=shortcut;
    update(data);
    if($("#ramForm")){
      $("#ramForm").onsubmit=e=>{e.preventDefault();readRam()};
      $("#ramRate").onchange=e=>{
        if(Number(e.target.value))readRam();
        else window.sendLive({type:"stopRam"});
      };
      $("#ramWidth").onchange=e=>{
        setFormat(e.target.value);
        updateRam(state.instruments.memory,true);
      };
      $("#ramSymbol").onchange=e=>{
        if(!e.target.value)return;
        $("#ramAddress").value=e.target.value;
        e.target.value="";readRam();
      };
      $("#ramGrid").onclick=e=>{
        const btn=e.target.closest("[data-ram]");
        if(btn)selectWord(Number(btn.dataset.ram));
      };
    }else if($("#rttSend")){
      for(const [id,direction] of [["#rttUp","up"],["#rttDown","down"]])
        $(id).onchange=e=>window.sendLive({type:"selectRtt",direction,index:+e.target.value});
      $("#rttEnding").onchange=e=>{newline=e.target.value;updateRtt(state.instruments.rtt)};
      $("#rttInput").oninput=e=>{tx=e.target.value;updateRtt(state.instruments.rtt)};
      $("#rttDiscard").onclick=()=>sendRtt(true);
      $("#rttSend").onsubmit=e=>{e.preventDefault();sendRtt()};
      $("#rttFilter").oninput=e=>{filter=e.target.value;updateRtt(state.instruments.rtt)};
      $("#rttErrors").onclick=()=>{errorsOnly=!errorsOnly;updateRtt(state.instruments.rtt)};
      const log=$("#rttLog");
      if(position){
        const rows=[...log.children];
        const selected=rows.find(row=>row.key===position.selected);
        if(selected){
          selected.classList.add("selected");
          $('[data-action="rtt-cite"]').hidden=false;
        }
        const anchor=rows.find(row=>row.key===position.key);
        if(!follow)log.scrollTop=anchor?
          log.scrollTop+anchor.getBoundingClientRect().top-log.getBoundingClientRect().top-position.offset:position.top??0;
        position=null;
      }
      const freeze=()=>{follow=$("#rttFollow").checked=false};
      log.onwheel=e=>{if(e.deltaY<0 && log.scrollHeight>log.clientHeight)freeze()};
      log.onscroll=()=>{if(follow && log.scrollTop+log.clientHeight<log.scrollHeight-8)freeze()};
      log.onclick=e=>{
        const row=e.target.closest("[data-quote]");
        if(!row||e.target.closest("button"))return;
        const selected=log.querySelector(".selected");
        selected?.classList.remove("selected");
        if(row!==selected)row.classList.add("selected");
        $('[data-action="rtt-cite"]').hidden=row===selected;
      };
      $("#rttFollow").onchange=e=>{
        follow=e.target.checked;
        if(follow)log.scrollTop=log.scrollHeight;
      };
    }else if($("#regSearch"))window.registerTools.mount();
  }
  return {render,update,action,mount,reset,saveRtt,restoreRtt,memorySymbols,openAddress};
})();
