// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Only the unmodified SVD text participates in value decoding. Explicit
// CMSIS-SVD enumerations always take precedence over prose.
const {parseDescriptionEnums}=require("./insight-live.cjs");
const {text:pxText}=require("../prototype/i18n.js");

// An XML declaration is ASCII-compatible except for the UTF-16 case.
// Determine byte order before looking at it. Never guess a language or
// silently replace malformed characters in register documentation.
function decodeXml(bytes){
  let encoding;
  const first=bytes.subarray(0,4).toString("hex");
  if(first.startsWith("fffe")||first==="3c003f00")encoding="utf-16le";
  else if(first.startsWith("feff")||first==="003c003f")encoding="utf-16be";
  else if(first.startsWith("efbbbf"))encoding="utf-8";
  else{
    const declaration=bytes.subarray(0,1024).toString("latin1").match(/^<\?xml\s+[^?]*?\bencoding\s*=\s*["']([\w.-]+)["']/i);
    encoding=declaration?.[1]??"utf-8";
  }
  try{return new TextDecoder(encoding,{fatal:true}).decode(bytes)}
  catch{throw pxText.error("无法按 {0} 读取 SVD，请检查 XML 编码",encoding)}
}

// Only parser diagnostics are application messages. Keep the tag, symbol
// or literal that caused an error as a value even after a language switch.
function parseError(cause){
  const message=cause.message;
  const arg=message.match(/^(SVD [^:]+: )(.+)$/s)??message.match(/^(SVD XML [^<]+<\/?)(.*)(>。)$/s);
  const error=arg?pxText.error(arg[1]+"{0}"+(arg[3]??""),arg[2]):pxText.error(message);
  error.cause=cause;
  return error;
}

// Some descriptions omit the 0b prefix, e.g. 00 / 01 / 10 / 11.
// Require a whole column of field-width codes, with leading zeroes and a
// code that cannot be decimal. Never reinterpret ordinary decimal options.
function descriptionOptions(description,width){
  if(!description || width<1 || width>8 || !description.includes("\n"))return;
  const rows=[],codes=new Set();
  const lines=description.split("\n");
  for(const [i,line] of lines.entries()){
    const match=line.match(/^\s*(?:[-*•]\s*)?(0x[\da-f]+|0b[01]+|\d+'[bhd][\da-f]+|[01]+b|\d+)\s*(?:=>|->|[:：=]|[-–—](?!\d))\s*(.+?)\s*$/i);
    if(!match)continue;
    // Multiple tables, for example different supply voltages: keep the
    // complete prose. A single numeric label would lose its context.
    if(codes.has(match[1]))return;
    codes.add(match[1]);
    rows.push({index:i,token:match[1],label:match[2]});
  }
  if(rows.length<2)return;
  const binary=width>1 && rows.every(r=>r.token.length===width && /^[01]+$/.test(r.token)) &&
    rows.some(r=>r.token.startsWith("0")) && rows.some(r=>Number(r.token)>=2**width);
  for(const {index,token,label} of rows){
    const value=binary?"0b"+token:/^[01]b$/i.test(token)?token[0]:token;
    lines[index]=value+": "+label;
  }
  const values=parseDescriptionEnums(lines.join("\n"),width);
  return values?.length===rows.length?values:undefined;
}

function optionsFor(field){
  if(field.enumeratedValues?.some(v=>!v.inferred))return field.enumeratedValues;
  return descriptionOptions(field.description,field.msb-field.lsb+1);
}
module.exports={decodeXml,optionsFor,parseError};
