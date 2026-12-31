// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const os=require("node:os"),fs=require("node:fs/promises"),path=require("node:path");
const locale=require("../prototype/i18n.js");
const {parseCmsisSvdXml}=require("../native/insight-live.cjs");
const {PeripheralBank}=require("../native/peripherals.cjs");
const {label,access}=require("../native/svd-display.js");
const {decodeXml,optionsFor}=require("../native/svd-text.cjs");
test.afterEach(()=>locale.apply("zh-CN","auto"));

const xml=`<device><name>External</name><peripherals>
<peripheral><name>PORT</name><description>Digital port</description><baseAddress>0x40001000</baseAddress>
<registers>
  <register><name>CTRL</name><description>Control register</description><addressOffset>0</addressOffset>
  <fields><field><name>MODE</name><description>Port mode
0: Disabled
1: Enabled</description><bitOffset>4</bitOffset><bitWidth>1</bitWidth></field>
  <field><name>EDGE</name><description>触发边沿 &amp; trigger</description><bitOffset>0</bitOffset><bitWidth>2</bitWidth>
    <enumeratedValues><enumeratedValue><name>RISING</name><value>1</value><description>Rising edge</description></enumeratedValue>
    <enumeratedValue><name>FALLING</name><value>2</value><description>下降沿</description></enumeratedValue></enumeratedValues>
  </field></fields></register>
  <register derivedFrom="CTRL"><name>ALIAS</name><addressOffset>4</addressOffset></register>
  <register><name>FLAG</name><addressOffset>8</addressOffset><readAction>clear</readAction></register>
</registers></peripheral>
<peripheral derivedFrom="PORT"><name>NEXT</name><baseAddress>0x50001000</baseAddress></peripheral>
</peripherals></device>`;
test("XML byte order and declared encoding preserve SVD text independently of the interface locale",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"probex-svd-encoding-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"device.svd");
  const bank=new PeripheralBank("External");
  const wide='<?xml version="1.0" encoding="UTF-16"?>'+xml;
  const content=Buffer.from(wide,"utf16le");
  for(const bytes of [
    Buffer.from("\ufeff"+xml),content,Buffer.from(content).swap16(),
    Buffer.from("\ufeff"+wide,"utf16le"),Buffer.from("\ufeff"+wide,"utf16le").swap16()
  ]){
    await fs.writeFile(file,bytes);
    await bank.open(file);
    assert.equal(bank.search({query:"下降沿"}).total,4);
    assert.equal(bank.describe(0).fields.find(f=>f.name==="EDGE").description,"触发边沿 & trigger");
  }
  const declared='<?xml version="1.0" encoding="gb18030"?><description>';
  assert.equal(decodeXml(Buffer.concat([Buffer.from(declared),Buffer.from("d6d0cec4","hex"),Buffer.from("</description>")])),
    declared+"中文</description>");
  const previous=bank.version;
  await fs.writeFile(file,Buffer.from([0x3c,0x81,0x3e]));
  locale.apply("en");
  await assert.rejects(bank.open(file),/Cannot read the SVD as utf-8/);
  await fs.writeFile(file,"<device><register></field></device>");
  await assert.rejects(bank.open(file),/Unexpected closing tag <\/field>/);
  await fs.writeFile(file,xml.replace("0x40001000","寄存器"));
  await assert.rejects(bank.open(file),error=>{
    assert.equal(error.message,"Invalid SVD address: 寄存器");
    locale.apply("zh-CN");
    assert.equal(locale.text.render(error.diagnostic),"SVD 地址无效: 寄存器");
    return true;
  });
  assert.equal(bank.version,previous);
  assert.equal(bank.search({query:"下降沿"}).total,4);
  assert.equal(bank.readings.size,0);
});
test("both locales present exactly the same XML register, field and enum descriptions on a derived register",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"probex-svd-text-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"device.svd");
  await fs.writeFile(file,xml);
  const bank=new PeripheralBank("Example");
  await bank.open(file);
  assert.equal(bank.info.groups[0].description,"Digital port");
  const reg=bank.search({query:"NEXT.ALIAS 下降沿"}).rows[0];
  assert.equal(reg.address,0x50001004);
  assert.equal(reg.description,"Control register");
  const [mode,edge]=reg.fields;
  assert.equal(mode.description,"Port mode\n0: Disabled\n1: Enabled");
  assert.equal(label(mode,{value:1}),"Enabled");
  assert.equal(label(mode,{value:0}),"Disabled");
  assert.equal(label(edge,{value:2}),"FALLING");
  assert.equal(edge.description,"触发边沿 & trigger");
  assert.equal(edge.enumeratedValues[1].description,"下降沿");
  assert.equal(access("W1C"),"写 1 清零");
  locale.apply("en");
  assert.equal(access("W1C"),"Write 1 to clear");
  assert.deepEqual(bank.describe(reg.id),reg);
  assert.equal(bank.readings.size,0);
  assert.equal(bank.search({query:"下降沿"}).total,4);
  assert.equal(bank.search({query:"Rising edge"}).total,4);
  const flag=bank.search({query:"PORT.FLAG"}).rows[0];
  assert(flag.blocked);
  assert.equal(flag.fields,undefined);
  assert.equal(flag.description,"");
  assert.equal(flag.reset,undefined);
  assert.equal(reg.reset,undefined);
});
test("an explicitly declared zero differs from an unspecified reset and can be inherited",()=>{
  const bank=new PeripheralBank("External");
  bank.install(parseCmsisSvdXml(xml.replace("<name>CTRL</name>","<name>CTRL</name><resetValue>0</resetValue>")));
  assert.deepEqual(bank.search().rows.map(r=>r.reset),[0,0,undefined,0,0,undefined]);
  bank.install(parseCmsisSvdXml(xml.replace("<peripherals>","<resetValue>0x10</resetValue><peripherals>")));
  assert.deepEqual(bank.search().rows.map(r=>r.reset),[16,16,16,16,16,16]);
});
test("bus documentation remains multiline rather than classifying each wire as a whole-field choice",()=>{
  const bank=new PeripheralBank("Example");
  const raw="Status for each bit\n0: Idle\n1: Active";
  const edited=xml.replace("Port mode\n0: Disabled\n1: Enabled",raw).replace("<bitWidth>1<","<bitWidth>8<");
  bank.install(parseCmsisSvdXml(edited));
  const f=bank.describe(0).fields[0];
  assert.equal(f.description,raw);
  assert.equal(f.enumeratedValues,undefined);
  assert.equal(label(f,{value:1}),undefined);
});
test("array and cluster documentation retains Unicode, markup, indentation and literal placeholder text",()=>{
  const bank=new PeripheralBank("Any");
  const doc="控制寄存器 <&> {0}\nvalid when MODE = 0\n  0: 停止\n  1: run";
  const svd=xml.replace("<register><name>CTRL</name><description>Control register</description>",
    '<cluster><dim>2</dim><dimIncrement>0x100</dimIncrement><name>UNIT[%s]</name><addressOffset>0</addressOffset>'+
    '<register><name>CTRL</name><description><![CDATA['+doc+']]></description>')
    .replace("Rising edge","__proto__").replace("</registers>","</cluster></registers>");
  bank.install(parseCmsisSvdXml(svd));
  const hit=bank.search({query:"NEXT. valid MODE"});
  assert.equal(hit.total,4);
  assert.deepEqual(hit.rows.map(r=>r.name),["NEXT.UNIT[0].CTRL","NEXT.UNIT[0].ALIAS","NEXT.UNIT[1].CTRL","NEXT.UNIT[1].ALIAS"]);
  for(const r of hit.rows){
    assert.equal(r.description,doc);
    assert.equal(r.fields[1].enumeratedValues[0].description,"__proto__");
  }
  locale.apply("en");
  assert.deepEqual(bank.search({query:"NEXT. valid MODE"}),hit);
});
test("word values, zero-padded binary codes, repeated mode tables and explicit enum definitions stay distinct",()=>{
  const english="Select source\n00: Off\n01: Low\n10: High\n11: Any";
  const field={description:english,lsb:3,msb:4};
  const view={...field,enumeratedValues:optionsFor(field)};
  assert.deepEqual(view.enumeratedValues.map(v=>[v.value,v.description]),
    [[0,"Off"],[1,"Low"],[2,"High"],[3,"Any"]]);
  assert.equal(label(view,{value:2}),"High");
  const declared=[{name:"RAW",description:"Raw event",value:2}];
  assert.equal(optionsFor({...field,enumeratedValues:declared}),declared);
  const decimal={description:"00: Off\n01: Low\n10: High\n11: Any",msb:3,lsb:0};
  assert.deepEqual(optionsFor(decimal).map(v=>v.value),[0,1,10,11]);
  const multiple={...field,description:"1.8V\n00: A\n01: B\n3.3V\n00: X\n01: Y"};
  assert.equal(optionsFor(multiple),undefined);
  const bus={...field,description:"Each bit is an input\n0: Low\n1: High"};
  assert.equal(optionsFor(bus),undefined);

});

test("read and write enum prose shares a selector without attaching write effects to a sample",()=>{
  const sets=`<enumeratedValues><name>Actions</name><usage>write</usage>
      <enumeratedValue><name>CLEAR</name><value>0x1</value><description>写 1 清除</description></enumeratedValue>
    </enumeratedValues><enumeratedValues><name>Events</name><usage>read</usage>
      <enumeratedValue><name>SEEN</name><value>0x1</value><description>Event seen</description></enumeratedValue>
      <enumeratedValue><name>GROUP</name><value>#1x</value><description>Other events</description></enumeratedValue>
      <enumeratedValue><name>NONE</name><isDefault>true</isDefault><description>No event</description></enumeratedValue>
    </enumeratedValues>`;
  const svd=xml.replace(/<enumeratedValues>[\s\S]*?<\/enumeratedValues>/,sets)
    .replace("</fields>",'<field><name>ACK</name><bitOffset>8</bitOffset><bitWidth>2</bitWidth>'+
      '<enumeratedValues derivedFrom="Actions"/></field></fields>');
  const bank=new PeripheralBank("Any");
  bank.install(parseCmsisSvdXml(svd));
  const {fields}=bank.search({query:"NEXT.ALIAS 清除"}).rows[0];
  const event=fields.find(f=>f.name==="EDGE");
  const writeOnly=fields.find(f=>f.name==="ACK");
  assert.deepEqual(event.enumeratedValues.map(v=>[v.usage,v.name,v.rawValue,v.description]),[
    ["write","CLEAR","0x1","写 1 清除"],["read","SEEN","0x1","Event seen"],
    ["read","GROUP","#1x","Other events"],["read","NONE",undefined,"No event"]
  ]);
  assert.equal(label(event,{value:1}),"SEEN");
  assert.equal(label(event,{value:3}),"GROUP");
  assert.equal(label(event,{value:0}),"NONE");
  assert.equal(label(event),undefined);
  assert.equal(label(writeOnly,{value:1}),undefined);
  assert.equal(writeOnly.enumeratedValues[0].description,"写 1 清除");
  assert.equal(bank.readings.size,0);
});
