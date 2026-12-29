// SPDX-License-Identifier: BSD-3-Clause
"use strict";
(()=>{
  const host=acquireVsCodeApi();
  const root=document.getElementById("peripherals");
  const $=s=>root.querySelector(s);
  const esc=value=>String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const hex=n=>n==null?"—":"0x"+(n>>>0).toString(16).toUpperCase().padStart(8,"0");
  const button=(action,image,label,attrs="")=>`<button data-svd="${action}" title="${esc(label)}" aria-label="${esc(label)}" ${attrs}>${icon(image,14)}</button>`;
  let generation,simulated,version,info,page,group,query,selected,pending,timer,error,loading,readings;
  let seq=0,groupScroll=0,selectedField;
  const expanded=new Set();
  let favoritesOnly=false,offline=false;
  const key=()=>JSON.stringify([info?.chip,info?.device,info?.file]);
  const favorites=()=>host.getState()?.favorites?.[key()]??[];
  const post=(type,props={})=>host.postMessage({type,generation,...props});
  function reset(){
    clearTimeout(timer);
    ++seq;
    generation=info=page=pending=selected=error=version=undefined;
    groupScroll=0;
    selectedField=undefined;
    favoritesOnly=false;expanded.clear();
    group=-1;
    query="";
    readings=new Map();
    root.replaceChildren();
  }
  function chrome(){
    root.setAttribute("aria-label",pxText("外设"));
    root.innerHTML=`<header><label>${icon("Search",14)}<input id="svd-search" type="search" value="${esc(query)}" placeholder="${pxText("筛选外设寄存器")}" aria-label="${pxText("筛选外设寄存器")}" title="${pxText("外设、寄存器、位域、说明或地址")}"></label>
      ${simulated?"":`<button data-svd="favorites" title="${pxText("仅显示收藏的寄存器")}" aria-pressed="${favoritesOnly}">${favoritesOnly?"★":"☆"}</button>`}
      ${simulated||offline?"":button("import","FolderOpen",pxText("打开 CMSIS-SVD 文件"))}
      ${info?.file&&!offline?button("builtin","RotateCcw",pxText("恢复内置")):""}</header>
      <div id="svd-message" role="status" hidden></div>
      <div id="svd-group" hidden></div>
      <nav id="svd-tree" aria-label="${pxText("外设列表")}"></nav>
      <footer><span id="svd-status"></span><span id="svd-count"></span>${button("prev","ArrowLeft",pxText("上一页"),"hidden")}${button("next","ArrowRight",pxText("下一页"),"hidden")}</footer>`;
    refresh();
  }
  function status(){
    const msg=$("#svd-message");
    msg.hidden=!error;
    msg.textContent=pxText.render(error)??"";
    const caption=$("#svd-status");
    caption.textContent=loading?pxText("加载外设描述…"):simulated?pxText("模拟外设"):
      info?.file || (info?.device?[info.device,pxText("内置 SVD")].join(" · "):pxText("无内置 SVD"));
    if(offline && !loading)caption.textContent+=" · "+pxText("离线");
    caption.title=[info?.device,info?.chip!==info?.device && info?.chip && pxText("当前芯片 {0}",info.chip),info?.file,
      info?.device && !simulated && pxText("按需读取")].filter(Boolean).join(" · ");
  }
  function request(start=0,type="peripheralPage"){
    clearTimeout(timer);
    error=undefined;
    loading=true;
    status();
    post(type,{start,query,group,seq:++seq,favorites:favoritesOnly?favorites():undefined});
  }
  function children(r,item,description){
    const fields=(r.fields??[]).map((f,i)=>{
      const observed=item?.fields?.[i];
      const caption=[f.name,"["+f.bits+"]",SvdDisplay.access(f.access),f.description].filter(Boolean).join(" · ");
      const value=observed?(SvdDisplay.label(f,observed)??observed.value):"—";
      return `<button class="entry field" data-svd="inspect" data-field-index="${i}" id="svd-row-${r.id}-${i}"
          title="${esc(caption)}" aria-label="${esc(caption)}" aria-current="${selected===r.id && selectedField===i}">
        <small>[${esc(f.bits)}]</small><span>${esc(f.name)}</span><code>${esc(value)}</code></button>
        ${f.description?`<div class="svd-brief field-note">${esc(f.description)}</div>`:""}`;
    }).join("");
    return `<div class="svd-children" id="svd-children-${r.id}">${description?`<div class="svd-brief" title="${esc(description)}">${esc(description)}</div>`:""}${fields}</div>`;
  }
  function register(r){
    const item=readings.get(r.id),blocked=r.blockedKey?pxText(r.blockedKey):r.blocked;
    const label=simulated?item?.name:group>=0?r.name.slice(info.groups[group].name.length+1):r.name;
    const changed=item?.previous!=null && item.previous!==item.value;
    const value=item?hex(item.value):"—";
    const description=simulated?pxText(item?.description??""):r.description;
    const title=[item?.name??r.name,hex(r.address),r.access,description,blocked,
      item?item.stop?"#"+item.stop:new Date(item.time).toTimeString().slice(0,8):pxText("尚未读取")].filter(Boolean).join(" · ");
    const read=blocked??(pending===r.id?pxText("读取中"):pxText("仅读取此寄存器一次"));
    const open=expanded.has(r.id);
    const chevron=description||r.fields?.length?button("expand",open?"ChevronDown":"ChevronRight",pxText("查看 {0} 的说明和位域",label),
      `id="svd-expand-${r.id}" aria-expanded="${open}"`):'<span class="placeholder"></span>';
    return `<div data-reg-id="${r.id}"><div class="register" aria-current="${selected===r.id}">
      ${chevron}<button class="entry" data-svd="inspect" id="svd-reg-${r.id}" title="${esc(title)}" aria-label="${esc(title)}">
        <span>${esc(label)}</span><code class="svd-value${changed?" changed":""}">${value}</code></button>
      ${simulated?"":`<button data-svd="favorite" title="${pxText("固定或取消固定寄存器")}">${favorites().includes(r.name)?"★":"☆"}</button>`}
      ${simulated||offline?"":button("read",blocked?"Lock":"RefreshCw",read,blocked||pending!=null?"disabled":"")}
      ${item?button("cite","Pin",pxText("将读数加入调试记录")):""}
    </div>${open?children(r,item,description):""}</div>`;
  }
  function refresh(){
    status();
    if(!page)return;
    const tree=$("#svd-tree"),crumb=$("#svd-group");
    const pos=tree.scrollTop,focused=tree.contains(document.activeElement)?document.activeElement:null;
    const focusId=focused?.closest("[data-reg-id]")?.dataset.regId;
    const focusGroup=focused?.dataset.svdGroup;
    const groups=group===-1 && !query.trim() && !simulated && !favoritesOnly;
    crumb.hidden=group<0;
    if(group>=0){
      const g=info.groups[group];
      const note=g.description && g.description!==g.name?g.description:"";
      crumb.innerHTML=`<button data-svd="back" title="${pxText("所有外设")}">${icon("ArrowLeft",14)} ${esc(g.name)} <small>${hex(g.address)}</small></button>${note?`<div class="svd-brief">${esc(note)}</div>`:""}`;
    }
    const count=$("#svd-count");
    count.textContent=groups?pxText("{0} 个外设",info.groups.length):page.total?(page.start+1)+"–"+(page.start+page.rows.length)+" / "+page.total:"0";
    count.title=pxText("{0} 个寄存器",info.count);
    for(const which of ["prev","next"]){
      const btn=$('[data-svd="'+which+'"]');
      btn.hidden=groups || page.total<=page.size;
      btn.disabled=which==="prev"?!page.start:page.start+page.size>=page.total;
    }
    tree.innerHTML=(groups?info.groups.map(g=>`<button class="entry group" data-svd-group="${g.group}" title="${esc([g.name,hex(g.address),g.description].filter(Boolean).join(" · "))}">
      ${icon("ChevronRight",13)}<span>${esc(g.name)}</span><code>${hex(g.address)}</code><small>${g.count}</small></button>`).join(""):
      page.rows.map(register).join(""))||'<p>'+(info.device?pxText("没有匹配的寄存器"):pxText("没有内置外设描述，打开对应芯片的 SVD 文件后即可浏览"))+'</p>';
    if(focusId!=null){
      const row=$('[data-reg-id="'+focusId+'"]');
      const same=focused.id && document.getElementById(focused.id);
      (same||row?.querySelector('[data-svd="'+focused.dataset.svd+'"]:enabled')||row?.querySelector(".entry"))?.focus({preventScroll:true});
    }else if(focusGroup!=null)$('[data-svd-group="'+focusGroup+'"]')?.focus({preventScroll:true});
    tree.scrollTop=pos;
  }
  function back(){
    group=-1;
    query="";
    $("#svd-search").value="";
    request();
  }
  root.addEventListener("input",event=>{
    if(event.target.id!=="svd-search")return;
    query=event.target.value;
    clearTimeout(timer);
    ++seq;
    timer=setTimeout(()=>request(),120);
  });
  root.addEventListener("click",event=>{
    const b=event.target.closest("button");
    if(!b || b.disabled)return;
    if(b.dataset.svdGroup!==undefined){
      groupScroll=$("#svd-tree").scrollTop;
      group=Number(b.dataset.svdGroup);
      return request();
    }
    const id=Number(b.closest("[data-reg-id]")?.dataset.regId);
    const ref={id,version:page?.version};
    switch(b.dataset.svd){
      case "favorites":
        favoritesOnly=!favoritesOnly;
        group=-1;
        b.textContent=favoritesOnly?"★":"☆";
        b.setAttribute("aria-pressed",favoritesOnly);
        return request();
      case "favorite":{
        const name=page.rows.find(r=>r.id===id)?.name;
        if(!name)return;
        const pins=new Set(favorites()),state=host.getState()??{};
        if(!pins.delete(name))pins.add(name);
        host.setState({...state,favorites:{...state.favorites,[key()]:[...pins]}});
        return favoritesOnly?request():refresh();
      }
      case "import":return request(0,"importSvd");
      case "builtin":return request(0,"builtinSvd");
      case "back":return back();
      case "prev":return request(Math.max(0,page.start-page.size));
      case "next":return request(page.start+page.size);
      case "expand":
        if(expanded.has(id))expanded.delete(id);else expanded.add(id);
        refresh();
        return;
      case "inspect":
        if(offline){
          if(b.dataset.fieldIndex==null){
            if(!expanded.delete(id))expanded.add(id);
            refresh();
          }
          return;
        }
        selected=id;
        selectedField=b.dataset.fieldIndex==null?undefined:Number(b.dataset.fieldIndex);
        expanded.add(id);
        refresh();
        return post("inspectPeripheral",{...ref,fieldIndex:selectedField});
      case "read":
        if(pending!=null)return;
        pending=id;error=undefined;refresh();
        return post("readPeripheral",ref);
      case "cite":return post("citePeripheral",ref);
    }
  });
  root.addEventListener("keydown",event=>{
    const {key,target}=event;
    if(key==="Escape" && !query && group>=0)return back();
    const entries=[...root.querySelectorAll("#svd-tree .entry")];
    if(target.id==="svd-search"){
      if(key==="ArrowDown"){event.preventDefault();entries[0]?.focus()}
      return;
    }
    const block=target.closest("[data-reg-id]");
    if(block && target.classList.contains("entry")){
      const toggle=block.querySelector('[data-svd="expand"]');
      if(key==="ArrowLeft" && target.dataset.fieldIndex!=null)return block.querySelector(".register .entry").focus();
      if(key==="ArrowLeft" && toggle?.ariaExpanded==="true")return toggle.click();
      if(key==="ArrowRight" && target.dataset.fieldIndex==null && toggle){
        if(toggle.ariaExpanded==="false")return toggle.click();
        return block.querySelector(".field")?.focus();
      }
    }
    if(key==="ArrowLeft" && group>=0)return back();
    if(key==="ArrowRight" && target.dataset.svdGroup!=null)return target.click();
    const i=entries.indexOf(target);
    if(i<0)return;
    const index={ArrowUp:i-1,ArrowDown:i+1,Home:0,End:entries.length-1}[key];
    if(index!=null){
      event.preventDefault();
      if(index<0)$("#svd-search").focus();
      else entries[index]?.focus();
    }
  });
  window.addEventListener("message",({data:m})=>{
    if(m.type==="end")return reset();
    if(m.type==="peripheralState"){
      if(m.generation!==generation){
        reset();
        generation=m.generation;
        simulated=m.simulated;
        offline=!!m.offline;
        chrome();
        request();
      }
      version=m.version;
      readings=new Map(m.readings.map(r=>[r.id,r]));
      if(info?.version===version)refresh();
      return;
    }
    if(m.generation!==generation || generation==null)return;
    if(m.type==="peripheralReadEnd" && m.version===version && pending===m.id){
      pending=undefined;error=m.error;refresh();
    }
    if(m.type==="selectedPeripheralField" && m.version===version && selected===m.id){
      selectedField=m.fieldIndex;
      if(expanded.has(m.id)){
        refresh();
        document.getElementById("svd-row-"+selected+"-"+selectedField)?.scrollIntoView({block:"nearest"});
      }
      return;
    }
    if(m.type==="locatePeripheral" && m.version===version){
      selected=m.register.id;
      expanded.add(selected);
      selectedField=m.fieldIndex;
      const el=$('[data-reg-id="'+selected+'"]');
      if(el){
        refresh();
        $('[data-reg-id="'+selected+'"]').scrollIntoView({block:"nearest"});
      }else{
        group=-1;
        if(favoritesOnly){favoritesOnly=false;chrome()}
        query=m.register.name;
        $("#svd-search").value=query;
        request();
      }
    }
    if(m.type!=="peripheralPage" || m.seq!==seq)return;
    error=m.error;
    loading=false;
    if(!m.page)return status();
    const replace=info && m.info.version!==info.version;
    const previous=group;
    const wasGroup=page?.group;
    if(replace){favoritesOnly=false;query="";group=-1;pending=selected=selectedField=undefined;expanded.clear();groupScroll=0}
    info=m.info;page=m.page;
    if(offline)version=info.version;
    if(replace)chrome();else refresh();
    const tree=$("#svd-tree");
    tree.scrollTop=group===-1 && !query.trim()?groupScroll:0;
    if(previous===group && wasGroup!==undefined && wasGroup!==group && document.activeElement.id!=="svd-search")
      (group===-1?$('[data-svd-group="'+wasGroup+'"]'):tree.querySelector(".entry"))?.focus({preventScroll:true});
  });
  probeXLocale.onChange(()=>{if(generation!=null)probeXLocale.refresh(root,chrome)});
  post("ready");
})();

