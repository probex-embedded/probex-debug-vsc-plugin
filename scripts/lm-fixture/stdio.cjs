// ACP protocol fixture. No model, network, debug connection or tool execution.
"use strict";
const {createInterface}=require("node:readline");
const mode=process.argv[2],trace=process.argv[3];
let model="fast",effort="low";
const options=()=>mode==="opaque"?[]:[
  {type:"select",id:"backend",category:"model",currentValue:model,options:[
    {group:"test",name:"Fixture",options:[{value:"fast",name:"Fixture Fast"},{value:"deep",name:"Fixture Deep"}]}
  ]},
  {type:"select",id:"level",category:"thought_level",currentValue:effort,options:[{value:"low"},{value:"high"}]}
];
const send=value=>console.log(JSON.stringify({jsonrpc:"2.0",...value}));
createInterface({input:process.stdin}).on("line",line=>{
  const {id,method,params}=JSON.parse(line);
  if(trace)require("node:fs").appendFileSync(trace,JSON.stringify({method,params})+"\n");
  if(method==="initialize")send({id,result:{protocolVersion:1}});
  if(method==="session/new")send({id,result:{sessionId:"fixture",configOptions:options()}});
  if(method==="session/set_config_option"){
    if(params.configId==="backend"&&mode!=="refuse")model=params.value;
    if(params.configId==="level"){
      effort=params.value;
      if(mode==="drift")model="fast";
    }
    send({id,result:{configOptions:options()}});
  }
  if(method==="session/prompt"){
    const text="ACP fixture · "+model+" · "+effort;
    send({method:"session/update",params:{sessionId:"fixture",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
    send({id,result:{stopReason:"end_turn"}});
  }
});
