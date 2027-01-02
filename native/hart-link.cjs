// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {ProbeLink}=require("./swd-link.cjs");
const {text:pxText}=require("../prototype/i18n.js");

function canShareHart(a,b){
  return a?.driver==="riscv-jtag" && b?.driver===a.driver && b.request==="attach" &&
    a.connection.mode==="riscv" && b.connection.mode===a.connection.mode &&
    a.connection.transport===b.connection.transport && a.clock===b.clock &&
    a.probe.address===b.probe.address && a.board===b.board && a.plan.chip===b.plan.chip &&
    a.connection.hart!==b.connection.hart && a.plan.harts?.includes(b.connection.hart);
}

// One MCP session owns the debug module. SELECT_HART and the command using
// that selection must stay together even when two DAP queues run concurrently.
class HartLink extends ProbeLink {
  port(target){
    const {hart}=target.connection,link=this,{client}=link;
    if(this.ports.size && (!this.session || client.closed ||
       ![...this.ports.values()].every(t=>canShareHart(t,target))))
      throw pxText.error("请在同一探针、设备和时钟下附加到另一个核");
    this.ports.set(hart,target);
    const port={
      child:client.child,
      get closed(){return client.closed},
      onDisconnect:fn=>client.onDisconnect?.(fn),
      init:()=>link.initialized??=client.init(),
      async call(name,args={},onProgress){
        // Both callbacks can issue more requests through this port.
        if(name==="breakpoints" && ["set_bp","set_wp"].includes(args.action))
          await port.beforePoint?.();
        for(const peer of link.channels.values()){
          if(!peer.scopeOwner || peer===port && (
              name==="periodic_dump" && (args.scope_stream || args.scope_stop) ||
              name==="rtt" && args.action==="write" && args.scope_write && peer.scopeOwner.window?.slots))continue;
          const error=await peer.scopeOwner.drainScope();
          if(error)throw error;
        }
        return link.serialize(async()=>{
          if(link.ports.get(hart)!==target)throw pxText.error("调试会话已结束或配置已完成");
          if(name==="session_open"){
            if(!link.session){
              link.session=await client.call(name,{...args,harts:target.plan.harts});
              link.deferred=!!args.defer_discovery;
              link.selected=hart;
            }
            return link.session;
          }
          if(name==="session_manage" && args.action==="complete_attach"){
            if(link.deferred){
              const info=await client.call(name,args);
              link.session.interface=info.interface;
              link.deferred=false;
            }
            return link.session;
          }
          if(link.selected!==hart){
            link.selected=undefined;
            const result=await client.call("session_manage",{action:"select_hart",hart});
            if(result.selected_hart!==hart)throw pxText.error("无法确认 Hart {0} 状态",hart);
            link.selected=hart;
          }
          const result=await client.call(name,args,onProgress);
          if(name==="breakpoints" && result.trigger_receipts)await port.saveTriggers?.(result.trigger_receipts);
          return result;
        });
      },
      release:()=>link.serialize(async()=>{
        if(link.ports.get(hart)!==target)return;
        link.ports.delete(hart);
        link.channels.delete(hart);
        if(link.ports.size)return;
        try{
          if(link.session && !client.closed)await client.call("session_manage",{action:"close"});
        }finally{client.close()}
      })
    };
    this.channels.set(hart,port);
    return port;
  }
  channels=new Map();
}
module.exports={HartLink,canShareHart};
