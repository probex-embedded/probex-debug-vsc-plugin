// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Convert the Insight profiles to the same target/core format as other
// catalogs. Board wiring and XPI geometry never enter the ELF planner.
const boardMemory=require("../board-memory.json");
const {
  CHIP_DATABASE, catalog, targetProfile, regionsFor, ramPolicy,
  defaultXpiWindows, bankStaticLimit, SECTOR_SIZE
} = require("../insight-plan.cjs");

// A board selects the package, populated Flash and loader options together.
// Never infer the board from IDCODE, which can be shared across targets.
const targets = CHIP_DATABASE
  .filter(device => ["chip","board"].includes(device.category) && device.vendor === "HPMicro")
  .map(device => {
    const profile=targetProfile(device.id);
    const clockMHz=device.defaultClockHz/1e6;
    return {
      provider:"hpm",vendor:device.vendor,name:device.category==="board"?device.id.toUpperCase():undefined,board:device.id, chip:device.category==="board"?device.basePart:device.name, part:catalog[device.socId].part,
      idcode:profile.idcode, family:device.family, core:device.core, arch:device.arch,
      isa:device.core.split(" ")[0], extensions:device.riscvIsa.split("_").slice(1),
      cores:profile.cores.map(([hart])=>({id:"hart"+hart,label:"Hart "+hart,hart,machine:243,
        isa:device.core.split(" ")[0],driver:device.arch==="RISCV_RV32" && device.defaultTransport==="RiscvJtag"?"riscv-jtag":undefined,
        connection:{mode:"riscv",transport:"jtag",hart},attach:true,launch:hart===0})),
      harts:profile.cores.map(([hart])=>hart),clockMHz,
      clocks:[...new Set([clockMHz,10,5,2])].filter(v=>v<=clockMHz),
      launchHint:"下载从启动核 Hart 0 开始。其他核可使用仅附加。",
      transport:device.defaultTransport, flashBase:device.flashBase,
      flashSizeKB:device.flashSizeKB, cjtag:!!device.cjtag
    };
  });

function memory(device,{hart}){
  const id = device.board;
  const { loader, xpiBanks = [] } = targetProfile(id);
  const enabled = defaultXpiWindows(xpiBanks);
  // Insight describes on-chip RAM. External memory belongs to the assembled
  // board. Its populated capacity may vary even with the same chip and hart.
  const external=boardMemory[id];
  if(external && external.chip!==device.chip)throw Error(id+" 板载内存配置与芯片型号不符");
  const memoryMap=[
    ...regionsFor(id).map(({name,start,end,uncached})=>({
      name,start,end,uncached,type:"ram",bus:ramPolicy(id,start,end-start,hart)?.bus
    })),
    ...(external?[{name:external.name,start:Number(external.start),end:Number(external.end),
      type:"ram",external:true,uncached:false,bus:Number(external.start)}]:[]),
    ...xpiBanks.filter(bank=>enabled==="both" || enabled===bank.name).map(bank=>({
      name:bank.name,start:bank.flashBase,end:bank.flashBase+bankStaticLimit(id,bank),
      type:"flash",loader,sectorSize:SECTOR_SIZE
    }))
  ].sort((a,b)=>a.start-b.start);
  return {hart,memoryMap,xpiBanks:xpiBanks.map(bank=>({...bank}))};
}

const boards=targets.filter(t=>t.name);
const byId=new Map(targets.map(t=>[t.board,t]));
module.exports={boards,memory,entries:()=>targets,describe:id=>byId.get(id)};

