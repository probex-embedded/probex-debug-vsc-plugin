"use strict";
// File identity comes from the full DWARF path. Only internal keys go in data attributes.
let model;
const leaf=path=>path.split(/[\\/]/).pop();
function makeModel(target){
  const image=target.image;
  const docs=new Map(), paths=new Map(), addressIndex=new Map(), labels=new Map();
  function add(path){
    if(paths.has(path))return paths.get(path);
    const name=leaf(path), source=!target.custom?sources[name]:null;
    const key=source?name:"source-"+docs.size;
    const doc={key,path,name,lines:source?.lines,start:source?.start??1, map:new Map()};
    docs.set(key,doc); paths.set(path,doc);
    return doc;
  }
  for(const path of image.files) add(path);
  const rows=image.instructions.map((inst,i)=>{
    addressIndex.set(inst.address,i);
    const doc=inst.file?add(inst.file):null;
    if(doc&&inst.line){
      if(!doc.map.has(inst.line))doc.map.set(inst.line,[]);
      doc.map.get(inst.line).push(inst.address);
    }
    return {...inst,key:doc?.key};
  });
  for(const sym of image.symbols){
    if(sym.type==="FUNC")labels.set(sym.address,sym.name);
  }
  const config={key:"launch.json",path:".vscode/launch.json",name:"launch.json",start:1,
    lines:configuration(target).split("\n"), map:new Map()};
  docs.set(config.key,config);
  const asm={key:"@elf",path:image.name,name:image.name,start:1,map:new Map()};
  docs.set(asm.key,asm);
  const firstPC=addressIndex.has(image.codeEntry)?image.codeEntry:rows[0].address;
  const addresses=target.custom?null:trace.map(([file,line])=>{
    const addr=docs.get(file)?.map.get(line)?.[0];
    if(addr==null)throw Error(pxText("示例缺少调试映射 {0}",pointKey(file,line)));
    return addr;
  });
  const tree={folders:new Map(),files:[],count:0};
  const folders=[];
  for(const doc of paths.values()){
    let node=tree;
    const parts=doc.path.split(/[\\/]/).filter(Boolean);
    const prefix=parts.slice(0,-1);
    for(const part of prefix){
      if(!node.folders.has(part)){
        const child={name:part,id:folders.length,folders:new Map(),files:[],count:0};
        node.folders.set(part,child);folders.push(child);
      }
      node=node.folders.get(part);node.count++;
    }
    node.files.push(doc);
  }
  return {docs,paths,rows,addressIndex,labels,addresses,tree,folders,firstPC,
    byAddress:addr=>rows[addressIndex.get(addr)],query:"",treeTab:"files",folded:new Set()};
}
function navFiles(){
  const q=model.query.toLowerCase().trim();
  const pc=ui.offline||session.phase!=="paused"?null:model.byAddress(session.scene.pc);
  const matching=doc=>!q||doc.path.toLowerCase().includes(q);
  const bp=new Map();
  if(!ui.offline)for(const [key,on] of session.breaks){
    const f=key.split(":")[0]; if(on)bp.set(f,(bp.get(f)||0)+1);
  }
  function file(doc,level){
    if(!matching(doc))return "";
    return `<button data-nav="file" data-key="${doc.key}" class="nav-item ${ui.file===doc.key?"chosen":""}" style="--indent:${level}" title="${pxText("{0} · {1} 行可定位",escapeHTML(doc.path),doc.map.size)}">${fileIcon(doc.name)}<span>${escapeHTML(doc.name)}</span>
       ${bp.has(doc.key)?'<i class="bp"></i>':""}
       ${pc?.key===doc.key?'<b>PC</b>':doc.map.size?`<small class="${doc.lines?"":"missing"}">${doc.lines?doc.local?pxText("本地"):"DWARF":pxText("待关联")}</small>`:""}</button>`;
  }
  function directory(node,level=0){
    let html="";
    for(const item of [...node.folders.values()].sort((a,b)=>a.name.localeCompare(b.name))){
      const open=!!q||!model.folded.has(item.id);
      const children=open?directory(item,level+1):"";
      if(q&&!children)continue;
      html+=`<button class="nav-item nav-dir" style="--indent:${level}" data-nav="folder" data-key="${item.id}" aria-expanded="${open}">${icon(open?"ChevronDown":"ChevronRight",13)}${icon(open?"FolderOpen":"Folder",15)}<span>${escapeHTML(item.name)}</span><small>${item.count}</small></button>${children}`;
    }
    return html+node.files.filter(matching).map(d=>file(d,level)).join("");
  }
  if(model.treeTab==="symbols"){
    const list=activeTarget.image.symbols.filter(s=>!q||s.name.toLowerCase().includes(q)||hex(s.address).toLowerCase().includes(q));
    return list.slice(0,180).map(s=>`<button class="nav-item sym" data-nav="address" data-key="${s.address}" title="${escapeHTML(s.name)} · ${s.type} · ${s.size} B">
      ${icon(s.type==="FUNC"?"Box":"Binary",14,s.type==="FUNC"?"purple":"blue")}<span>${escapeHTML(s.name)}</span><small>${hex(s.address).slice(2)}</small></button>`).join("")+
      (list.length>180?`<p class="hint">${pxText("显示前 180 项，请缩小搜索范围。")}</p>`:list.length?"":`<p class="hint">${pxText("无匹配符号")}</p>`);
  }
  const tree=directory(model.tree);
  return tree||(!model.paths.size?`<p class="hint">${pxText("未发现 DWARF 文件映射，使用符号或地址浏览反汇编。")}</p>`:`<p class="hint">${pxText("没有匹配文件")}</p>`);
}
function navigatorView(){
  const f=activeTarget.image, symbols=model.treeTab==="symbols";
  const tabs=`<div class="nav-segments">
    <button data-nav="files" aria-pressed="${!symbols}">${pxText("文件")} <small>${model.paths.size}</small></button>
    <button data-nav="symbols" aria-pressed="${symbols}">${pxText("符号")} <small>${f.symbols.length}</small></button>
    <span class="spacer"></span>
    ${!symbols?`<button data-nav="collapse" title="${pxText("全部折叠或展开")}">${icon("ChevronsDownUp",15)}</button>`:""}
    </div>`;
  const body=`${tabs}<label class="nav-filter">${icon("Search",14)}<input id="nav-search" aria-label="${pxText("筛选文件或符号")}" value="${escapeHTML(model.query)}" placeholder="${symbols?pxText("搜索符号或地址"):pxText("搜索文件或目录")}"></label>
    <div class="nav-tree">${navFiles()}</div>
    ${activeTarget.custom&&model.paths.size?`<div class="add-sources">
    <button data-nav="directory">${pxText("{0} 关联源码目录",icon("FolderInput",14))}</button>
    <button data-nav="sources">${pxText("{0} 选择文件",icon("FileCode",14))}</button></div>`:""}`;
  return section("navigator",pxText("文件导航"),body,tool("image-info","FileBinary",pxText("ELF 信息"),"muted",15)+tool("pc","Crosshair",ui.offline?pxText("回到入口"):pxText("定位 PC"),"muted",15));
}
function mountNavigator(){
  const search=$("#nav-search");
  if(!search)return;
  search.oninput=()=>{
    model.query=search.value;
    $(".nav-tree").innerHTML=navFiles();$(".nav-tree").scrollTop=0;
  };
  const current=$(".nav-item.chosen");
  if(current){
    const box=$(".nav-tree");
    box.scrollTop=current.offsetTop-box.clientHeight/2;
  }
}
function openDocument(key){
  const doc=model.docs.get(key);
  if(activeTarget.custom&&model.paths.has(doc.path)&&ui.mode==="disassembly")ui.mode="split";
  const pc=!ui.offline&&session.phase==="paused"?model.byAddress(session.scene.pc):null;
  const row=pc?.key===key?pc.line:doc.map.keys().next().value??doc.start;
  locate(key,row);
}
function pickSources(key,directory=false){
  const input=$("#source-picker");
  const current=model;
  input.value="";input.multiple=!key;input.webkitdirectory=directory;
  input.onchange=async()=>{
    if(!input.files.length)return;
    const pairs=key?[[current.docs.get(key),input.files[0]]]:matchSources(current.paths.values(),input.files);
    let loaded=0;
    for(const [doc,f] of pairs){
      try{
        const text=await f.text();
        if(current!==model)return;
        if(text.includes("\u0000"))continue;
        doc.lines=text.split(/\r?\n/);doc.start=1;doc.local=f.name;loaded++;
      }catch{continue}
    }
    if(current!==model)return;
    if(loaded) {ui.mode="split";renderSide();renderEditor()}
    const pending=[...current.paths.values()].filter(d=>!d.local).length;
    toast(pxText("已关联 {0} 个文件{1}",loaded,pending?pxText(" · 还有 {0} 个未关联，可在对应文件内手动选择",pending):""));
  };
  input.click();
}
document.addEventListener("click",e=>{
  const target=e.target.closest("[data-nav]");if(!target)return;
  const {nav,key}=target.dataset;
  switch(nav){
    case "file":return openDocument(key);
    case "address":return navigateAddress(+key);
    case "files":case "symbols":model.treeTab=nav;model.query="";break;
    case "folder":if(model.query)model.query="";
      if(model.folded.has(+key))model.folded.delete(+key);else model.folded.add(+key);break;
    case "collapse":model.query="";model.folded=model.folded.size?new Set():new Set(model.folders.map(f=>f.id));break;
    case "sources":return pickSources(key);
    case "directory":return pickSources(null,true);
  }
  renderSide();
});
