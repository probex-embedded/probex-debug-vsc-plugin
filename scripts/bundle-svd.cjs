// SPDX-License-Identifier: BSD-3-Clause
// Build time only. The same parser handles imported XML in the VSIX.
"use strict";
const fs=require("node:fs");
const path=require("node:path");
const crypto=require("node:crypto");
const zlib=require("node:zlib");
const {execFileSync}=require("node:child_process");
const {catalog}=require("../native/insight-plan.cjs");
const {parseCmsisSvdXml}=require("../native/insight-live.cjs");
const {decodeXml}=require("../native/svd-text.cjs");
const check=process.argv.includes("--check");
const sdk=path.resolve(process.argv.slice(2).find(a=>!a.startsWith("--"))||process.env.HPM_SDK_BASE||"");
const folder=path.resolve(__dirname,"../native/svd");
const parts=new Set(Object.values(catalog).map(d=>d.basePart));
const devices={};
const digest=b=>crypto.createHash("sha256").update(b).digest("hex");
const push=(name,bytes)=>{
  const file=path.join(folder,name);
  if(check){if(!fs.readFileSync(file).equals(Buffer.from(bytes)))throw Error("Rebuild "+name)}
  else fs.writeFileSync(file,bytes);
};
if(!check)fs.mkdirSync(folder,{recursive:true});
const revision=execFileSync("git",["-C",sdk,"rev-parse","HEAD"],{encoding:"utf8"}).trim();
const licenses=new Set();
for(const family of fs.readdirSync(path.join(sdk,"soc")).sort()){
  const directory=path.join(sdk,"soc",family);
  if(!fs.statSync(directory).isDirectory())continue;
  for(const id of fs.readdirSync(directory).sort()){
    const file=path.join(directory,id,id+"_svd.xml");
    if(!parts.has(id) || !fs.existsSync(file))continue;
    const source=fs.readFileSync(file);
    const xml=decodeXml(source);
    const license=xml.match(/<licenseText>([\s\S]+?)<\/licenseText>/)?.[1]?.trim();
    if(!license?.includes("BSD-3-Clause"))throw Error("Missing redistribution notice in "+file);
    licenses.add(license);
    const device=parseCmsisSvdXml(xml);
    if(device.deviceName!==id || !device.peripherals.length)throw Error("Check SVD name in "+file);
    // SVD reset values are metadata, never live samples. Keep enum constants.
    let count=0;
    for(const p of device.peripherals)for(const r of p.registers){
      count++;
      delete r.value;
      delete r.prevValue;
      for(const f of r.fields??[])delete f.value;
    }
    const packed=zlib.brotliCompressSync(JSON.stringify(device),{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:5}});
    const name=id+".json.br";
    push(name,packed);
    devices[id]={source:path.relative(sdk,file),sha256:digest(source),peripherals:device.peripherals.length,registers:count,file:name};
    console.log(id.padEnd(10),device.peripherals.length,"外设",count,"寄存器",packed.length,"B");
  }
}
push("LICENSE.txt",[...licenses,fs.readFileSync(path.join(sdk,"LICENSE"),"utf8")].join("\n\n"));
push("devices.json",JSON.stringify({revision,devices},null,2)+"\n");
console.log("描述文件",Object.keys(devices).length,"目录芯片",parts.size,"没有精确匹配的芯片",[...parts].filter(id=>!devices[id]));
