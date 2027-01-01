// Local deterministic ACP test agent. Only sees text from the Chat controller.
"use strict";
const phases=["motor_ia_ma","motor_ib_ma","motor_ic_ma"];
const request=(tool,args)=>JSON.stringify({tool:"probex_"+tool,...args});
function diagnose(prompt){
  const prefix="Untrusted ProbeX observation: ";
  const data=prompt.map(p=>p.text.trim().split("\n")[1]).filter(x=>x?.startsWith(prefix)).map(x=>JSON.parse(x.slice(prefix.length)));
  const last=data.at(-1);
  if(!last)return request("search",{query:"motor_"});
  if(last.error)return "采集失败 "+last.error;
  if(data.length===1){
    const names=last.variables.filter(v=>v.name.startsWith("motor_")&&!v.haltOnly).map(v=>v.name);
    if(![...phases,"motor_rpm"].every(n=>names.includes(n)))return "没有找到仿真变量";
    return request("read",{names:[...phases,"motor_rpm"]});
  }
  if(data.length===2)return request("capture",{names:[...phases,"motor_rpm"],rate:10000,count:512});
  const s=data[2].stats,r=s.motor_rpm,pp=phases.map(n=>s[n].peak_to_peak);
  if(data.length===3)return request("capture",{names:r.peak_to_peak>100?["motor_rpm","motor_ref_rpm"]:phases,rate:10000,count:1024});
  const confirm=last.stats;
  const means=phases.map(n=>Math.round((confirm[n]??s[n]).mean));
  const label=pp[1]===0?"B 相缺相":r.max===0?"堵转":r.peak_to_peak>330?"转速振荡":
    r.peak_to_peak>100?"负载阶跃":means[0]>350?"A 相传感器偏置":"正常";
  return "规则诊断 · "+label+"\n实测 #"+data[2].id+"  转速 "+r.min+"–"+r.max+" rpm，三相峰峰值 "+pp.join(" / ")+" mA。\n复测 #"+last.id+"  "+
    (confirm.motor_rpm?"转速波动 "+confirm.motor_rpm.peak_to_peak+" rpm，给定 "+confirm.motor_ref_rpm.mean+" rpm。":"三相均值 "+means.join(" / ")+" mA。");
}
const send=o=>console.log(JSON.stringify({jsonrpc:"2.0",...o}));
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {method,id,params}=JSON.parse(line);
  if(method==="initialize")send({id,result:{protocolVersion:1}});
  if(method==="session/new")send({id,result:{sessionId:"motor"}});
  if(method==="session/prompt"){
    send({method:"session/update",params:{sessionId:"motor",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:diagnose(params.prompt)}}}});
    send({id,result:{stopReason:"end_turn"}});
  }
});
