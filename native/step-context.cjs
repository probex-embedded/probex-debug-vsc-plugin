// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {resolveKernel,taskRam}=require("./rtos-kernels.cjs");

// Called only at an actual stop. No task list, stack walk or polling during
// attach. The identity is the task control block, never its displayed name.
function taskContext(target,context=resolveKernel(target)){
  if(!context.step)return;
  const {pointer,scheduler,label}=context.step;
  return async (board,starting)=>{
    // Some kernels publish a prospective task before scheduling begins.
    if(starting && scheduler && !await board.cpuWord(scheduler))return;
    const address=await board.cpuWord(pointer);
    if(taskRam(target.plan,address))return address;
    if(!starting || scheduler || address)throw Error((label?label+" · ":"")+pxText("无法确定当前任务，单步已暂停"));
  };
}
module.exports={taskContext};
