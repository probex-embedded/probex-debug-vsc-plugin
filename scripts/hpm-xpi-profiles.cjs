// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// A board keeps its backend NOR geometry. Bare parts carry the exact
// controller and option words chosen by the extension's target provider.
const hpm=require("../native/providers/hpm.cjs");
const assert=require("node:assert/strict");

// Hart 0 ILM system aliases from HPM SDK soc/*/*/hpm_misc.h.
// HPM5100 uses the existing, qualified direct SBA window at zero.
// Never infer another hart's address from these values.
const systemBase=new Map([
  ["HPM5100",0],["HPM5300",0x01040000],["HPM5E00",0x011c0000],
  ["HPM6200",0x01040000],["HPM6300",0x01040000],["HPM6700/6400",0x01000000],
  ["HPM6800",0x01180000],["HPM6E00",0x01180000],["HPM6P00",0x011c0000]
]);

function profiles(){
  const result={};
  for(const device of hpm.entries()){
    const id=device.backendBoard??device.board;
    const {memoryMap,xpiBanks}=hpm.memory(device,{hart:0});
    const ilm=memoryMap.find(r=>r.type==="ram" && r.name==="ILM" && r.start===0 && r.uncached);
    const profile={ilm:ilm?.end??0,sba:systemBase.get(device.family),banks:[]};
    if(id.startsWith("chip-")){
      for(const r of memoryMap.filter(r=>r.type==="flash" && r.loader==="xpi-v1")){
        const bank=xpiBanks.find(b=>b.name===r.name && b.flashBase===r.start);
        assert(bank && r.end>r.start && r.end-r.start<=bank.length,id);
        profile.banks.push({name:r.name,length:r.end-r.start,config:{
          flash_base:r.start,controller_base:bank.controllerBase,
          configuration_header:bank.header,option0:bank.opt0,option1:bank.opt1
        }});
      }
      assert(profile.banks.length && profile.banks[0].name==="xpi0",id);
    }
    if(result[id])assert.deepEqual(profile,result[id],id);
    result[id]=profile;
  }
  return result;
}
if(require.main===module)process.stdout.write(JSON.stringify(profiles()));
module.exports=profiles;
