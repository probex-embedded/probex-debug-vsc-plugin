"use strict";

// Only parse the provider's complete reply. Never scan observations or prompts.
const replyLimit=16384;
const intent=/^(?:我(?:来|要|将|先|再|现在)|接下来我|现在|先|再|下一步[，：:]?我|let me\b|i(?:'ll| will| need to)\b|checking\b)/i;
const illustrative=/示例|举例|例如|比如|假设|引用|不要|禁止|无需|不应|不执行|仅供|可以这样|example|sample request|do not|don't|never|quoted|hypothetical|^\s*>/im;
function parseCall(reply,specs){
  if(reply.length>replyLimit)return;
  const text=reply.trim();
  const blocks=[...text.matchAll(/^`{3}(?:json)?[ \t]*\r?\n([\s\S]*?)^`{3}[ \t]*\r?$/gim)];
  let body=text;
  if(text.includes("```")){
    if(blocks.length!==1 || text.split("```").length!==3)return;
    body=blocks[0][1].trim();
  }else if(!text.startsWith("{")){
    const lines=text.split(/\r?\n/).filter(s=>s.trim().startsWith("{"));
    if(lines.length!==1)return;
    body=lines[0].trim();
  }
  if(body.length>2048 || !body.startsWith("{"))return;
  const mixed=body!==text && blocks[0]?.[0]!==text;
  if(mixed){
    const prefix=text.slice(0,blocks[0]?.index??text.indexOf(body)).trim();
    if(!intent.test(prefix) || illustrative.test(text) || text.split('"tool"').length!==2)return;
  }
  let obj;
  try{obj=JSON.parse(body)}catch{return}
  const {tool,...args}=obj;
  const spec=specs.find(s=>s.name===tool);
  if(!spec || (mixed && !["probex_search","probex_read","probex_capture","probex_rows"].includes(tool)))return;
  let input=args;
  for(const key of ["arguments","args"]){
    if(!Object.hasOwn(args,key))continue;
    if(Object.keys(args).length!==1 || !args[key] || typeof args[key]!=="object" || Array.isArray(args[key]))return;
    input=args[key];
  }
  if(Object.hasOwn(input,"tool"))return;
  const props=spec.inputSchema?.properties;
  if(props && Object.keys(input).some(k=>!Object.hasOwn(props,k)))return;
  return {tool,...input};
}
module.exports={parseCall,replyLimit};
