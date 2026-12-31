// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {registerState}=require("../native/register-state.cjs");
const {contributes}=require("../package.json");

test("secondary sidebar has separate registers above chat and debug notes",()=>{
  const right=contributes.viewsContainers.secondarySidebar.find(view=>view.id==="probex-assistant");
  const views=contributes.views[right.id];
  assert.deepEqual(views.map(view=>view.id),["probex.registers","probex.assistant"]);
  assert.match(views[0].when,/probex.hasCpu \|\| probex.lastCpu/);
  assert.doesNotMatch(contributes.views.debug.find(v=>v.id==="probex.peripheralRegisters").when,/lastCpu/);
  assert.doesNotMatch(views[1].when,/probex.hasCpu/);
});
test("only register values from the same CPU stop are passed to the right sidebar",()=>{
  const target={hardware:true,core:"Cortex-M",access:"AP 0",image:{machine:40}};
  const session={phase:"paused",generation:12,stop:4,
    scene:{registers:{r0:7,sp:8,pc:42},variables:{r0:100},frames:[{}]},
    previous:{stop_id:3,registers:{r0:4,sp:8,pc:40},variables:{r0:99}}};
  const packet=()=>registerState({session,target});
  assert.equal(packet().target.image.machine,40);
  assert.deepEqual(packet().reading.registers,session.scene.registers);
  assert.equal(packet().previous.registers.r0,4);
  assert.equal(packet().previous.session,12);
  assert(!/variables|frames/.test(JSON.stringify(packet())));
  session.phase="running";
  assert.equal(packet().current.running,true);
  assert.equal(packet().current.registers,undefined);
  assert.equal(packet().reading.stop,4);
  session.phase="attached";
  assert.equal(packet().reading,undefined);
  assert.equal(packet().previous,undefined);
  session.phase="detached";
  assert.deepEqual(packet(),{type:"end"});
});

test("bottom details show only changed CPU registers, aligned fields and prior bits",()=>{
  const {compare}=require("../native/register-details.js");
  const adapter={target:{hardware:true,image:{machine:243}},session:{generation:4,stop:8,phase:"paused",
    scene:{registers:{mstatus:0x80001808,x2:4096,x3:9},variables:{mstatus:0}},
    previous:{stop_id:7,registers:{mstatus:0x800,x2:4096}}}};
  const packet=registerState(adapter);
  const rows=compare(packet,"mstatus");
  assert.deepEqual(rows.changes,["mstatus"]);
  assert.equal(rows.delta,0x80001008);
  assert.deepEqual(rows.bits.filter(bit=>bit.changed).map(bit=>bit.bit),[31,12,3]);
  assert.deepEqual(rows.fields.filter(f=>f.changed).map(f=>[f.name,f.old,f.value]),
    [["SD",0,1],["MPP",1,3],["MIE",0,1]]);
  assert.equal(compare(packet,"x3").old,undefined);
  assert.equal(compare(packet,"x2").delta,0);
  packet.previous.session=3;
  assert.equal(compare(packet,"mstatus").delta,undefined);
  assert.deepEqual(compare(packet).changes,[]);
  packet.current.stop++;
  assert.equal(compare(packet),undefined);
});
test("Cortex-M status fields are selected from the CPU bank, with no RISC-V CSR labels",()=>{
  const {compare}=require("../native/register-details.js");
  const packet=registerState({target:{hardware:true,image:{machine:40}},session:{
    generation:3,stop:1,phase:"paused",scene:{registers:{xpsr:0x4100000f}}}});
  const view=compare(packet,"xpsr");
  assert.deepEqual(view.fields.filter(f=>f.value).map(f=>[f.name,f.value]),[["Z",1],["T",1],["IPSR",15]]);
  assert.equal(view.bits.length,32);
  assert.equal(view.delta,undefined);
});
