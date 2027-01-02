// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const theme=require("../native/theme.cjs");
const pref=require("../package.json").contributes.configuration.properties["probex.theme"];

test("Theme previews never change the workbench and cancellation restores all open views",async t=>{
  const subscriptions=[],written=[],sent=[];
  let choose,change,value="invalid",save=false;
  const disposable={dispose(){}};
  theme.activate({
    workspace:{
      getConfiguration(name){
        assert.equal(name,"probex");
        return {get:()=>value,update:async(k,v,scope)=>{written.push([k,v,scope]);value=v}};
      },
      onDidChangeConfiguration(fn){change=fn;return disposable}
    },
    ConfigurationTarget:{Global:1},
    commands:{registerCommand(id,fn){assert.equal(id,"probex.theme");choose=fn;return disposable}},
    window:{async showQuickPick(items,opt){
      assert.deepEqual(items.map(i=>i.value),pref.enum);
      opt.onDidSelectItem(items.find(i=>i.value==="paper"));
      if(save)return items.find(i=>i.value==="paper");
    }}
  },{subscriptions});
  t.after(()=>subscriptions.forEach(d=>d.dispose()));
  assert.equal(pref.default,"auto");
  function open(id,mode){
    let dispose;
    assert.equal(theme.bind({webview:{postMessage:m=>sent.push([id,m.theme])},onDidDispose:fn=>{dispose=fn}}),
      'data-probex-theme="'+mode+'"');
    return dispose;
  }
  const close=open(1,"auto");
  open(2,"auto");
  await choose();
  assert.deepEqual(sent.splice(0),[[1,"paper"],[2,"paper"],[1,"auto"],[2,"auto"]]);
  assert.deepEqual(written,[]);
  close();save=true;await choose();
  assert.deepEqual(sent.splice(0),[[2,"paper"]]);
  assert.deepEqual(written,[["theme","paper",1]]);
  open(3,"paper");
  value="pine";change({affectsConfiguration:k=>k==="probex.theme"});
  assert.deepEqual(sent,[[2,"pine"],[3,"pine"]]);
});

test("Custom themes keep text and controls readable against their backgrounds",()=>{
  const css=fs.readFileSync(require.resolve("../native/theme.css"),"utf8");
  function luminance(hex){
    const rgb=hex.match(/../g).map(c=>parseInt(c,16)/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
    return .2126*rgb[0]+.7152*rgb[1]+.0722*rgb[2];
  }
  for(const id of pref.enum.filter(id=>id!=="auto")){
    const block=css.split('body[data-probex-theme="'+id+'"] {')[1].split("}")[0];
    const colors=Object.fromEntries([...block.matchAll(/--px-(\w+):#([\da-f]{6})/g)].map(([,k,hex])=>[k,luminance(hex)]));
    for(const text of ["fg","dim","link","action"]){
      for(const bg of ["bg","field","surface"]){
        const a=colors[text],b=colors[bg];
        assert((Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=4.5,[id,text,bg].join(" "));
      }
    }
  }
});
