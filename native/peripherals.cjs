// SPDX-License-Identifier: BSD-3-Clause
// A catalogue is local metadata. It has no connection to the probe and is
// never included in DAP or model messages. Only requested readings are shared.
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const fs=require("node:fs/promises");
const path=require("node:path");
const {promisify}=require("node:util");
const decompress=promisify(require("node:zlib").brotliDecompress);
const {devices}=require("./svd/devices.json");
const {parseCmsisSvdXml,extractFieldValue,formatFieldAccessBadge}=require("./insight-live.cjs");
const {peripheralReadIssue}=require("./memory-map.cjs");
const {hex}=require("../prototype/session.js");
const {decodeXml,optionsFor,parseError}=require("./svd-text.cjs");
const {forReading}=require("./svd-display.js");

const pageSize=80;
// Ignore only whole placeholder strings. Preserve vendor formatting and
// valid field values such as "None", "Reserved" and "N/A".
const description=value=>value!=null && /^(?:no description(?: available| provided)?[.]?)?$/i.test(value.trim())?"":value;
const readReason=r=>r.reserved?"保留地址":r.access==="WO"?"只写寄存器":r.readAction?"读取会改变状态":
  peripheralReadIssue(r.address,(r.sizeBits??32)/8);
const registerBadge=r=>formatFieldAccessBadge(r.access,r.modifiedWriteValues,r.readActionType);
const fieldInfo=f=>({name:f.name,bits:f.bits,lsb:f.lsb,msb:f.msb,
  access:formatFieldAccessBadge(f.access,f.modifiedWriteValues,f.readAction),description:description(f.description),enumeratedValues:optionsFor(f)});
async function builtin(chip) {
  const info=Object.hasOwn(devices,chip) && devices[chip];
  if(!info)return;
  const packed=await fs.readFile(path.join(__dirname,"svd",info.file));
  const device=JSON.parse(await decompress(packed));
  if(device.deviceName!==chip)throw pxText.error("外设描述文件与芯片不匹配");
  return device;
}
async function importFile(file) {
  const stat=await fs.stat(file);
  if(!stat.isFile())throw pxText.error("请选择本地 CMSIS-SVD 文件");
  const source=decodeXml(await fs.readFile(file));
  try{return parseCmsisSvdXml(source)}
  catch(error){throw parseError(error)}
}
class PeripheralBank {
  constructor(chip) {
    this.chip=chip;
    this.version=0;
    this.loading=0;
    this.entries=[];
    this.readings=new Map();
  }
  async open(file,pack){
    const ticket=++this.loading;
    const device=file?await importFile(file):pack?.dfp && pack.svd?
      parseCmsisSvdXml(decodeXml(await (await require("./providers/pack.cjs").open(pack.dfp)).read(pack.svd))):
      await builtin(this.chip);
    if(ticket!==this.loading)return;
    this.install(device,file && path.basename(file));
    return true;
  }
  install(device,file){
    if(file && !device.peripherals.length)throw pxText.error("该文件没有可解析的外设");
    const entries=[],groups=[];
    for(const p of device?.peripherals??[]){
      const group=groups.length,start=entries.length;
      for(const r of p.registers){
        if(r.reserved)continue;
        const name=p.name+"."+r.name;
        const fields=r.fields??[];
        const index=[name,hex(r.address),...fields.map(f=>f.name),description(r.description),
          ...fields.flatMap(f=>[description(f.description),...(f.enumeratedValues??[]).map(v=>v.name+" "+(v.description??""))])]
          .join(" ").toLowerCase();
        entries.push({id:entries.length,index,name,group,r});
      }
      if(start!==entries.length)groups.push({group,name:p.name,count:entries.length-start,address:p.baseAddress,description:description(p.description)});
    }
    if(file && !entries.length)throw pxText.error("该文件没有可解析的寄存器");
    this.version++;
    this.entries=entries;
    this.readings.clear();
    this.info={chip:this.chip,device:device?.deviceName,file,version:this.version,groups,count:entries.length};
  }
  describe(id,version=this.version){
    const entry=this.entries[id];
    if(!entry || version!==this.version || id!==entry.id)return;
    const {r,name,group}=entry;
    const blockedKey=readReason(r);
    return {id,group,name,address:r.address,access:registerBadge(r),size:r.sizeBits??32,description:description(r.description),
      reset:r.resetValue,fields:r.fields?.map(fieldInfo),blockedKey,blocked:blockedKey && pxText(blockedKey)};
  }
  search({query="",group=-1,start=0,favorites}={}){
    const only=Array.isArray(favorites)?new Set(favorites):null;
    const terms=String(query).toLowerCase().trim().split(/\s+/).filter(Boolean);
    const rows=[],matches=this.info.groups.map(()=>0);
    if(!Number.isSafeInteger(start) || start<0)start=0;
    let total=0;
    for(const {id,index,group:g,name} of this.entries){
      if(only && !only.has(name))continue;
      if(!terms.every(t=>index.includes(t)))continue;
      matches[g]++;
      if(group>=0 && group!==g)continue;
      if(++total<=start || rows.length>=pageSize)continue;
      rows.push(this.describe(id));
    }
    return {start,total,matches,rows,query,group,size:pageSize,version:this.version};
  }
  async read(live,id,version) {
    const entry=Number.isInteger(id) && this.entries[id];
    if(!entry || this.version!==version)throw pxText.error("外设列表已更新，请重新选择寄存器");
    const {r,name}=entry;
    const issue=readReason(r);
    if(issue)throw pxText.error(issue);
    const {board,adapter}=live;
    const {phase,stop}=adapter.session;
    if(!await live.connect() || this.version!==version)return;
    const value=await board.readPeripheral(r.address,(r.sizeBits??32)/8);
    if(!live.current() || this.version!==version || adapter.session.phase!==phase || adapter.session.stop!==stop)return;
    const fields=(r.fields??[]).map(f=>{
      const n=extractFieldValue(value,f.bits);
      return {name:f.name,bits:f.bits,value:n,label:forReading(optionsFor(f),n)?.name};
    });
    const previous=this.readings.get(id)?.value;
    const row={id,name,address:r.address,phase,stop:phase==="paused"?stop:undefined,time:Date.now(),previous,value,fields};
    this.readings.delete(id);
    this.readings.set(id,row);
    if(this.readings.size>128)this.readings.delete(this.readings.keys().next().value);
    return {device:this.info.device,version,rows:[...this.readings.values()]};
  }
}
module.exports={builtin,PeripheralBank};
