// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");

// Resolve function entry addresses, never the first source line after a
// prologue. Duplicate symbol records at one address still denote one slot.
function functionEntry(target,functions,spec) {
  const text=typeof spec.name==="string"?spec.name.trim():"";
  const i=text.lastIndexOf("!");
  const qualifier=text.slice(0,Math.max(i,0)).replaceAll("\\","/");
  const name=text.slice(i+1);
  if(!name || i===0)throw Error(pxText("请输入 ELF 函数名或 文件名!函数名"));
  const entries=new Set();
  for(const symbol of functions){
    const label=symbol.displayName;
    if(symbol.name!==name && label!==name && !(label && label.split("(",1)[0]===name))continue;
    const row=target.byAddress.get(symbol.address);
    if(!row)continue;
    if(qualifier){
      const files=[row.file,target.paths?.[row.file]].filter(Boolean).map(file=>file.replaceAll("\\","/"));
      if(!files.some(f=>f===qualifier || f.endsWith("/"+qualifier)))continue;
    }
    entries.add(symbol.address);
  }
  if(!entries.size)throw Error(pxText("当前 ELF 找不到可执行的函数入口 {0}",text));
  if(entries.size>1)throw Error(pxText("有多个同名函数 {0}，请用 文件路径!函数名 或设置指令断点",name));
  return entries.values().next().value;
}

// ProbeX Insight breakpointEngine.ts semantics. A bare N means "from N
// onwards"; == N is a single visit. Reject malformed rules at installation.
function hitGate(text) {
  if(!text)return ()=>true;
  const raw=text.replace(/^\$?hit\s*/i,"");
  const integer=s=>{
    const n=Number(s);
    if(!Number.isSafeInteger(n))throw Error(pxText("命中次数超出范围"));
    return n;
  };
  const mod=/^%\s*(\d+)(?:\s*==\s*(\d+))?$/.exec(raw);
  if(mod){
    const n=integer(mod[1]),remainder=integer(mod[2]??0);
    if(!n || remainder>=n)throw Error(pxText("命中次数的除数须大于零，余数须小于除数"));
    return count=>count%n===remainder;
  }
  const m=/^(==|>=|>|<=|<|!=)?\s*(\d+)$/.exec(raw);
  if(!m)throw Error(`${pxText("命中次数可填 3、== 3、")}>${pxText("= 3 或 % 3")}`);
  const n=integer(m[2]);
  if(!m[1] && !n)throw Error(pxText("命中次数从 1 开始"));
  return ({"==":c=>c===n,"!=":c=>c!==n,">":c=>c>n,">=":c=>c>=n,"<":c=>c<n,"<=":c=>c<=n})[m[1]??">="];
}

function template(text) {
  const parts=[];
  for(let i=0;i<text.length;){
    const ch=text[i];
    if(ch!=="{" && ch!=="}"){
      const end=text.slice(i).search(/[{}]/);
      parts.push(text.slice(i,end<0?undefined:i+end));
      if(end<0)break;
      i+=end;
    }else if(text[i+1]===ch){
      parts.push(ch);
      i+=2;
    }else{
      const end=text.indexOf("}",i+1);
      const expr=text.slice(i+1,end).trim();
      if(ch==="}" || end<0 || !expr || expr.includes("{"))throw Error(pxText("日志点请用 {表达式}，显示大括号可写 {{ 或 }}"));
      parts.push({expr});
      i=end+1;
    }
  }
  return parts;
}

function ruleFor(spec,previous) {
  const condition=spec.condition?.trim()??"",hit=spec.hitCondition?.trim()??"",log=spec.logMessage??"";
  const key=JSON.stringify([condition,hit,log]);
  if(previous?.key===key)return previous;
  const gate=hitGate(hit),parts=template(log);
  return {key,hits:0,conditional:!!(condition || hit || log),async visit(evaluate,output){
    const count=++this.hits;
    if(!gate(count))return false;
    const value=expr=>evaluate(expr.replace(/\$hit\b/gi,String(count)));
    if(condition){
      const n=Number(await value(condition));
      if(!Number.isFinite(n))throw Error(pxText("条件需要一个数值或比较结果"));
      if(n===0)return false;
    }
    if(!log)return true;
    let line="";
    for(const part of parts){
      if(typeof part==="string")line+=part;
      else if(/^\$?hit$/i.test(part.expr))line+=count;
      else line+=await value(part.expr);
    }
    output(line);
    return false;
  }};
}

const access={read:"read",write:"write",readWrite:"read_write"};
// A persistent DAP identifier names the ELF object, never an address left
// over from another build. Stack objects do not have persistent lifetimes.
class DataPoints {
  constructor(adapter) {
    this.adapter=adapter;
    this.active=new Map();
    this.nextId=0x60000000;
  }
  info({name,variablesReference,frameId}) {
    const a=this.adapter;
    const no={dataId:null,description:pxText("请选择 ELF 中有独立 RAM 地址的全局标量")};
    if(variablesReference && variablesReference!==1)return no;
    if(!variablesReference && a.session.phase==="paused" &&
       a.debugInfo.frame(frameId).items.some(v=>v.name===name))return no;
    const symbol=a.globalSymbol?.(name)??a.globals.get(name);
    if(!symbol || symbol.size>4)return no;
    return {dataId:"global:"+name,description:name+" · "+hex(symbol.address)+" · "+symbol.size+" B",
      accessTypes:Object.keys(access),canPersist:true};
  }
  async replace(specs,ids=[]) {
    const {board,globals}=this.adapter;
    const wanted=new Map();
    const items=specs.map((spec,index)=>{
      const {dataId,accessType="write"}=spec;
      const name=typeof dataId==="string" && dataId.startsWith("global:") && dataId.slice(7);
      const symbol=name && (this.adapter.globalSymbol?.(name)??globals.get(name));
      if(!symbol || symbol.size>4 || !Object.hasOwn(access,accessType))return {message:pxText("当前 ELF 无对应的 RAM 变量或访问类型")};
      if(wanted.has(symbol.address))return {message:pxText("同一地址请使用一个读写断点")};
      try {
        const old=this.active.get(symbol.address);
        const same=old?.accessType===accessType && old.name===symbol.name;
        const point={...symbol,accessType,id:same?old.id:(ids[index]??this.nextId++),rule:ruleFor(spec,same?old.rule:null)};
        wanted.set(symbol.address,point);
        return {point};
      }catch(e){return {message:e.message}}
    });
    for(const [address,old] of this.active){
      if(wanted.get(address)?.id===old.id)continue;
      await board.watch(old,false);
      this.active.delete(address);
    }
    const breakpoints=[];
    for(const {point,message} of items){
      if(!point){breakpoints.push({verified:false,message});continue}
      try {
        if(!this.active.has(point.address))await board.watch(point,true);
        this.active.set(point.address,point);
        breakpoints.push({verified:true,id:point.id});
      } catch(e){breakpoints.push({verified:false,message:e.message})}
    }
    return {breakpoints};
  }
  async match(obs,snapshot) {
    if(!this.active.size || obs.reason!=="trigger_hit")return;
    if(this.adapter.board.matchPoint)return this.adapter.board.matchPoint(obs,snapshot);
    const state=snapshot??(await this.adapter.board.control("stop_snapshot")).stop_snapshot;
    const stop=state?.stop;
    if(stop?.id==null || stop.id!==obs.stop_id || stop.event?.reason!==obs.reason || stop.event.pc!==obs.pc)return;
    const attr=stop.event?.attribution;
    if(!attr || !["inferred","attributed"].includes(attr.type))return;
    // When code and data triggers coexist, only conclusive execution
    // evidence permits evaluating a logpoint or silently skipping this hit.
    if(attr.point===obs.pc && !attr.access && this.adapter.board.points.has(obs.pc) && !this.active.has(obs.pc))
      return {execution:true};
    const point=this.active.get(attr.point);
    if(!point)return;
    if(attr.type==="inferred"){
      const a=attr.access;
      if(!a || a.pc!==obs.pc || a.hart!==stop.event.hart ||
         !(a.read && point.accessType!=="write" || a.write && point.accessType!=="read") ||
         !(a.address<point.address+point.size && point.address<a.address+a.size))return;
    }
    return {point,evidence:attr};
  }
}
module.exports={functionEntry,ruleFor,DataPoints,access};
