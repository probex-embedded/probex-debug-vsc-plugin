// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");
const motorRegisters=(...args)=>require("../prototype/demo-peripherals.js").motorRegisters(...args);
const {PeripheralBank}=require("./peripherals.cjs");

// Make the recorded example available through the same sidebar. This bank is
// local to the example. It cannot read a target or supply a hardware profile.
function exampleBank(adapter){
  const bank=new PeripheralBank(adapter.target.core);
  const groups=new Map();
  for(const row of motorRegisters(adapter.target,adapter.session.scene)){
    if(!groups.has(row.group))groups.set(row.group,{name:row.group,baseAddress:row.address,registers:[]});
    const name=row.name.startsWith(row.group+".")?row.name.slice(row.group.length+1):row.name;
    groups.get(row.group).registers.push({name,address:row.address,access:"RO",sizeBits:32,fields:[{...row.field,access:"RO"}]});
  }
  bank.install({deviceName:adapter.target.core,peripherals:[...groups.values()]});
  return bank;
}
function exampleReadings(adapter,bank){
  const {stop,scene}=adapter.session;
  if(bank.stop===stop || adapter.session.phase!=="paused")return;
  bank.stop=stop;
  const time=Date.now();
  for(const {id,name,address,description,value,field} of motorRegisters(adapter.target,scene)){
    const previous=bank.readings.get(id)?.value;
    bank.readings.set(id,{id,name,address,value,description,stop,previous,time,phase:"paused",fields:[field]});
  }
}
// Only the selected descriptor leaves the catalogue for the bottom inspector.
// Unrelated samples, terminal traffic and Watch updates do not redraw the tree.
function createPeripheralView({views,getAdapter,openFile,changed,rememberFile}){
  let active,bank,shown,last,selection,fieldIndex,generation;
  let catalog,serial=0;
  function preview(chip,plan,file){
    const key=chip && JSON.stringify([chip,plan?.dfp,plan?.svd,file]);
    if(key===catalog?.key)return;
    catalog=key?{key,plan,file,bank:new PeripheralBank(chip),generation:--serial}:undefined;
    if(!valid(getAdapter()))publish(true);
  }
  async function browse(msg){
    const local=catalog;
    if(msg.type!=="peripheralPage" || !local || local.generation!==msg.generation)return;
    const respond=data=>{
      if(local===catalog && !valid(getAdapter()))
        views.send("peripherals",{type:"peripheralPage",generation:local.generation,seq:msg.seq,...data});
    };
    try{
      const bank=local.bank;
      if(!bank.info && !await bank.open(local.file,local.plan))return;
      respond({info:bank.info,page:bank.search(msg)});
    }catch(e){respond({error:e.message})}
  }
  const valid=a=>a && a.ready && a.session.phase!=="detached" && !a.target.local;
  const current=a=>a===active && a===getAdapter() && valid(a);
  const send=msg=>views.send("peripherals",{...msg,generation:active.session.generation});
  const detail=()=>({type:"peripheralDetail",generation:active.session.generation,register:selection,fieldIndex,
    reading:bank.readings.get(selection?.id),version:bank.version,simulated:!active.target.hardware});
  function publish(force=false){
    const a=getAdapter();
    if(!valid(a)){
      const leaving=!!active;
      active=bank=last=selection=shown=fieldIndex=undefined;
      if(force || leaving)views.send("peripherals",catalog?
        {type:"peripheralState",generation:catalog.generation,version:catalog.bank.version,readings:[],offline:true}:{type:"end"});
      return;
    }
    if(a!==active || generation!==a.session.generation || a.target.hardware && bank!==a.live.peripherals){
      generation=a.session.generation;
      active=a;
      bank=a.target.hardware?a.live.peripherals:exampleBank(a);
      shown=last=selection=fieldIndex=undefined;
      force=true;
    }
    if(!a.target.hardware)exampleReadings(a,bank);
    const next=a.target.hardware?a.live.data.peripherals:bank.stop;
    if(!force && shown===bank.version && next===last)return;
    if(shown!==undefined && shown!==bank.version && selection){
      selection=fieldIndex=undefined;
      views.send("tools",detail());
    }
    last=next;
    shown=bank.version;
    send({type:"peripheralState",simulated:!a.target.hardware,version:bank.version,readings:[...bank.readings.values()]});
    if(selection)views.send("tools",detail());
  }
  async function directory(a,msg){
    const directory=bank;
    const selected=()=>current(a) && directory===bank && msg.generation===generation;
    const respond=payload=>selected() && send({type:"peripheralPage",seq:msg.seq,...payload});
    try{
      let file;
      if(msg.type==="importSvd"){
        file=await openFile();
        if(!file || !selected())return respond({cancelled:true});
      }
      const replace=file || msg.type==="builtinSvd";
      if(replace || !directory.info){
        if(!replace)file=a.target.svdFile;
        if(!await directory.open(file,a.target.plan) || !selected())return;
        if(replace){
          a.target.svdFile=file;
          await rememberFile?.(a,file);
          if(!selected())return;
        }
        delete a.live.data.peripherals;
        if(replace)changed(a,"instruments");
        else publish();
      }
      respond({info:directory.info,page:directory.search(replace?{}:msg)});
    }catch(e){respond({error:e.diagnostic??e.message})}
  }
  async function select(register,reveal=false,index){
    selection=register;
    fieldIndex=Number.isInteger(index) && register.fields?.[index]?index:undefined;
    const payload={...detail(),activate:true};
    if(reveal)await views.showTools("peripherals",null,{...payload,type:"locatePeripheral"});
    if(active && active.session.generation===payload.generation && selection===register)
      return views.reveal("tools","probex.instruments",payload);
  }
  async function receive(msg){
    if(msg.type==="ready")return publish(true);
    const a=active;
    if(!valid(getAdapter()))return browse(msg);
    if(!current(a) || msg.generation!==a.session.generation)return;
    if(msg.type==="peripheralPage" || a.target.hardware && ["importSvd","builtinSvd"].includes(msg.type))
      return directory(a,msg);
    if(msg.type==="exampleRegister" && !a.target.hardware){
      const example=[...bank.readings.values()].find(r=>r.name===msg.name);
      if(example)return select(bank.describe(example.id),true);
    }
    const register=bank.describe(msg.id,msg.version);
    if(!register || msg.version!==bank.version)return;
    const row=bank.readings.get(msg.id);
    if(msg.type==="inspectPeripheral")return select(register,false,msg.fieldIndex);
    if(msg.type==="selectedPeripheralField" && selection?.id===register.id && Number.isInteger(msg.fieldIndex) && register.fields?.[msg.fieldIndex]){
      fieldIndex=msg.fieldIndex;
      return send({type:"selectedPeripheralField",id:register.id,version:bank.version,fieldIndex});
    }
    if(msg.type==="readPeripheral" && a.target.hardware){
      try{await a.instrument({type:msg.type,generation:a.target.generation,id:msg.id,version:msg.version})}
      finally{if(current(a))send({type:"peripheralReadEnd",id:msg.id,version:msg.version,error:a.live.data.errorDiagnostic??a.live.data.error})}
    }
    if(msg.type==="citePeripheral" && row){
      const stamp=row.phase==="paused"?"#"+row.stop:new Date(row.time).toTimeString().slice(0,8);
      const parts=[pxText.message("外设"),stamp,row.name+" @ "+hex(row.address)+" = "+hex(row.value),
        ...row.fields.map(f=>f.name+"="+(f.label??f.value))];
      const note=parts.map(pxText.render).join(" · ");
      return views.showAI(note,undefined,undefined,{id:row.id,time:row.time,version:bank.version},parts);
    }
    if(msg.type==="locatePeripheral" && row?.time===msg.time && row)return select(register,true);
  }
  return {publish,receive,preview};
}
module.exports={createPeripheralView};

