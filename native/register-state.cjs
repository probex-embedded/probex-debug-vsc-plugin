// SPDX-License-Identifier: BSD-3-Clause
"use strict";

// The sidebar is a projection of the adapter's last stop. No adapter action,
// Watch data, target memory, chat records or peripheral reads belong here.
function registerState(adapter) {
  const {target,session}=adapter;
  const {generation,phase,stop}=session;
  if(target.local || !["paused","running","attached"].includes(phase))return {type:"end"};
  const sample=target.hardware?session:adapter.cpuSample;
  if(!sample)return {type:"end"};
  const {scene,previous}=sample;
  const current={session:generation,identity:session.identity,running:phase!=="paused",stop};
  const packet={type:"cpu",current,target:{
    core:target.core,access:target.access,image:{machine:target.image.machine},simulated:!target.hardware
  }};
  if(phase==="attached" || !stop || !scene?.registers)return packet;
  if(scene.selectedTask!=null && phase==="paused"){
    const frame=scene.savedStack?.[scene.selectedFrame];
    current.identity=JSON.stringify([session.identity,scene.selectedTask,scene.selectedFrameId]);
    if(scene.selectedRegisters)packet.reading={session:generation,stop,registers:scene.selectedRegisters,location:frame?.function};
    return packet;
  }
  packet.reading={session:generation,stop,registers:scene.registers,csr:scene.csr,location:scene.function};
  if(previous?.registers && previous.stop_id<stop){
    packet.previous={session:generation,stop:previous.stop_id,registers:previous.registers,csr:previous.csr};
  }
  return packet;
}
module.exports={registerState};
