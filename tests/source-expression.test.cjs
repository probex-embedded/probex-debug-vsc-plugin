// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {expressionAt,sourceHovers}=require("../native/source-expression.cjs");

test("悬停沿用 Insight 成员路径，选中窗口只包含求值所需的源码",()=>{
  const line="  result = device -> ports [ 12 ] . mode + sample.value;";
  for(const [word,expr] of [["result","result"],["device","device"],["ports","device->ports"],["12","device->ports[12]"],
    ["mode","device->ports[12].mode"],["value","sample.value"]]){
    const item=expressionAt(line,line.indexOf(word));
    assert.equal(item.expression,expr);
    assert.equal(line.slice(item.start,item.end).replace(/\s/g,""),expr);
  }
  for(const [text,token] of [
    ["ready ? rise : fall",":"],["bus->status",">"],["p.x","."],["0x4800", "x"],["read(data)","read"],
    ["select()->count","count"],["(p + 1)->status","status"],["bus[i++].mode","mode"],
    ["f(\"a.gain\")","gain"],["/* check.value */", "check"],["foo // bar", "bar"],["unit::port","port"]
  ])assert.equal(expressionAt(text,text.indexOf(token)),undefined,text);
});

test("原生悬停仅在所选 ProbeX 栈帧、已关联源码中提供，退出会话时释放",()=>{
  let provider,listener,installed=0,removed=0,active;
  const vscode={
    languages:{registerEvaluatableExpressionProvider(selector,p){
      assert.deepEqual(selector,["c","cpp"]);provider=p;installed++;
      return {dispose(){removed++;provider=undefined}};
    }},
    debug:{onDidChangeActiveDebugSession(fn){listener=fn;return {dispose(){listener=null}}}},
    Range:class {constructor(...args){this.args=args}},
    EvaluatableExpression:class {constructor(range,expression){Object.assign(this,{range,expression})}}
  };
  const hooks=sourceHovers(vscode,()=>active,doc=>doc.linked);
  hooks.sync();
  assert.equal(installed,0);
  active={session:{phase:"paused",scene:{selectedFrame:1,variables:{errors:4}}},
    target:{image:{addressSymbols:new Map([["index",0],["dup",null]])}},globalSymbol:()=>undefined,
    debugInfo:{frames:[{items:[{name:"packet"}]},{items:[{name:"port"}]}]}};
  listener();hooks.sync();
  assert.equal(installed,1);
  const hover=(text,character=0,linked=true)=>provider.provideEvaluatableExpression({linked,lineAt:()=>({text})},{line:9,character});
  assert.equal(hover("packet"),undefined);
  assert.equal(hover("port",0,false),undefined);
  assert.equal(hover("port->state",7).expression,"port->state");
  assert.deepEqual(hover("port->state",7).range.args,[9,0,9,11]);
  assert.equal(hover("index").expression,"index");
  assert.equal(hover("dup"),undefined);
  assert.equal(hover("errors").expression,"errors");
  active.session.scene.selectedFrame=0;
  assert.equal(hover("port->state",7),undefined);
  assert.equal(hover("packet").expression,"packet");
  active.session.phase="running";
  assert.equal(hover("packet"),undefined);
  active=undefined;listener();hooks.dispose();
  assert.equal(removed,1);
  assert.equal(listener,null);
});
