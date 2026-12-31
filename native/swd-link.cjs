// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");

function canShareSwd(a,b){
  return (a?.request==="attach" || a?.request==="launch") && b?.request==="attach" &&
    a.driver==="cortex-swd" && b.driver===a.driver &&
    ["arm_swd","arm_jtag"].includes(a.connection?.mode) && b.connection?.mode===a.connection.mode &&
    a.probe.address===b.probe.address && a.clock===b.clock &&
    (a.board===b.board || !!a.plan.dfp && a.plan.dfp===b.plan.dfp) && a.plan.chip===b.plan.chip && a.coreId!==b.coreId &&
    Number.isInteger(b.connection.ap) && b.connection.ap!==a.connection.ap;
}

// A physical ProbeX runtime session has one SWD clock and a default AP.
// The default belongs to the first opener only. Every operation on an
// attached port must address its own AP, including RTT and periodic reads.
class ProbeLink {
  constructor(client){
    this.client=client;
    this.ports=new Map();
    this.tail=Promise.resolve();
  }
  serialize(fn){
    const result=this.tail.then(fn);
    this.tail=result.catch(()=>{});
    return result;
  }
}
class SwdLink extends ProbeLink {
  port(target){
    const ap=target.connection.ap,link=this,client=this.client;
    if(this.ports.size && (!this.session || client.closed ||
        ![...this.ports.values()].every(t=>canShareSwd(t,target))))
      throw pxText.error("请在同一探针、设备和时钟下附加到另一个核");
    this.ports.set(ap,target);
    const requests=client.requests && Object.create(null);
    const count=(name,args)=>{
      if(!requests)return;
      const key=[name,args?.action].filter(Boolean).join(".");
      requests[key]=(requests[key]??0)+1;
    };
    const check=()=>{
      if(client.closed)throw client.closed;
      if(link.ports.get(ap)!==target)throw pxText.error("调试会话已结束或配置已完成");
    };
    return {
      requests,
      get closed(){return client.closed},
      onDisconnect:fn=>client.onDisconnect?.(fn),
      open:()=>link.serialize(async()=>{
        check();
        if(link.session)return link.session;
        await client.init();
        count("session_open");
        const {mode,bypass_ir_bits}=target.connection;
        const session=await client.call("session_open",{probe:target.probe.address,mode,
          ...(mode==="arm_jtag" && {bypass_ir_bits}),
          ...(target.request==="launch" && target.connection.dfpLaunch && {
            dfp_launch:true,processor:target.plan.processor,dfp:target.plan.dfp,
            vendor:target.plan.dfp?undefined:target.plan.vendor}),
          ...(target.connection.apv2 && target.plan.dfp && {dfp:target.plan.dfp,processor:target.plan.processor}),
          ap,board:target.plan.chip,clock_hz:target.clock*1e6});
        link.opened=true;
        const s=session.opened;
        if(s?.probe!==target.probe.address || s.arm_ap!==ap || s.arch!==mode ||
           (mode==="arm_jtag"?!session.idcode:session.swd_ack!==1))
          throw pxText.error("探针返回的调试接口与所选目标不一致");
        return link.session=session;
      }),
      call:(name,args={},onProgress)=>link.serialize(()=>{
        check();
        if(name==="session_manage" && args.action==="start_secondary"){
          if(target.request!=="launch" || !target.secondaryCores?.some(p=>p.ap===args.ap &&
             p.processor===args.processor && p.vector===args.vector && p.pack===args.dfp))
            throw pxText.error("目标核与 SWD 访问端口不一致");
          count(name,args);
          return client.call(name,args);
        }
        const items=args.reads??(args.mode==="arm_dap"?args.ops:undefined);
        if((args.ap!=null && args.ap!==ap) || items?.some(r=>r.ap!==ap))
          throw pxText.error("目标核与 SWD 访问端口不一致");
        if(name==="rtt" || name==="periodic_dump")args={...args,ap};
        count(name,args);
        return client.call(name,args,onProgress);
      }),
      haltPeer:peer=>link.serialize(async()=>{
        check();
        if(target.request!=="launch" || !target.secondaryCores?.some(p=>p.ap===peer))
          throw pxText.error("目标核与 SWD 访问端口不一致");
        const {result}=await client.call("core_control",{action:"halt",ap:peer});
        if(result?.observation?.state!=="halted")throw pxText.error("未在复位后捕获处理器");
      }),
      release:()=>link.serialize(async()=>{
        if(link.ports.get(ap)!==target)return;
        link.ports.delete(ap);
        if(link.ports.size)return;
        try{
          if(link.opened && !client.closed){
            count("session_manage",{action:"close"});
            await client.call("session_manage",{action:"close"});
          }
        }finally{
          link.session=undefined;
          client.close();
        }
      })
    };
  }
}
module.exports={ProbeLink,SwdLink,canShareSwd};
