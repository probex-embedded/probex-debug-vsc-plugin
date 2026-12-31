"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {ruleFor,DataPoints}=require("../native/hardware-points.cjs");
const {Board}=require("../native/hardware.cjs");

test("命中次数遵循 Insight 语义，重复同步保留计数，编辑规则后重新计数",async()=>{
  for(const [hitCondition,expected] of [["3",[3,4,5]],["== 3",[3]],["% 2",[2,4]],
    ["$hit % 2 == 1",[1,3,5]],["< 2",[1]],["!= 3",[1,2,4,5]]]){
    let p=ruleFor({hitCondition});
    const visits=[];
    for(let i=1;i<=5;i++){
      p=ruleFor({hitCondition},p);
      if(await p.visit(assert.fail,assert.fail))visits.push(i);
    }
    assert.deepEqual(visits,expected);
    assert.equal(ruleFor({condition:"level"},p).hits,0);
  }
  for(const hitCondition of ["% 0","-1","% 5 == 6","9007199254740992","abc"])
    assert.throws(()=>ruleFor({hitCondition}));
});

test("日志点只在满足条件时取值，保留大括号，支持 hit、数组和指针",async()=>{
  const lines=[],seen=[];
  const rule=ruleFor({condition:"$hit > 1",logMessage:"{{{hit}}} {p->n} {samples[2]}"});
  for(let i=0;i<2;i++){
    assert.equal(await rule.visit(async expr=>{
      seen.push(expr);
      return ({"1 > 1":"0","2 > 1":"1","p->n":"42","samples[2]":"19"})[expr];
    },line=>lines.push(line)),false);
  }
  assert.deepEqual(lines,["{2} 42 19"]);
  assert.deepEqual(seen,["1 > 1","2 > 1","p->n","samples[2]"]);
  for(const logMessage of ["{","}","{ }","{a{b}}"])assert.throws(()=>ruleFor({logMessage}));
});

function watched(address=0x200000){
  const ops=[];
  const board=new Board({request:"attach"},{
    async call(method,args){ops.push(args);return {set:true,cleared:true}},
    close(){}
  });
  const adapter={board,session:{phase:"attached"},globals:new Map([["ticks",{name:"ticks",address,size:4}]])};
  return {points:new DataPoints(adapter),ops,board};
}

test("数据断点按当前 ELF 重新定位，只在更换访问方式时重新分配槽位，断开时释放",async()=>{
  const {points,ops,board}=watched();
  const info=points.info({name:"ticks",variablesReference:1});
  assert.equal(points.info({name:"ticks",variablesReference:2}).dataId,null);
  assert.deepEqual(info.accessTypes,["read","write","readWrite"]);
  assert.equal(ops.length,0);
  const spec={dataId:info.dataId,accessType:"write"};
  const first=await points.replace([spec]);
  assert.equal(first.breakpoints[0].verified,true);
  assert.equal(ops[0].wp_length,4);
  assert.equal(ops[0].wp_access_size,0);
  assert.deepEqual(await points.replace([spec]),first);
  await points.replace([{...spec,accessType:"readWrite"}]);
  await board.disconnect();
  assert.deepEqual(ops.map(e=>e.action),["set_wp","clear_wp","set_wp","clear_wp"]);
  assert.equal(ops[2].wp_mode,"read_write");
  const moved=watched(0x210000);
  await moved.points.replace([{...spec,accessType:"read"}]);
  assert.equal(moved.ops[0].address,"0x00210000");
  assert.equal(moved.ops[0].wp_mode,"read");
  await moved.points.replace([]);
  assert.equal(moved.board.watches.size,0);
});

test("只把同一次停机、同一条指令的确切触发或唯一访存证据交给数据断点",async()=>{
  const {points}=watched();
  await points.replace([{dataId:"global:ticks",accessType:"write"}]);
  const obs={reason:"trigger_hit",pc:0x400,stop_id:13};
  const access={hart:0,pc:0x400,read:false,write:true,size:4,address:0x200000};
  const attr={type:"inferred",point:0x200000,access};
  const match=(attribution=attr,id=13)=>points.match(obs,{stop:{id,event:{reason:obs.reason,pc:obs.pc,hart:0,attribution}}});
  assert.equal((await match()).point.name,"ticks");
  assert.equal((await match({type:"attributed",point:attr.point,slot:2})).point.name,"ticks");
  assert.equal(await match(attr,12),undefined);
  for(const type of ["unavailable","stolen","ambiguous"])assert.equal(await match({...attr,type}),undefined);
  for(const a of [undefined,{...access,read:true,write:false},{...access,hart:1},
    {...access,pc:0x402},{...access,address:0x200004}])
    assert.equal(await match({...attr,access:a}),undefined);
});

test("槽位不足单独报告，清除失败保留跟踪，后续可以重试",async()=>{
  const {points,board}=watched();
  points.adapter.globals.set("time",{name:"time",address:0x200004,size:4});
  const specs=[{dataId:"global:ticks"},{dataId:"global:time"}];
  let canClear=false;
  board.client.call=async (_,args)=>{
    if(args.action==="set_wp" && board.watches.size)throw Error("硬件槽位已满");
    return {set:true,cleared:canClear};
  };
  const {breakpoints}=await points.replace(specs);
  assert.equal(breakpoints[0].verified,true);
  assert.equal(breakpoints[1].verified,false);
  assert.match(breakpoints[1].message,/槽位/);
  await assert.rejects(points.replace([]),/移除数据断点/);
  assert.equal(points.active.size,1);
  assert.equal(board.watches.size,1);
  canClear=true;
  await points.replace([]);
  assert.equal(points.active.size,0);
  assert.equal(board.watches.size,0);
});

test("函数断点消除同址重复符号，按文件区分静态函数，支持 C++ 重载签名与原始名",()=>{
  const {functionEntry}=require("../native/hardware-points.cjs");
  const {demangleCppSymbol}=require("../native/insight-live.cjs");
  const t={byAddress:new Map([[0,{file:"src/a.c"}],[2,{file:"lib/a.c"}],[4,{}],[8,{}]])};
  const cpp=(name,address)=>({name,address,displayName:demangleCppSymbol(name)});
  const syms=[{name:"update",address:0},{name:"update",address:0},{name:"update",address:2},
    {name:"eliminated",address:12},cpp("_ZN3foc4stepEf",4),cpp("_ZN3foc4stepEi",8)];
  const resolve=name=>functionEntry(t,syms,{name});
  assert.equal(resolve("src/a.c!update"),0);
  assert.equal(resolve("lib\\a.c!update"),2);
  for(const name of ["a.c!update","update","foc::step"])assert.throws(()=>resolve(name),/同名/);
  assert.equal(resolve("foc::step(float)"),4);
  assert.equal(resolve("foc::step(int)"),8);
  assert.equal(resolve("_ZN3foc4stepEf"),4);
  assert.throws(()=>resolve("eliminated"),/找不到/);
  assert.throws(()=>resolve(""),/请输入/);
});
