// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");

// The driver owns the probe protocol, not target discovery or ELF decoding.
// Loading the catalog must not start a runtime process.
const {regionAt}=require("./memory-map.cjs");
const drivers=new Map([
  ["cortex-swd",{
    machine:40,connectUnderReset:core=>!core.connection?.apv2,
    flashRegions:map=>map.flashBanks.filter(bank=>bank.loader && bank.sectors?.length),
    resetStage:plan=>plan.entryLoad?.type,
    launchLayout:(...args)=>require("./cortex-load.cjs").layout(...args),
    create:(target,link)=>new (require("./cortex-swd.cjs").CortexBoard)(target,undefined,link)
  }],
  ["riscv-jtag",{
    machine:243,
    flashRegions:map=>map.memoryMap.filter(bank=>bank.type==="flash" && bank.loader && bank.sectorSize),
    // Do not invalidate an external controller needed by a RAM-loaded image.
    // Flash programming resets before any direct RAM ranges are written.
    resetStage({ranges,ramRanges}){
      if(ranges.some(r=>r.type==="flash"))return "flash";
      return ranges.length && ranges.every(r=>r.type==="ram" &&
        !regionAt(ramRanges,r.start)?.external)?"ram":undefined;
    },
    create:(target,link)=>new (require("./hardware.cjs").Board)(target,undefined,link)
  }]
]);
function capabilities(core){
  const driver=drivers.get(core.driver);
  const supported=driver && driver.machine===core.machine;
  return {attach:!!(supported && core.attach),launch:!!(supported && core.launch)};
}
// Catalog facts only. Probe slots, timing and current CPU state stay unknown
// until an operation supplies them. Never interrogate a target for a menu.
function operations(core,map){
  const {attach,launch}=capabilities(core);
  const driver=drivers.get(core.driver);
  const ram=launch && map.memoryMap.some(bank=>bank.type==="ram");
  const flash=launch?driver.flashRegions(map).map(b=>({name:b.name,start:b.start,end:b.end})):[];
  return {attach,launch:ram||flash.length>0,ram,flash,connectUnderReset:launch && supportsResetConnect(core)};
}
function resetStage(core,plan){
  return drivers.get(core.driver)?.resetStage?.(plan);
}
function supportsResetConnect(core){
  return !!drivers.get(core?.driver)?.connectUnderReset?.(core);
}
function checkLaunchLayout(plan,segments,sections){
  if(!plan.capabilities.launch)return;
  const core=plan.cores.find(c=>c.id===plan.coreId);
  drivers.get(core.driver)?.launchLayout?.(plan,segments,sections);
}
function createBoard(target,link){
  const driver=drivers.get(target.driver);
  if(!driver || driver.machine!==target.image.machine || !target.plan.capabilities?.[target.request])
    throw Error(pxText("该目标尚未接入所选调试方式"));
  return driver.create(target,link);
}
module.exports={operations,capabilities,createBoard,resetStage,checkLaunchLayout,supportsResetConnect};
