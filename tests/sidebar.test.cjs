"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path");
const {catalog,sidebarState,sourcePreview,hasObject}=require("../native/sidebar.cjs");
const {buildTarget,bundledProject}=require("../native/targets.cjs");
const demo=()=>buildTarget({profile:"cm4"},bundledProject,7);
const key="src/control/motor_control.c";

test("左栏按 ELF 地址列出文件和函数，模型只拿光标附近的源码",()=>{
  const t=demo();
  t.files.delete("src/drivers/pwm.c");
  const result=catalog(t,{asRelativePath:p=>path.relative(bundledProject,p)});
  assert.equal(result.generation,7);
  assert.equal(result.files.length,t.lines.size);
  assert.equal(result.files.find(f=>f.name==="pwm.c").group,"待关联");
  assert.equal(result.files.find(f=>f.file===key).group,"src/control");
  assert(result.symbols.some(s=>s.name==="check_current" && s.file===key));
  const preview=sourcePreview(t,t.lines.get(key).get(128));
  assert.equal(preview.file,"motor_control.c");
  assert.match(preview.text,/128 +motor.fault/);
  assert.equal(preview.text.split("\n").length,11);
  assert.equal(sourcePreview(t,1),undefined);
});

test("仅附加时左侧只跟随浏览位置，不显示旧 PC 和采样末值",()=>{
  const target=demo();
  const pc=target.lines.get(key).get(128);
  const session={phase:"attached",scene:{pc,variables:{old:11}}};
  const live={data:{capture:{id:7,channels:["ticks"],rows:[[0,9],[1000,10]]}}};
  const result=sidebarState({target,session,live},pc);
  assert.deepEqual(result,{type:"state",generation:7,phase:"attached",file:key,line:128,pcFile:undefined});
});

test("浏览调用者时仍标出停机位置，变量、栈帧和断点由原生调试视图显示",()=>{
  const target=demo();
  const pc=target.lines.get(key).get(128);
  const session={phase:"paused",scene:{pc,frames:[{pc}],variables:{raw:11}},instructionBreaks:new Map([[pc,{}]])};
  const result=sidebarState({target,session},target.lines.get("src/drivers/pwm.c").get(54));
  assert.deepEqual(result,{type:"state",generation:7,phase:"paused",file:"src/drivers/pwm.c",line:54,pcFile:key});
  session.phase="running";
  assert.equal(sidebarState({target,session},pc).pcFile,undefined);
});

test("外部源码只折叠公共父目录，同名文件保留各自路径和跳转地址",()=>{
  const t=demo();
  const sample=[["user","src/task.c",10],["a","/sdk/arch/port/task.c",20],["b","/sdk/os/port/task.c",30]];
  t.files=new Map(sample.map(([key,file])=>[key,file]));
  t.lines=new Map(sample.map(([key,,address])=>[key,new Map([[7,address]])]));
  const {files}=catalog(t,{asRelativePath:p=>p});
  assert.deepEqual(files.map(f=>[f.name,f.group,f.address]),[
    ["task.c","src",10],["task.c","外部源码/arch/port",20],["task.c","外部源码/os/port",30]
  ]);
});

test("ELF 数据导航保留同名不同地址，限定当前镜像可浏览的数据区",()=>{
  const target={...demo(),hardware:true,plan:{memoryMap:[
    {start:0,end:64,type:"ram"},{start:64,end:256,type:"flash"},{start:256,end:512,type:"peripheral"}
  ]}};
  const entry={type:"OBJECT",name:"buffer",address:0,size:4};
  target.image={symbols:[entry,{...entry},{...entry,address:64},{...entry,address:256},
    {...entry,address:512},{...entry,type:"FUNC",address:4}]};
  const {objects}=catalog(target,{asRelativePath:p=>p});
  assert.deepEqual(objects,[{name:"buffer",address:0,size:4},{name:"buffer",address:64,size:4}]);
  for(const {name,address} of objects)assert.equal(hasObject(target,{generation:7,name,address}),true);
  for(const address of [4,256,512])assert.equal(hasObject(target,{generation:7,name:"buffer",address}),false);
  assert.equal(hasObject(target,{generation:6,name:"buffer",address:0}),false);
  assert.equal(hasObject(target,{generation:7,name:"other",address:0}),false);
});
