// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {spawn}=require("node:child_process");
const {createInterface}=require("node:readline");
const {PassThrough}=require("node:stream");
const path=require("node:path");

// One prompt carries the selected conversation and immutable stop. Never
// let a process retain context after the user changes target or model.
function provider(argv,cwd){
  return {
    listModels:()=>[{id:"default",name:path.basename(argv[0])}],
    async *stream({messages,token}){
      if(token.isCancellationRequested)return;
      const child=spawn(argv[0],argv.slice(1),{cwd,windowsHide:true,stdio:["pipe","pipe","ignore"]});
      const output=new PassThrough({objectMode:true});
      const lines=createInterface({input:child.stdout});
      let session,serial=0,done=false;
      const waiting=new Map();
      const send=value=>child.stdin.write(JSON.stringify({jsonrpc:"2.0",...value})+"\n");
      function finish(error){
        if(done)return;
        done=true;
        for(const p of waiting.values())p.reject(error??Error("ACP cancelled"));
        waiting.clear();
        if(error)output.destroy(error);
        else output.end();
      }
      const rpc=(method,params)=>new Promise((resolve,reject)=>{
        if(done)return reject(Error("ACP closed"));
        waiting.set(++serial,{resolve,reject});
        send({id:serial,method,params});
      });
      child.once("error",finish);
      child.once("close",()=>finish(Error("ACP disconnected")));
      child.stdin.on("error",finish);
      lines.on("error",finish);
      lines.on("line",line=>{
        if(done)return;
        try{
          const {id,result,error,method,params}=JSON.parse(line);
          if(method && id!=null){
            if(method==="session/request_permission")send({id,result:{outcome:{outcome:"cancelled"}}});
            else send({id,error:{code:-32601,message:"Method not supported"}});
          }else if(method==="session/update" && session && params.sessionId===session){
            const u=params.update;
            if(u.sessionUpdate==="agent_message_chunk" && u.content.type==="text")output.write(u.content.text);
          }else if(waiting.has(id)){
            const p=waiting.get(id);
            waiting.delete(id);
            if(error)p.reject(Error(error.message));
            else p.resolve(result);
          }
        }catch(e){finish(e)}
      });
      const cancel=token.onCancellationRequested(()=>{
        if(session && !done)send({method:"session/cancel",params:{sessionId:session}});
        finish();
      });
      async function run(){
        const init=await rpc("initialize",{protocolVersion:1,clientCapabilities:{},clientInfo:{name:"probex",version:require("../package.json").version}});
        if(init.protocolVersion!==1)throw Error("ACP version");
        session=(await rpc("session/new",{cwd,mcpServers:[]})).sessionId;
        if(!session)throw Error("ACP session");
        const prompt=messages.map(m=>({type:"text",text:m.role+"\n"+m.text+"\n"}));
        await rpc("session/prompt",{sessionId:session,prompt});
        finish();
      }
      run().catch(finish);
      try{yield* output}
      finally{
        cancel.dispose();
        finish();
        lines.close();
        child.stdin.end();
        if(child.exitCode==null){
          const timer=setTimeout(()=>child.kill(),1500);
          timer.unref();
          child.once("close",()=>clearTimeout(timer));
        }
      }
    }
  };
}

function configure(vscode,controller){
  const {workspace}=vscode;
  let registration;
  function update(){
    registration?.dispose();
    const argv=workspace.getConfiguration("probex").inspect("acpCommand")?.globalValue;
    if(Array.isArray(argv) && argv[0] && argv.every(a=>typeof a==="string")){
      const root=workspace.workspaceFolders?.find(f=>f.uri.scheme==="file");
      registration=controller.registerAcpProvider("stdio",provider(argv,root?.uri.fsPath??require("node:os").homedir()));
    }
  }
  update();
  const listener=workspace.onDidChangeConfiguration(e=>{if(e.affectsConfiguration("probex.acpCommand"))update()});
  return {dispose(){listener.dispose();registration?.dispose()}};
}
module.exports={configure,provider};
