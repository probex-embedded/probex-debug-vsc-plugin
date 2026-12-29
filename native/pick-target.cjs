// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {searchTargets,findTarget,targetModes}=require("./catalog.cjs");

// A common VS Code quick pick avoids sending the full catalog to a webview.
// Search vendor, chip, board/alias and core together, including bare parts.
function pickTarget(window,connected,signal){
  return new Promise(resolve=>{
    const picker=window.createQuickPick();
    picker.placeholder=pxText("输入芯片型号、开发板、厂商或内核");
    const recent=connected.map(b=>({id:b.board,name:b.name,chip:b.chip,vendor:b.vendor,cores:b.isa}));
    const update=query=>{
      const {rows,total}=query.trim()?searchTargets(query,80):{rows:recent,total:recent.length};
      picker.title=query.trim()?pxText("选择目标 · {0}",total>rows.length?pxText("前 {0} 项，共 {1} 项",rows.length,total):total+pxText(" 项")):
        pxText("可调试的目标 · 输入关键词搜索全部芯片和开发板");
      picker.items=rows.map(r=>{
        const modes=targetModes(findTarget(r.id));
        const available=[modes.attach && pxText("仅附加"),modes.ram && "RAM",modes.flash && "Flash"].filter(Boolean);
        return {label:r.name??r.chip,description:[r.name?r.chip:null,r.vendor,r.cores,available.join(" / ")||pxText("离线分析")].filter(Boolean).join(" · "),
          id:r.id,alwaysShow:true};
      });
    };
    let selection;
    const close=()=>picker.hide();
    signal.addEventListener("abort",close,{once:true});
    picker.onDidChangeValue(update);
    picker.onDidAccept(()=>{
      selection=picker.activeItems[0]?.id;
      if(selection)close();
    });
    picker.onDidHide(()=>{
      signal.removeEventListener("abort",close);
      picker.dispose();
      resolve(signal.aborted?undefined:findTarget(selection));
    });
    update("");
    picker.show();
  });
}
module.exports={pickTarget};
