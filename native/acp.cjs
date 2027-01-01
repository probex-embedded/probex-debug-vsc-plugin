// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {spawn}=require("node:child_process");
const {createInterface}=require("node:readline");
const {PassThrough}=require("node:stream");
const path=require("node:path");
const {text:pxText}=require("../prototype/i18n.js");

function choices(option){
  return Array.isArray(option?.options)?option.options.flatMap(o=>Array.isArray(o?.options)?o.options:[o]):[];
}
function modelOption(options){
  return Array.isArray(options)&&options.find(o=>o?.type==="select" && typeof o.id==="string" &&
    (o.category==="model" || (o.category==null && o.id==="model")));
}
function modelError(){return Object.assign(Error("ACP model not confirmed"),{code:"AcpModel"})}

// One prompt carries the selected conversation and immutable stop. Never
// let a process retain context after the user changes target or model.
function effortOption(config,effort){
  if(!["low","high"].includes(effort)||!Array.isArray(config))return;
  return config.find(c=>c?.type==="select" && typeof c.id==="string" &&
    (c.category==="thought_level" || ["reasoning_effort","reasoningEffort","thought_level"].includes(c.id)) &&
    ["low","high"].every(v=>choices(c).some(o=>o?.value===v)));
}

function provider(argv,cwd,highTimeout=30000){
  const agent=path.basename(argv[0]);
  let models=[];
  return {
    listModels:()=>[{id:"default",name:agent+" · "+pxText("代理默认")},...models],
    async loadModels(token){
      // Only an explicit query may open a session without a question.
      const query={};
      for await(const _ of this.stream({token,query})){/* No prompt. */}
      if(token.isCancellationRequested)return;
      models=query.models;
      return models.length;
    },
    async *stream({messages,token,effort,model="default",route={},query}){
      if(token.isCancellationRequested)return;
      const child=spawn(argv[0],argv.slice(1),{cwd,windowsHide:true,stdio:["pipe","pipe","ignore"]});
      const output=new PassThrough({objectMode:true});
      const lines=createInterface({input:child.stdout});
      let session,serial=0,done=false,timer,retry=false,submitted=false;
      const requested=model==="default"?route.id:model.slice("pick:".length);
      const waiting=new Map();
      const send=value=>child.stdin.write(JSON.stringify({jsonrpc:"2.0",...value})+"\n");
      function finish(error){
        if(done)return;
        done=true;
        clearTimeout(timer);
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
            if(submitted && u.sessionUpdate==="config_option_update" && route.id &&
               modelOption(u.configOptions)?.currentValue!==route.id)return finish(modelError());
            if(submitted && u.sessionUpdate==="agent_message_chunk" && u.content.type==="text" && u.content.text){
              clearTimeout(timer);
              output.write(u.content.text);
            }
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
        const created=await rpc("session/new",{cwd,mcpServers:[]});
        session=created.sessionId;
        if(!session)throw Error("ACP session");
        let options=created.configOptions;
        const selector=modelOption(options);
        const ids=new Map();
        for(const o of choices(selector)){
          if(typeof o?.value!=="string" || !o.value || o.value.length>256 || /[\x00-\x1f]/.test(o.value))continue;
          ids.set(o.value,typeof o.name==="string"&&o.name.trim()?o.name.slice(0,160):o.value);
        }
        if(query){
          query.models=Array.from(ids,([value,name])=>({id:"pick:"+value,name}));
          return finish();
        }
        if(requested && selector?.currentValue!==requested){
          if(!ids.has(requested))throw modelError();
          const changed=await rpc("session/set_config_option",{sessionId:session,configId:selector.id,value:requested})
            .catch(()=>{throw modelError()});
          options=changed?.configOptions;
          if(modelOption(options)?.currentValue!==requested)throw modelError();
        }
        const expected=requested??selector?.currentValue;
        const option=effortOption(options,effort);
        let configured=option?.currentValue;
        if(option && configured!==effort){
          try{
            const changed=await rpc("session/set_config_option",{sessionId:session,configId:option.id,value:effort});
            options=changed?.configOptions;
            configured=options?.find(o=>o.id===option.id)?.currentValue;
          }catch{/* An unsupported optional setting must not block a prompt. */}
        }
        if(done)return;
        const selected=modelOption(options)?.currentValue;
        if(expected && selected!==expected)throw modelError();
        if(typeof selected==="string" && selected && selected.length<=256){
          route.id=selected;
          route.name=ids.get(selected)??selected;
        }
        clearTimeout(timer);
        // Only retry before the first response chunk, on a confirmed high
        // setting. Never replay a tool action or a partial reply.
        if(effort==="high" && configured==="high")timer=setTimeout(()=>{
          retry=true;
          send({method:"session/cancel",params:{sessionId:session}});
          finish();
        },highTimeout);
        const history=route.id?route.history?.(route.id)??[]:[];
        const prompt=[...history,...messages].map(m=>({type:"text",text:m.role+"\n"+m.text+"\n"}));
        submitted=true;
        await rpc("session/prompt",{sessionId:session,prompt});
        finish();
      }
      timer=setTimeout(()=>finish(Error("ACP setup timeout")),query?10000:30000);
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
      if(retry && !token.isCancellationRequested)
        yield* this.stream({messages,token,effort:"low",model,route});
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
