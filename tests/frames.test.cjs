"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {frameLabel,activeFrame}=require("../native/frames.cjs");
test("相同地址的递归层用帧序号和可用形参区分，保留中断与 C++ 签名",()=>{
  const frame={function:"f",locals:[{name:"x",value:"0",parameter:true},{name:"hidden",value:"33"}]};
  assert.equal(frameLabel(frame,2),"#2 f(x=0)");
  frame.locals[0].unavailable="outsideRange";
  assert.equal(frameLabel(frame,3),"#3 f(x=?)");
  assert.equal(frameLabel({function:"ns::f(int)",interrupt:0,locals:frame.locals},0),"#0 IRQ 0 · ns::f(int) · x=?");
  assert.equal(frameLabel({function:"0xFF000080"},2),"#2 0xFF000080");
});
function setup(){
  const session={id:"A"};
  const frames=[{id:18,address:0x30},{id:19,address:0x34},{id:20,address:0x34}];
  const adapter={target:{hardware:true},debugInfo:{frames},session:{phase:"paused"}};
  const select=(frameId,id=session.id)=>activeFrame(session,adapter,{session:{id},frameId});
  return {adapter,select,frames};
}
test("按 VS Code 的帧 ID 跟随同地址递归调用，切回内层时仍选中原帧",()=>{
  const {select,frames}=setup();
  assert.equal(select(19),frames[1]);
  assert.equal(select(20),frames[2]);
  assert.equal(select(18),frames[0]);
});
test("切换线程、继续运行或到达下一停机位置后不采用过期的栈帧",()=>{
  const {adapter,select}=setup();
  assert.equal(select(19,"B"),undefined);
  assert.equal(select(undefined),undefined);
  adapter.session.phase="running";
  assert.equal(select(19),undefined);
  adapter.session.phase="paused";
  adapter.debugInfo.frames=[{id:21,address:0x34}];
  assert.equal(select(19),undefined);
  assert.equal(select(21),adapter.debugInfo.frames[0]);
});
