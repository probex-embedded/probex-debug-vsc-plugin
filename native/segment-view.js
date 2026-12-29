// SPDX-License-Identifier: BSD-3-Clause
"use strict";
var pxText=typeof module==="object" && module.exports?require("../prototype/i18n.js").text:globalThis.pxText;

// Two views of the same local plan. In the memory panel an address button
// fills the input only. Opening or exploring the map never reads the target.
const SegmentView=(()=>{
  const addr=n=>"0x"+n.toString(16).toUpperCase().padStart(8,"0");
  const size=n=>n.toLocaleString()+" B";
  const capacity=n=>n%1048576===0?n/1048576+" MiB":n%1024===0?n/1024+" KiB":size(n);
  const esc=s=>String(s).replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"})[c]);
  const label=r=>r.type==="flash" && /^flash\d+$/i.test(r.name)?"Flash "+r.name.slice(5):
    (r.type==="flash"?"Flash":r.type==="ram"?"RAM":"ROM")+" · "+r.name.toUpperCase();
  function summary(plan){
    const used=new Map();
    for(const r of plan.ranges)used.set(r.region,(used.get(r.region)??0)+r.end-r.start);
    return plan.memoryMap.filter(r=>used.has(r.name)).map(r=>
      '<span>'+esc(label(r))+' <code>'+size(used.get(r.name))+'</code></span>').join("");
  }
  function contains(start,length,value){return start!=null && value>=start && value<start+length}
  function locate(plan,value){
    if(!Number.isInteger(value))return;
    const region=plan.memoryMap.find(r=>r.start<=value && value<r.end);
    if(!region)return;
    const offsets=[];
    for(const p of plan.placements){
      if(contains(p.run,p.bytes,value))offsets.push({index:p.index,run:value,load:p.load==null?null:p.load+(value-p.run)});
      else if(contains(p.load,p.bytes,value))offsets.push({index:p.index,run:p.run+(value-p.load),load:value});
    }
    return {region,offsets};
  }
  // Stay in the chosen bank, including the last short page. The viewer
  // highlights the requested byte even if its window has to start earlier.
  function page(plan,address,length,delta=0){
    if(!Number.isInteger(address) || !Number.isInteger(length) || length<1)return;
    const region=plan.memoryMap.find(r=>r.start<=address && address<r.end);
    if(!region || region.end-region.start<length)return;
    const start=Math.max(region.start,Math.min(address+delta*length,region.end-length));
    if(delta && start===address)return;
    return {start,selection:delta?start:address};
  }
  // Use the symbol's own width when possible. A short final page can
  // move the first byte back, leaving the selected byte inside a word.
  function cellFormat({start,selection},length,{size,scalarType}={},fallback=4){
    const offset=selection-start;
    const format=scalarType==="f32"?"f32":[1,2,4].includes(size)?size:fallback;
    const width=format==="f32"?4:format;
    return offset%width || offset+width>length?1:format;
  }
  function table(plan,interactive=false,value){
    const cell=(n,name)=>{
      const text=addr(n);
      const node=interactive?`<button type="button" class="link" data-action="ram-fill" data-value="${n}" title="${pxText("填入地址 {0}",text)}">${text}</button>`:
        '<code>'+text+'</code>';
      return node+(name?' <small>'+esc(name.toUpperCase())+'</small>':"");
    };
    const located=locate(plan,value);
    const focus=located?'<div class="map-focus">'+esc(label(located.region))+' · '+addr(value)+located.offsets.map(p=>
      `<span>${pxText("段 {0} · {1}",p.index,p.load==null?pxText("无文件数据"):p.load===p.run?pxText("装载与运行地址相同"):
        p.run===value?pxText("装载于 {0}",cell(p.load)):pxText("运行于 {0}",cell(p.run)))}</span>`).join("")+'</div>':"";
    const segments=(plan.placements??[]).map(p=>{
      const hit=contains(p.run,p.bytes,value)||contains(p.load,p.bytes,value);
      return '<tr'+(hit?' class="mapped"':'')+'><td>'+p.index+'</td><td>'+
        (p.load==null?`<small>${pxText("无文件数据")}</small>`:cell(p.load,p.region))+'</td><td>'+
        cell(p.run,p.runRegion)+'</td><td>'+size(p.bytes)+'</td></tr>';
    }).join("");
    const regions=plan.memoryMap.map(r=>'<tr'+(located?.region===r?' class="mapped"':'')+'><td colspan="2">'+
      esc(label(r))+'</td><td>'+cell(r.start)+' – <code>'+addr(r.end-1)+'</code></td><td title="'+size(r.end-r.start)+'">'+capacity(r.end-r.start)+'</td></tr>').join("");
    const header=segments?`<thead><tr><th>${pxText("段")}</th><th>${pxText("装载地址 (LMA)")}</th><th>${pxText("运行地址 (VMA)")}</th><th>${pxText("长度")}</th></tr></thead><tbody>${segments}</tbody>`:"";
    return focus+'<div class="segment-table"><table>'+header+
      `<thead><tr><th colspan="2">${pxText("目标内存映射")}</th><th>${pxText("地址范围")}</th><th>${pxText("容量")}</th></tr></thead><tbody>`+regions+'</tbody></table></div>';
  }
  return {label,size,summary,locate,page,cellFormat,table};
})();
if(typeof module!=="undefined")module.exports=SegmentView;

