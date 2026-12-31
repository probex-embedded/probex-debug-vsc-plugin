// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {catalog}=require("../native/insight-plan.cjs");
const {devices}=require("../native/svd/devices.json");
const {parseCmsisSvdXml}=require("../native/insight-live.cjs");
const {PeripheralBank,builtin}=require("../native/peripherals.cjs");
const {Board}=require("../native/hardware.cjs");
const fs=require("node:fs/promises"),path=require("node:path"),os=require("node:os");
const xml=`<device><name>Example</name><peripherals><peripheral><name>MODULE</name>
  <baseAddress>0xF0000000</baseAddress><registers>
  <register><name>STAT</name><description>Register Test</description><access>read-only</access><addressOffset>0</addressOffset>
    <fields><field><name>CONFIG</name><bitOffset>30</bitOffset><bitWidth>2</bitWidth><enumeratedValues>
      <enumeratedValue><name>active</name><value>2</value></enumeratedValue></enumeratedValues></field></fields></register>
  <register><name>WRITE</name><access>write-only</access><addressOffset>4</addressOffset></register>
  <register><name>ACK</name><addressOffset>8</addressOffset><readAction>clear</readAction></register>
  <register><name>FIFO</name><addressOffset>12</addressOffset><fields><field><name>BYTE</name>
    <bitOffset>0</bitOffset><bitWidth>8</bitWidth><readAction>modifyExternal</readAction></field></fields></register>
  <register><name>WIDE</name><size>64</size><addressOffset>24</addressOffset></register>
  <register><name>BAD</name><size>32</size><addressOffset>18</addressOffset></register>
</registers></peripheral></peripherals></device>`;
test("内置 SVD 逐一匹配 Insight 器件，元数据无实时读数，按外设、字段、地址、名称分页",async()=>{
  const parts=new Set(Object.values(catalog).map(d=>d.basePart));
  assert.deepEqual(new Set(Object.keys(devices)),parts);
  assert.equal(await builtin("unlisted"),undefined);
  for(const chip of parts){
    const dev=await builtin(chip);
    assert.equal(dev.deviceName,chip);
    assert.equal(dev.peripherals.length,devices[chip].peripherals);
    const registers=dev.peripherals.flatMap(p=>p.registers);
    assert.equal(registers.length,devices[chip].registers);
    assert(registers.every(r=>!(r.address<0 || r.address>0xffffffff) && r.value===undefined),chip);
  }
  const bank=new PeripheralBank("HPM5151");
  await bank.open();
  const first=bank.search();
  assert(first.total>first.size);
  assert.equal(bank.search({start:first.size}).rows[0].id,first.size);
  const gpio=bank.info.groups.find(p=>p.name==="GPIO0");
  const r=bank.search({group:gpio.group,query:"0xf00d0000 INPUT"});
  assert.equal(r.total,1);
  assert.equal(r.matches[gpio.group],1);
  assert.equal(first.matches.reduce((sum,n)=>sum+n,0),first.total);
  assert.deepEqual(first.matches,bank.info.groups.map(g=>g.count));
  assert.deepEqual(bank.search({group:gpio.group,query:"input"}).matches,bank.search({query:"input"}).matches);
  assert.equal(r.rows[0].name,"GPIO0.DI[gpioa].VALUE");
  assert(!r.rows[0].blocked);
  assert.equal(bank.search({query:"GPIO0.IF[GPIOA]"}).rows[0].blocked,"只写寄存器");
  assert.equal(bank.readings.size,0);
});
test("外设只精确读取点选的字，保留上次读数，过滤只写、读清零、字段副作用、超宽与未对齐访问",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"probex-svd-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"example.svd");
  await fs.writeFile(file,xml);
  const bank=new PeripheralBank("Example");
  await bank.open(file);
  assert.equal(bank.info.file,"example.svd");
  const {rows,version}=bank.search();
  assert.equal(rows.length,6);
  assert.equal(rows[2].access,"RW/RC");
  assert.equal(rows[0].fields[0].msb,31);
  assert.equal(rows[0].fields[0].lsb,30);
  let connects=0,previous=0x80000000;
  const live={async connect(){connects++;return true},current:()=>true,
    board:{async readPeripheral(a){assert.equal(a,0xf0000000);return previous++}},
    adapter:{session:{phase:"attached",stop:0}}};
  for(const row of rows.slice(1)){
    assert(row.blocked,row.name);
    await assert.rejects(bank.read(live,row.id,version));
  }
  assert.equal(connects,0);
  assert.equal(bank.search({query:"config"}).rows[0].fields[0].value,undefined);
  for(let i=0;i<2;i++){
    const first=await bank.read(live,rows[0].id,version);
    assert.equal(first.rows.length,1);
    const r=first.rows[0];
    assert.equal(r.phase,"attached");
    assert.equal(r.previous,i===1?0x80000000:undefined);
    assert.deepEqual(r.fields,[{name:"CONFIG",bits:"31:30",value:2,label:"active"}]);
  }
  await fs.writeFile(file,"<other/>");
  await assert.rejects(bank.open(file));
  assert.equal(bank.version,version);
  live.board.readPeripheral=async()=>{
    bank.install(parseCmsisSvdXml(xml));
    return 15;
  };
  assert.equal(await bank.read(live,0,version),undefined);
  assert.equal(bank.readings.size,0);
  await assert.rejects(bank.read(live,0,version),/列表已更新/);
  assert.equal(connects,3);
});
test("SVD 中的窄寄存器按原始地址和宽度读取，不扩展为相邻的字",async()=>{
  const bank=new PeripheralBank("Example");
  const board=new Board({plan:{}},{call:async(name,options)=>{
    assert.equal(name,"memory_read");
    const {address,width,length}=options;
    assert.equal(length,width);
    assert.equal(options.path,"exact");
    assert.deepEqual([Number(address),width],reads.shift());
    return {address,data:Buffer.from([0x81,0xfe]).subarray(0,width).toString("base64"),
      exact_receipt:{address:Number(address),width,requested_items:1,completed_items:1,primary_status:"Ok",cleanup_status:"Ok"}};
  }});
  board.protocol.capabilities=["memory_exact"];
  const live={connect:async()=>true,current:()=>true,board,adapter:{session:{phase:"attached",stop:0}}};
  const reads=[[0xf0000001,1],[0xf0000002,2]];
  bank.install(parseCmsisSvdXml(xml.replace("WIDE","BYTE").replace("<size>64</size><addressOffset>24","<size>8</size><addressOffset>1")
    .replace("<size>32</size><addressOffset>18","<size>16</size><addressOffset>2")));
  const {rows,version}=bank.search();
  for(const row of rows.slice(-2)){
    assert(!row.blocked);
    const result=await bank.read(live,row.id,version);
    assert.equal(result.rows.at(-1).value,row.size===8?0x81:0xfe81);
  }
  assert.equal(reads.length,0);
});
test("外设精确读取按地址、访问宽度和回执核对，错误时不预取也不重试",async()=>{
  const address=0xf00d0000;
  let calls=0,change={};
  const board=new Board({plan:{}},{call:async(name,options)=>{
    calls++;
    assert.equal(name,"memory_read");
    assert.deepEqual(options,{address:"0xF00D0000",path:"exact",width:4,length:4,format:"base64"});
    return {address,data:"AQIDBA==",exact_receipt:{address,width:4,requested_items:1,completed_items:1,
      primary_status:"Ok",cleanup_status:"Ok",current_item_may_have_taken_effect:false,cleanup_uncertain:false,...change}};
  }});
  await assert.rejects(board.readPeripheral(address),/固件/);
  board.protocol.capabilities=["memory_exact"];
  await assert.rejects(board.readPeripheral(address+1));
  assert.equal(calls,0);
  assert.equal(await board.readPeripheral(address),0x04030201);
  const invalid=[{width:2},{completed_items:0},{requested_items:2},{address:0},{primary_status:"Failed"},
    {cleanup_status:"Failed"},{cleanup_uncertain:true},{current_item_may_have_taken_effect:true}];
  for(change of invalid)await assert.rejects(board.readPeripheral(address),/未完整读取/);
  assert.equal(calls,1+invalid.length);
  assert.equal(board.protocol.peripheralReads,1);
});

test("Insight 的 SVD 访问标记保留读清零和写一清零语义，外设切换保留完整的搜索结果数",()=>{
  const bank=new PeripheralBank("Example");
  const svd=xml.replace("<name>CONFIG</name>", "<name>CONFIG</name><access>read-write</access><modifiedWriteValues>oneToClear</modifiedWriteValues>")
    .replace("<name>ACK</name>", "<name>ACK</name><access>read-only</access>")
    .replace("</peripherals>",'<peripheral derivedFrom="MODULE"><name>SECOND</name><baseAddress>0xF0010000</baseAddress></peripheral></peripherals>');
  bank.install(parseCmsisSvdXml(svd));
  const page=bank.search({group:1,query:"config"});
  assert.equal(page.total,1);
  assert.deepEqual(page.matches,[1,1]);
  assert.equal(page.rows[0].name,"SECOND.STAT");
  assert.equal(page.rows[0].fields[0].access,"W1C");
  assert.equal(bank.search({query:"SECOND.ACK"}).rows[0].access,"RC");
  assert.equal(bank.readings.size,0);
});


test("位域显示沿用 Insight 的位宽与十六进制格式",()=>{
  const {formatFieldRawValue}=require("../native/insight-memory.js");
  assert.equal(formatFieldRawValue(7,1),"1");
  assert.equal(formatFieldRawValue(8,4),"8");
  assert.equal(formatFieldRawValue(15,4),"0xF");
  assert.equal(formatFieldRawValue(15,9),"0x00F");
  assert.equal(formatFieldRawValue(1,32),"0x00000001");
  assert.equal(formatFieldRawValue(0xffffffff,32),"0xFFFFFFFF");
});


test("the peripheral catalogue belongs to Run and Debug, separate from the target navigator and CPU bank",()=>{
  const {views}=require("../package.json").contributes;
  assert.deepEqual(views.debug.map(v=>v.id),["probex.peripheralRegisters"]);
  assert.equal(views.debug[0].name,"%views.peripherals%");
  assert.deepEqual(views["probex-target"].map(v=>v.id),["probex.target"]);
  assert.deepEqual(views["probex-assistant"].map(v=>v.id),["probex.registers","probex.assistant"]);
});
test("peripheral selection and note recall never read the device, stale identities cannot read or cross sessions",async t=>{
  const {createPeripheralView}=require("../native/peripheral-view.cjs");
  const locale=require("../prototype/i18n.js");
  const bank=new PeripheralBank("Example");
  bank.install(parseCmsisSvdXml(xml));
  const messages=[],details=[],notes=[],reads=[];
  const views={send:(view,msg)=>messages.push([view,msg]),reveal:(_,id,msg)=>details.push([id,msg]),
    showTools:(_,__,msg)=>messages.push(["peripherals",msg]),showAI:(...args)=>notes.push(args)};
  const target={hardware:true,generation:18};
  const adapter={target,session:{phase:"attached",generation:18},ready:true,
    live:{data:{},peripherals:bank,current:()=>true,connect:async()=>true,board:{readPeripheral:async address=>{
      reads.push(address);
      return 0x80000000;
    }}}};
  adapter.live.adapter=adapter;
  adapter.instrument=async msg=>{
    adapter.live.data.peripherals=await bank.read(adapter.live,msg.id,msg.version);
    view.publish();
  };
  const view=createPeripheralView({views,getAdapter:()=>adapter});
  t.after(()=>{adapter.ready=false;view.publish();locale.apply("zh-CN","auto")});
  const send=(type,extra)=>view.receive({type,generation:18,version:bank.version,id:0,...extra});
  await send("ready");
  await send("peripheralPage",{query:"CONFIG",seq:1});
  assert.equal(messages.at(-1)[1].page.rows.length,1);
  await send("inspectPeripheral");
  assert.equal(details[0][0],"probex.instruments");
  assert.equal(details[0][1].register.name,"MODULE.STAT");
  assert.equal(details[0][1].reading,undefined);
  await send("readPeripheral",{generation:17});
  await send("readPeripheral",{version:bank.version-1});
  await send("citePeripheral");
  assert.equal(notes.length,0);
  assert.deepEqual(reads,[]);
  await send("readPeripheral");
  assert.deepEqual(reads,[0xf0000000]);
  await send("citePeripheral");
  assert.match(notes[0][0],/CONFIG=active/);
  const ref=notes[0][3];
  locale.apply("en");
  await send("locatePeripheral",ref);
  assert.equal(details[1][1].generation,18);
  assert.equal(details[1][1].reading.value,0x80000000);
  bank.install(parseCmsisSvdXml(xml));
  view.publish();
  await send("locatePeripheral",ref);
  await send("readPeripheral",ref);
  assert.equal(details.length,2);
  assert.deepEqual(reads,[0xf0000000]);
});
