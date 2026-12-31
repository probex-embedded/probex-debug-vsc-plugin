// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const assert=require("node:assert/strict");
const {searchTargets,boardMemoryMap}=require("../native/catalog.cjs");
const {debugLinks}=require("../native/devices.cjs");
const parts=(family,count)=>{
  const {total,rows}=searchTargets(family,100);
  assert.equal(total,count);
  return rows.map(({id})=>boardMemoryMap(id));
};
for(const t of parts("HPM6E8Y",3)){
  assert.equal(t.backendBoard,"hpm6e8y");
  assert.deepEqual(t.harts,[0,1]);
  assert.equal(t.xpiBanks[0].length,0x400000);
  assert.equal(t.memoryMap.find(r=>r.type==="flash").end,0x80400000);
  assert.equal(boardMemoryMap(t.board,1).capabilities.launch,false);
}
for(const t of parts("GD32VW553",10)){
  assert.equal(t.idcode,0x10307a6d);
  assert.equal(t.backendBoard,t.name??t.part);
  assert.deepEqual(debugLinks(t,t.cores[0]).map(l=>l.id),["jtag","cjtag"]);
  assert.equal(t.memoryMap[0].end,/IQ/.test(t.part)?0x08200000:0x08400000);
  assert.equal(t.ramRanges.at(-1).end,0x20050000);
}
for(const t of parts("GD32F503",40)){
  const [bank]=t.flashBanks;
  const size={C:256,E:512,G:1024}[t.chip[9]];
  assert.equal(bank.loader,"ProbeX-GD32F503.FLM");
  assert.equal(bank.end,0x08000000+size*1024);
  assert.deepEqual(bank.sectors.filter(([offset])=>offset<size*1024),
    size===1024?[[0,2048],[524288,4096]]:[[0,2048]]);
}
async function checkProgram(plan){
  const {Board}=require("../native/hardware.cjs");
  const board=Object.create(Board.prototype),start=plan.flashBase;
  board.target={board:plan.board,request:"launch",plan:{...plan,ranges:[{type:"flash",start,end:start+1}]}};
  const calls=[];
  board.read=async()=>Buffer.alloc(4096,255);
  board.resetAndHalt=async()=>calls.push("reset");
  board.client={async call(tool,args){
    assert.equal(tool,"flash");
    calls.push(args.action);
    if(args.action==="configure_manifest"){
      assert.deepEqual(JSON.parse(args.manifest),{gd32vw553_code_flash:plan.part});
      return {};
    }
    assert.equal(args.board,plan.backendBoard);
    if(args.action==="geometry")return {geometry:{sector_size:4096,total_size:plan.flashSizeKB*1024}};
    assert.ok(args.verify && args.erase);
    const bytes=Buffer.from(args.data_base64,"base64");
    assert.equal(bytes[0],0);
    assert.ok(bytes.subarray(1).equals(Buffer.alloc(4095,255)));
    return {base_addr:start,programmed_bytes:4096,verify:true,verify_report:{total_bytes:4096,mismatches:[]}};
  }};
  await board.loadFlash([{address:start,data:Buffer.of(0)}]);
  assert.deepEqual(calls,["configure_manifest","geometry","program","reset"]);
}
Promise.all(parts("GD32VW553",10).map(checkProgram)).then(()=>{
  console.log("Verified 53 backend targets and aliases, including 10 simulated GD32VW553 downloads.");
});
