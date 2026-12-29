// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {runTargetInitScript}=require("./insight-io.cjs");
const {text:pxText}=require("../prototype/i18n.js");
const {write}=require("./edits.cjs");
const counts=new Map(Object.entries({read32:1,write32:2,setbits32:2,clearbits32:2,delay:1,halt:0,reset:0}));

// Validate operands before any target I/O. Insight's interactive runner
// accepts partial integers and can continue after an unknown command.
function prepare(script,key="initScript"){
  const lines=script.replace(/^\uFEFF/,"").split(/\r?\n/).map(line=>line.replace(/(?:#|\/\/).*$/,"").trim());
  for(const [i,line] of lines.entries()){
    if(!line)continue;
    const [cmd,...args]=line.toLowerCase().split(/\s+/);
    if(counts.get(cmd)!==args.length || args.some(v=>!/^(0x[\da-f]+|\d+)$/.test(v) || Number(v)>0xffffffff) ||
       (cmd.endsWith("32") && Number(args[0])%4))throw pxText.error("{0}:{1} 指令或参数无效 · {2}",key,i+1,line);
  }
  return lines.join("\n");
}
async function run(board,key="initScript",script=board.target[key]){
  const {target}=board;
  if(target.request!=="launch" || !script)return;
  const region=address=>target.plan.memoryMap.find(r=>r.start<=address && address+4<=r.end);
  const results=await runTargetInitScript(script,{
    halt:()=>board.control("halt"),reset:()=>board.resetAndHalt(),
    async read32(address){
      if(region(address)?.type!=="ram")return board.readPeripheral(address,4);
      const data=await (board.cpuBytes?board.cpuBytes(address,4):board.read(address,4));
      return data.readUInt32LE();
    },
    write32(address,value){
      const type=region(address)?.type;
      if(type==="flash")throw pxText.error("写入 Flash 请使用烧录算法");
      const data=Buffer.alloc(4);
      data.writeUInt32LE(value);
      return write({target,board},address,data,type!=="ram");
    }
  });
  const failure=results.find(r=>!r.ok);
  if(failure)throw Error(key+":"+failure.lineNo+" "+failure.command+" — "+failure.output);
  (target.initResults??=[]).push(...results.map(r=>({...r,key})));
}
module.exports={prepare,run};
