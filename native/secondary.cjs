// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const fs=require("node:fs/promises");
const {findTarget,chooseCore}=require("./catalog.cjs");
const {hardwareImage}=require("./targets.cjs");
const {vectorTable}=require("./cortex-load.cjs");
const {splitPayload}=require("./memory-map.cjs");
const init=require("./init-script.cjs");

// Only Launch owns image writes and startup. Attaching (or selecting a
// previously stopped peer) never executes a sequence.
async function prepare(target,configs){
  const device=findTarget(target.board),ports=new Set([target.connection.ap]);
  const result=[];
  for(const config of configs){
    const core=chooseCore(device,config.coreId);
    if(target.driver!=="cortex-swd" || !core.attach || ports.has(core.ap))
      throw pxText.error("为 {0} 选择独立的 SWD 处理器",config.coreId);
    ports.add(core.ap);
    const image=hardwareImage(config.elf,target.board,core.id,"launch");
    const payload=splitPayload(image.plan,image.loadSegments);
    if(payload.flash.length)throw pxText.error("请先单独烧录非易失存储器中的程序，再附加副核");
    const vector=vectorTable(image.plan,image.loadSegments,image.monitor.sections).vtor;
    const pack=config.cmsisPack??target.plan.dfp;
    const peer={coreId:core.id,ap:core.ap,processor:core.processor,vector,pack,
      attach:config.attach!==false,sourceFileMap:config.sourceFileMap,elf:image.elfPath,headers:image.monitor.programHeaders,ram:payload.ram};
    for(const key of ["prepareScript","startScript","stopScript"]){
      if(!config[key])continue;
      const script=(await fs.readFile(config[key],"utf8")).replace(/\$vector\b/g,"0x"+vector.toString(16));
      peer[key]=init.prepare(script,key);
      if(/^(halt|reset)$/im.test(peer[key]))throw pxText.error("{0} 不能复位或暂停主核",key);
    }
    if(!peer.startScript && !(pack && core.processor))throw pxText.error("请为 {0} 指定 CMSIS-Pack 或 startScript",core.id);
    result.push(peer);
  }
  return result;
}
async function start(board){
  board.startedPeers=[];
  for(const peer of board.target.secondaryCores){
    if(peer.prepareScript)await init.run(board,"prepareScript",peer.prepareScript);
    board.startedPeers.push(peer);
    if(peer.startScript)await init.run(board,"startScript",peer.startScript);
    else await board.client.call("session_manage",{action:"start_secondary",ap:peer.ap,
      processor:peer.processor,dfp:peer.pack,vector:peer.vector});
  }
}
async function stop(board){
  for(const peer of [...board.startedPeers].reverse()){
    if(peer.stopScript)await init.run(board,"stopScript",peer.stopScript);
    else await board.client.haltPeer(peer.ap);
  }
  board.startedPeers=[];
}
module.exports={prepare,start,stop};
