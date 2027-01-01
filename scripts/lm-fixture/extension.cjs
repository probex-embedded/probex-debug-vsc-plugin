"use strict";

// Standalone integration-test extension. The response is an echo of specific
// submitted fields, not inference. No access to files, tools, network or target.
const vscode=require("vscode");
const text=m=>typeof m==="string"?m:(m?.content??[]).map(p=>p.value??"").join("");

function echo(message) {
  const line=text(message).split("\n").find(s=>s.startsWith("{"));
  if(!line)return "无采样窗口";
  try {
    const {window:w}=JSON.parse(line);
    if(w?.id==null)return "无采样窗口";
    const channels=w.columns?.slice(1)??Object.keys(w.stats??{});
    return "窗口 #"+w.id+" · "+channels.join(" / ");
  } catch {return "摘要解析失败"}
}

exports.activate=async ctx=>{
  if(process.env.PROBEX_HIL_LM!=="1")return;
  const provider={
    provideLanguageModelChatInformation() {
      const echo={
        id:"probe-echo",name:"本地接口测试",detail:"只回显窗口与通道，无模型推理",
        family:"probe-echo",version:"1",capabilities:{toolCalling:false,imageInput:false},
        maxInputTokens:32768,maxOutputTokens:512
      };
      return process.env.PROBEX_HIL_ACP==="1"?[echo,{...echo,id:"probe-tools",name:"工具接口测试",
        capabilities:{toolCalling:true,imageInput:false}}]:[echo];
    },
    async provideTokenCount(_model,input){return text(input).length},
    async provideLanguageModelChatResponse(_model,messages,_options,progress,token){
      if(token.isCancellationRequested)return;
      progress.report(new vscode.LanguageModelTextPart(_model.id==="probe-tools"?"工具接口测试 · 流式 1/2\n":"本地接口测试 · 流式 1/2\n"));
      await new Promise(resolve=>setTimeout(resolve,220));
      if(!token.isCancellationRequested)progress.report(
        new vscode.LanguageModelTextPart("流式 2/2 · "+echo(messages.at(-1))));
    }
  };
  ctx.subscriptions.push(vscode.lm.registerLanguageModelChatProvider("probex-hil",provider));
  if(process.env.PROBEX_HIL_ACP==="1"){
    const host=await vscode.extensions.getExtension("ProbeXEmbedded.probex-debug").activate();
    ctx.subscriptions.push(host.registerAcpProvider("test",{
      listModels:()=>[{id:"echo",name:"本地转接测试"}],
      async *stream({model,messages,token}){
        if(model!=="echo" || messages.length!==1 || token.isCancellationRequested)return;
        yield "ACP 转接测试 · ";
        yield echo(messages[0].text);
      }
    }));
  }
};
