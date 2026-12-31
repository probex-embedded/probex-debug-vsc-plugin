// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");

// Count each byte once for comparison and once for programming or skipping.
// Reserve the last percent for reset and the final acknowledgement.
function withFlashProgress(target,ranges,task){
  if(!target.withFlashProgress || !ranges.length)return task();
  const total=2*ranges.reduce((sum,r)=>sum+r.end-r.start,0);
  return target.withFlashProgress(async progress=>{
    let done=0,last=0,stage;
    function report(label,partial=0){
      const percent=Math.max(last,Math.floor(99*(done+partial)/total));
      if(stage===label && last===percent)return;
      progress.report({message:percent+"% · "+label,increment:percent-last});
      stage=label;
      last=percent;
    }
    report(pxText("准备烧写"));
    await task({
      compare(){report(pxText("读取并比对"))},
      advance(bytes){done+=bytes;report(stage)},
      program(bytes){
        const label=pxText("擦除、写入并校验");
        report(label);
        return fraction=>report(label,bytes*fraction);
      },
      reset(){report(pxText("复位并停机"))}
    });
    const {changed,skipped}=target.flash;
    progress.report({message:"100% · "+pxText("已写入 {0} 个扇区，跳过 {1} 个",changed.length,skipped.length),increment:100-last});
  });
}
module.exports={withFlashProgress};
