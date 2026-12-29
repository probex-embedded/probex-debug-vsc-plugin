// SPDX-License-Identifier: BSD-3-Clause
"use strict";

// Keep the symbol itself intact for breakpoint resolution, expression scope
// and snapshots. Presentation uses the level from the full unwind, even if
// the client has requested a single page of frames.
function frameLabel(frame,level){
  const name=frame.function;
  const irq=frame.interrupt==null?"":"IRQ "+frame.interrupt+" · ";
  const params=(frame.locals??[]).filter(v=>v.parameter);
  const args=params.slice(0,3).map(v=>v.name+"="+(v.unavailable?"?":v.value));
  if(params.length>args.length)args.push("…");
  const hasSignature=name.includes("(");
  const suffix=hasSignature?(args.length?" · "+args.join(", "):""):
    /^0x[0-9a-f]+$/i.test(name)?"":"("+args.join(", ")+")";
  return "#"+level+" "+irq+name+suffix;
}

// Frame IDs belong to one stop in one debug session. Recursive calls can
// share a PC, so always follow VS Code's exact DAP selection.
function activeFrame(session,adapter,item){
  if(!session || item?.session?.id!==session.id || !adapter?.target.hardware ||
     adapter.session.phase!=="paused" || !Number.isInteger(item.frameId))return;
  return adapter.debugInfo?.frameById?.get(item.frameId)??adapter.debugInfo?.frames.find(f=>f.id===item.frameId);
}
function selectFrame(current,frame){
  const scene=current.session.scene;
  scene.selectedFrameId=frame.id;
  scene.selectedFrame=frame.level;
  scene.selectedTask=frame.task;
  scene.selectedRegisters=frame.savedRegisters;
  scene.savedStack=frame.task==null?undefined:current.debugInfo.saved.get(frame.task)?.map(f=>f.summary);
}
module.exports={frameLabel,activeFrame,selectFrame};

