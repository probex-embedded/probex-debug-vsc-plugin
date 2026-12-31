"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {planLoads}=require("../native/memory-map.cjs");
const view=require("../native/segment-view.js");
const format=require("../native/insight-memory.js");
const {exportMemory}=require("../native/exports.cjs");
const memoryMap=[{name:"storage",type:"flash",start:0,end:0x4000},
  {name:"work",type:"ram",start:0x20000000,end:0x20000100}];
const image={memoryMap,...planLoads(memoryMap,[
  {index:1,type:1,paddr:0,vaddr:0x20000000,memsz:48,filesz:18,flags:5},
  {index:2,type:1,paddr:0x20000040,vaddr:0x20000040,memsz:32,filesz:32,flags:6}
],0x20000000)};

test("内存映射按相同段内偏移找到初始值或运行地址，零地址可导航，零填充不生成装载地址",()=>{
  for(const n of [0,15,17]){
    const ref={index:1,run:0x20000000+n,load:n};
    assert.deepEqual(view.locate(image,n).offsets,[ref]);
    assert.deepEqual(view.locate(image,ref.run).offsets,[ref]);
  }
  assert.deepEqual(view.locate(image,0x20000012).offsets,[{index:1,run:0x20000012,load:null}]);
  assert.deepEqual(view.locate(image,0x20000040).offsets,[{index:2,run:0x20000040,load:0x20000040}]);
  assert.equal(view.locate(image,0x20000100),undefined);
  assert.match(view.table(image,true,0x20000000),/装载于 <button .*?data-value="0"/);
  assert.doesNotMatch(view.table(image),/button/);
  assert.match(view.summary(image),/Flash · STORAGE.*18 B.*RAM · WORK.*32 B/);
});
test("内存翻页不跨内存区，末尾保留选中地址",()=>{
  assert.deepEqual(view.page(image,0,128),{start:0,selection:0});
  assert.deepEqual(view.page(image,0x200000ff,128),{start:0x20000080,selection:0x200000ff});
  assert.equal(view.page(image,0,128,-1),undefined);
  assert.equal(view.page(image,0x20000080,128,1),undefined);
  assert.equal(view.page(image,0x20000100,128),undefined);
  assert.equal(view.page(image,null,256),undefined);
  assert.deepEqual(view.page(image,0x2000007f,128,1),{start:0x20000080,selection:0x20000080});
});
test("Insight 内存输入优先 ELF 符号，支持字节序与浮点值",()=>{
  const names=[{name:"adc",value:0},{name:"dead",value:0x20000020}];
  for(const [s,n] of [["adc",0],["dead",0x20000020],["0xADC",0xadc],["8000_0000",0x80000000],["0xab__cd",null],["g",null],["100000000",null]])
    assert.equal(format.parseMemoryAddressInput(s,names),n);
  const bytes=[0,0,128,63];
  assert.equal(format.formatWord32(bytes,"f32",true),"1.000");
  assert.equal(format.formatWord32(bytes,"u32",false),"0000803f");
  assert.equal(format.formatU16(128,63,false),"803f");
  assert.equal(format.formatU16(128,63,true),"3f80");
});
test("按采集时原始字节保存内存窗口，格式和字节序不改变文件内容",async()=>{
  const m={address:0x12345,bytes:[0,128,255,34,...Array(13).fill(3)]};
  const model={elfPath:"/a/prog.elf"};
  for(const ext of ["bin","txt"]){
    let data;
    const vs={Uri:{file:path=>({path}),joinPath:(u,p)=>({path:u.path+"/"+p})},window:{
      showSaveDialog:async({defaultUri})=>{assert.equal(defaultUri.path,"/a/prog-memory-00012345.bin");return {path:"/tmp/test."+ext}},
      setStatusBarMessage(){}},workspace:{fs:{writeFile:async(_,b)=>{data=b}}}};
    await exportMemory(vs,model,m);
    if(ext==="bin")assert.deepEqual([...data],m.bytes);
    else assert.match(data.toString(),/^0x00012345  00 80 FF 22 .*?\n0x00012355  03\n$/);
  }
});


test("内存选择包含代码、常量和链接符号，相同符号的不同地址不能猜，越界符号略过",()=>{
  const {mappedSymbols}=require("../native/memory-map.cjs");
  const entries=mappedSymbols(memoryMap,[{name:"start",address:0},{name:"start",address:0},
    {name:"lookup_table",address:96},{name:"__heap_start",address:0x20000044},
    {name:"adc",address:0x20000020},{name:"adc",address:0x20000040},{name:"beyond",address:0x20000100}]);
  assert.equal(entries.get("start"),0);
  assert.equal(entries.get("lookup_table"),96);
  assert.equal(entries.get("__heap_start"),0x20000044);
  assert.equal(entries.has("beyond"),false);
  assert.equal(entries.get("adc"),null);
  assert.equal(format.parseMemoryAddressInput("adc",Array.from(entries,([name,value])=>({name,value}))),null);
});


test("Insight 示波器保留大整数游标、直流偏置上的微小变化和负数刻度",()=>{
  const tick=format.formatAxisTick;
  for(const n of [19972719,19972889,0xffffffff,-2147483648,0]){
    assert.equal(tick(n),String(n));
  }
  for(const [low,step] of [[19972719,127.75],[1e8,0.0001],[-1e8,0.002],[1e-16,1e-23]]){
    const marks=Array.from({length:5},(_,k)=>Number(tick(low+k*step,step)));
    assert(marks.every((m,k)=>!k || m>marks[k-1]));
    assert(marks.every((m,k)=>Math.abs(m-(low+k*step))<step/10));
  }
});

test("打开 ELF 前可对照所选开发板的内存容量，没有旧文件的装载信息",()=>{
  const {boardMemoryMap}=require("../native/plan.cjs");
  const first=view.table(boardMemoryMap("hpm6750evk2"));
  assert.match(first,/目标内存映射.*SDRAM.*0x41FFFFFF.*32 MiB/);
  assert.doesNotMatch(first,/装载地址|运行地址|无文件数据/);
  const second=view.table(boardMemoryMap("hpm6750evkmini"));
  assert.match(second,/SDRAM.*0x40FFFFFF.*16 MiB/);
  assert.doesNotMatch(second,/0x41FFFFFF/);
});


test("从数据符号进入内存时按确切地址和宽度选中，同名变量不猜测位置",()=>{
  const {mappedSymbols,memoryLocation}=require("../native/memory-map.cjs");
  const symbols=[{type:"OBJECT",name:"index",size:1,address:0x200000ff},
    {type:"OBJECT",name:"index",size:2,address:0}];
  const resolve=name=>name==="adc.volts"?{address:0x20000040,size:4,type:"f32"}:undefined;
  const target={generation:8,image:{symbols,addressSymbols:mappedSymbols(memoryMap,symbols),bindingInfo:{resolve}}};
  assert.equal(memoryLocation(target,"index").address,undefined);
  for(const [name,at,expected] of [["index",0,2],["index",0x200000ff,1],["adc.volts",undefined,"f32"]]){
    const location=memoryLocation(target,name,at);
    const page=view.page(image,location.address,128);
    assert.equal(location.generation,8);
    assert.equal(page.selection,at??0x20000040);
    assert.equal(view.cellFormat(page,128,location),expected);
  }
  assert.equal(view.cellFormat(view.page(image,0x200000ff,128),128),1);
  assert.equal(view.cellFormat(view.page(image,0x200000fc,128),128),4);
});
