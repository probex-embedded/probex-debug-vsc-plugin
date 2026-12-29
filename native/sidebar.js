"use strict";
const host=acquireVsCodeApi();
const panel=document.getElementById("target");
const $=sel=>panel.querySelector(sel);
const esc=x=>String(x??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const send=(type,extra)=>host.postMessage({type,...extra});
const btn=(type,name,label)=>'<button data-act="'+type+'" title="'+esc(label)+'" aria-label="'+esc(label)+'">'+icon(name,15)+'</button>';
const text=(s,cls="")=>'<span class="cut '+cls+'" title="'+esc(s)+'">'+esc(s)+'</span>';
const phases={get attached(){return pxText("仅附加")},get paused(){return pxText("暂停")},get running(){return pxText("运行中")},get connecting(){return pxText("连接中")}};
let index,scene,mode="files",limit=200;
const searches={files:"",symbols:"",objects:""};
const prompts={get files(){return pxText("搜索文件或目录")},get symbols(){return pxText("搜索函数或地址")},get objects(){return pxText("搜索数据符号或地址")}};
const addressOf=s=>"0x"+s.address.toString(16).toUpperCase().padStart(8,"0");
const expanded=new Set();
const section=(name,id,extra="")=>'<details open class="section" id="'+id+'"><summary>'+icon("ChevronRight",14)+name+'<span class="flex"></span>'+extra+'</summary><div class="body"></div></details>';
let lastConnection,projectLabel;
function idle(last){
  lastConnection=last;
  const recent=last?`<div class="recent">${last.lost?`<span class="lost" role="status">${pxText("连接中断，已停止采集")}</span>`:`<small>${pxText("上次附加")}</small>`}${text(last.board+" · "+last.core)}${text(last.probe)}${text(last.file?last.file:pxText("未加载 ELF"))}<button data-act="reattach" data-generation="${last.generation}" title="${pxText("沿用上次配置，仅附加，不自动采集")}">${pxText("{0}重新附加",icon("Cable",15))}</button></div>`:"";
  panel.innerHTML=`<div class="idle"><img src="${document.body.dataset.logo}" width="26" height="26" alt=""><b>ProbeX</b>${projectLabel?text(projectLabel):""}${recent}<button data-act="configure">${pxText("{0}配置探针、设备与 ELF",icon("Settings",15))}</button><button data-act="nativeDebug">${pxText("运行和调试")}</button></div>`;
}
function render() {
  const t=index.target;
  panel.innerHTML=`<div class="probe"><button data-act="configure" title="${pxText("配置探针、设备与 ELF · {0}",esc(t.probe))}">${icon("Cable",20)}<div>${text(t.name,'name')}<small>${esc([t.board,t.link+" "+t.clock+" MHz"].filter(Boolean).join(" · "))}</small></div><i></i>${icon("ChevronRight",13)}</button><button data-act="configure" class="elf" title="${pxText("更换 ELF 文件")}">${icon("FileBinary",15)}${text(t.elf||pxText("加载符号文件…"))}<small>${esc(t.isa)}</small>${icon("ChevronRight",13)}</button></div><div id="core"></div><button class="debug-link" data-act="nativeDebug" title="${pxText("打开 VS Code 运行和调试，查看变量、监视、调用堆栈和断点")}">${pxText("{0}运行和调试",icon("Debug",15))}<span class="flex"></span>${icon("ArrowUpRight",14)}</button>${section(pxText("源码与符号"),"nav",btn("files","Files",pxText("在 VS Code 资源管理器中查看工作区"))+btn("collapse","ChevronsDownUp",pxText("折叠全部目录")))}`;
  if(!t.hardware && mode==="objects")mode="files";
  $("#nav .body").innerHTML=`<div class="switch" role="group" aria-label="${pxText("导航范围")}">${[["files",pxText("文件")],["symbols",pxText("函数")],...(t.hardware?[["objects",pxText("数据")]]:[])].map(([id,title])=>
      '<button data-act="'+id+'-mode" title="'+title+' · '+index[id].length+'">'+title+' <small>'+index[id].length+'</small></button>').join("")}</div><label>${icon("Search",14)}<input id="filter" type="search"></label><div id="tree"></div>`;
  $("#filter").value=searches[mode];
  $("#filter").oninput=()=>{
    searches[mode]=$("#filter").value;
    limit=200;
    $("#tree").scrollTop=0;
    paintTree();
  };
  $("#filter").onkeydown=e=>{
    if(e.key==="Enter")$('#tree [data-go],#tree [data-act="variable"]')?.click();
    if(e.key==="ArrowDown"){e.preventDefault();$("#tree button")?.focus()}
    if(e.key==="Escape"){e.target.value="";e.target.oninput()}
  };
  $("#tree").onkeydown=e=>{
    if(!["ArrowDown","ArrowUp","Escape"].includes(e.key))return;
    e.preventDefault();
    if(e.key==="Escape")return $("#filter").focus();
    (e.key==="ArrowDown"?e.target.nextElementSibling:e.target.previousElementSibling)?.focus();
  };
}
function go(row,content,cls=""){
  return '<button class="row '+cls+'" data-go="'+Number(row.address)+'">'+content+'</button>';
}
function paintTree(){
  const query=$("#filter").value.trim().toLowerCase();
  $("#filter").placeholder=prompts[mode];
  $("#filter").setAttribute("aria-label",prompts[mode]);
  $('[data-act="collapse"]').hidden=mode!=="files";
  const items=index[mode].filter(f=>!query||[f.name,f.raw,f.file,f.group,f.heading && pxText(f.heading),addressOf(f)].join(" ").toLowerCase().includes(query));
  for(const b of panel.querySelectorAll(".switch button"))b.setAttribute("aria-pressed",String(b.dataset.act===mode+"-mode"));
  const tree=$("#tree"),scroll=tree.scrollTop;
  if(mode!=="files"){
    const rows=items.slice(0,limit).map(s=>{
      const address=addressOf(s);
      if(mode==="symbols")return go(s,icon("Braces",13,"violet")+text(s.name)+'<small>'+address+'</small>');
      const hint=pxText("在内存中查看 {0} · {1}{2}",s.name,address,s.size?" · "+s.size+" B":"");
      return `<button class="row" data-act="variable" data-name="${esc(s.name)}" data-address="${s.address}" title="${esc(hint)}">${icon("Box",13,"blue")}<span class="cut">${esc(s.name)}</span><small><span class="address-label">${pxText("地址")}</span><code>${address}</code></small></button>`;
    });
    if(items.length>limit)rows.push(`<button class="row more" data-act="more">${pxText("显示更多（剩余 {0}）",items.length-limit)}</button>`);
    tree.innerHTML=rows.join("");
  }else{
    let html="";
    function branch(files,level,path){
      const pad=Math.min(level,6)*13;
      const direct=[],groups=new Map();
      for(const f of files){
        const folder=f.group.split("/")[level];
        if(!folder)direct.push(f);
        else{
          const key=level===0 && f.heading?"/"+folder:folder;
          if(!groups.has(key))groups.set(key,[]);
          groups.get(key).push(f);
        }
      }
      for(const f of direct){
        const selected=f.file===scene?.file,pc=f.file===scene?.pcFile;
        html+=go(f,'<span style="width:'+pad+'px"></span>'+icon(/\.c$/i.test(f.name)?"BracesC":"FileCode",14,"blue")+text(f.name)+
          (pc?'<small class="gold">● PC</small>':selected?'<small>L'+scene.line+'</small>':!f.bound?`<small>${pxText("关联")}</small>`:''),"file"+(selected?" active":""));
      }
      for(const [folder,children] of groups){
        let label=folder,depth=level+1;
        while(children[0].group.split("/")[depth] && children.every(f=>f.group.split("/")[depth]===children[0].group.split("/")[depth])){
          label+="/"+children[0].group.split("/")[depth++];
        }
        const key=path+label,open=query||expanded.has(key);
        if(level===0 && children[0].heading)label=pxText(children[0].heading)+label.slice(folder.length);
        html+='<button class="row folder" data-folder="'+esc(key)+'" aria-expanded="'+!!open+'" style="padding-left:'+(9+pad)+'px">'+icon(open?"ChevronDown":"ChevronRight",13)+icon(open?"FolderOpen":"Folder",14,"gold")+text(label)+'<small>'+children.length+'</small></button>';
        if(open)branch(children,depth,key+"/");
      }
    }
    branch(items,0,"");
    tree.innerHTML=html;
  }
  if(!items.length)tree.innerHTML=`<small class="hint">${index.target.elf?pxText("没有匹配项"):pxText("加载符号文件后可浏览源码、函数和变量。")}</small>`;
  tree.scrollTop=scroll;
}
function expandPath({group,heading}){
  const parts=group.split("/");
  if(heading)parts[0]="/"+parts[0];
  for(let i=1;i<=parts.length;i++)expanded.add(parts.slice(0,i).join("/"));
}
function update(next,force=false){
  if(!index || next.generation!==index.generation)return;
  const moved=next.file!==scene?.file;
  const redraw=moved||next.line!==scene?.line||next.pcFile!==scene?.pcFile;
  const phaseChanged=next.phase!==scene?.phase;
  scene=next;
  const t=index.target;
  if(moved){
    const file=index.files.find(f=>f.file===scene.file);
    if(file)expandPath(file);
  }
  if(mode==="files" && redraw || !$("#tree").childElementCount)paintTree();
  if(moved)$("#tree .active")?.scrollIntoView({block:"nearest"});
  if(!phaseChanged&&!force)return;
  const paused=scene.phase==="paused";
  $("#core").innerHTML=icon("Cpu",15)+text(t.chip+" · "+t.core)+
    '<small class="'+(paused?"gold":"green")+'">'+icon(paused?"Pause":scene.phase==="attached"?"Cable":"Activity",12)+esc(t.hardware?phases[scene.phase]:t.local?pxText("预览"):pxText("模拟"))+'</small>';
}
panel.onclick=e=>{
  const b=e.target.closest("button");
  if(!b)return;
  e.preventDefault();
  if(b.dataset.go!=null)return send("go",{generation:index.generation,address:Number(b.dataset.go)});
  if(b.dataset.folder!=null){
    const group=b.dataset.folder;
    if(expanded.has(group))expanded.delete(group);else expanded.add(group);
    paintTree();
    [...panel.querySelectorAll("[data-folder]")].find(item=>item.dataset.folder===group)?.focus({preventScroll:true});
    return;
  }
  const action=b.dataset.act;
  if(action==="reattach")return send(action,{generation:Number(b.dataset.generation)});
  if(action==="collapse"){expanded.clear();return paintTree()}
  if(action==="more"){
    const first=limit;
    limit+=200;
    paintTree();
    $("#tree").children[first]?.focus();
    return;
  }
  if(action?.endsWith("-mode")){
    mode=action.slice(0,-5);limit=200;
    $("#filter").value=searches[mode];
    $("#tree").scrollTop=0;
    paintTree();
    $("#tree .active")?.scrollIntoView({block:"nearest"});
    return;
  }
  if(action==="variable")return send("variable",{generation:index.generation,name:b.dataset.name,address:Number(b.dataset.address)});
  if(b.classList.contains("elf") && index?.target.symbolsOnAttach && scene?.phase==="attached")return send("loadSymbols",{generation:index.generation});
  send(action);
};
window.addEventListener("message",({data})=>{
  if(data.type==="catalog"){
    if(index?.generation!==data.generation){
      mode="files";limit=200;
      for(const k of Object.keys(searches))searches[k]="";
    }
    index=data;scene=null;expanded.clear();
    for(const file of index.files)if(!file.external)expandPath(file);
    render();
  }else if(data.type==="state")update(data);
  else if(data.type==="end"){index=scene=null;projectLabel=data.project;idle(data.lastAttach)}
});
probeXLocale.onChange(()=>probeXLocale.refresh(panel,()=>{
  if(!index)return idle(lastConnection);
  render();
  if(scene)update(scene,true);
  else paintTree();
}));
idle();send("ready");
