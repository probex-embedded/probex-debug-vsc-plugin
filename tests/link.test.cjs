"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CodeLink } = require("../native/link.cjs");
const { buildTarget, bundledProject } = require("../native/targets.cjs");
const { ImageSession, RecordedSession } = require("../native/playback.cjs");

function setup(local = false) {
  const demo = buildTarget({profile:"cm4"},bundledProject,1);
  const target = local ? buildTarget({profile:"cm4",request:"attach"},null,2,demo.image) : demo;
  const session = local ? new ImageSession(target) : new RecordedSession(target);
  const key = demo.byAddress.get(0x10001234).file;
  const messages = [], handlers = {};
  const file = fsPath=>({scheme:"file",fsPath,toString:()=>fsPath});
  const doc = {fileName:demo.files.get(key),uri:file(demo.files.get(key)),isDirty:false,
    getText:()=>demo.sources.get(key),lineCount:160,lineAt:line=>({range:{line},firstNonWhitespaceCharacterIndex:4})};
  const editor = {document:doc,viewColumn:1,revealRange(){},
    setDecorations(type,data){this.hint=data[0]?.renderOptions.after.contentText}};
  const api = {
    Uri:{file}, ThemeColor:class {}, TextEditorSelectionChangeKind:{Mouse:1,Keyboard:2},
    Position:class {constructor(line){this.line=line}},Range:class {constructor(start){this.start=start}},
    TextEditorRevealType:{InCenter:1}, ViewColumn:{One:1,Two:2},
    Location:class {constructor(uri,start){this.uri=uri;this.range={start}}},
    SourceBreakpoint:class {constructor(location){this.location=location;this.enabled=true}},
    window:{visibleTextEditors:[editor],createTextEditorDecorationType(){},showTextDocument:async()=>editor,
      showOpenDialog:async()=>[doc.uri],onDidChangeTextEditorSelection:cb=>handlers.selection=cb},
    workspace:{textDocuments:[doc],openTextDocument:async()=>doc,fs:{stat:async()=>({size:256})},
      onDidChangeTextDocument:cb=>handlers.change=cb,onDidOpenTextDocument(){}},
    debug:{breakpoints:[],onDidChangeBreakpoints:cb=>handlers.points=cb,
      addBreakpoints(b){this.breakpoints.push(...b);handlers.points()},
      removeBreakpoints(b){this.breakpoints=this.breakpoints.filter(p=>!b.includes(p));handlers.points()}}
  };
  const link = new CodeLink({subscriptions:[]},{send:(_,m)=>messages.push(m)},api);
  link.attach(target,session);
  const select = (line,kind)=>handlers.selection({textEditor:editor,selections:[{active:{line:line-1}}],kind});
  return {link,target,key,session,doc,editor,handlers,messages,select};
}

test("同一源码行的第二条指令在双向定位时保持选中，浏览不改变 PC", async ()=>{
  const {link,session,messages,editor,select}=setup();
  link.focus=0x10001236;
  await link.reveal(link.focus);
  select(128);
  select(128,1);
  assert.equal(messages.at(-1).address,0x10001236);
  assert.match(editor.hint,/0x10001236.*2\/2/);
  assert.equal(session.scene.pc,0x10001234);
  select(127,1);
  assert.equal(messages.at(-1).address,0x1000122c);
  session.land({cursor:session.cursor+1,reason:"指令单步"});
  link.state(true,session.scene.pc);
  select(128);
  assert.equal(messages.at(-1).pc,0x10001236);
  assert.match(editor.hint,/0x10001236.*2\/2/);
});

test("原生行断点与精确指令点独立增删", async ()=>{
  const {link,session,messages}=setup();
  session.instructionBreaks.set(0x10001236,{id:42});
  await link.toggle(0x10001234);
  assert.deepEqual(messages.at(-1).breakpoints,[0x10001234]);
  assert.deepEqual(messages.at(-1).instructionBreaks,[0x10001236]);
  await link.toggle(0x10001234);
  assert.deepEqual(messages.at(-1).breakpoints,[]);
  assert.deepEqual(messages.at(-1).instructionBreaks,[0x10001236]);
});

test("编辑源码标识映射变化，撤销后恢复指令标签", ()=>{
  const {handlers,doc,messages,editor}=setup();
  doc.isDirty=true;
  handlers.change({document:doc});
  assert.equal(messages.at(-1).changed,true);
  assert.match(editor.hint,/源码已改动/);
  doc.isDirty=false;
  handlers.change({document:doc});
  assert.equal(messages.at(-1).changed,false);
  assert.match(editor.hint,/0x10001234/);
});

test("本地 ELF 手工关联后同步 DAP 路径和源码断点", async ()=>{
  const {link,key,target,doc,messages}=setup(true);
  await link.toggle(0x10001234);
  assert.equal(target.files.get(key),doc.fileName);
  assert.equal(target.paths[key],doc.fileName);
  assert.deepEqual(messages.at(-1).breakpoints,[0x10001234]);
});

test("仅附加沿用打开的源码行，不制造停机 PC，切换到同一行第二条指令仍有效",async()=>{
  const {link,target,editor,messages,select}=setup();
  const session={phase:"attached",scene:{phase:"attached"}};
  editor.selection={active:{line:127}};
  link.attach(target,session);
  assert.equal(link.focus,0x10001234);
  assert.equal(messages.at(-1).address,0x10001234);
  assert.equal(messages.at(-1).pc,null);
  assert.match(editor.hint,/0x10001234.*1\/2/);
  link.focus=0x10001236;
  await link.reveal(link.focus);
  select(128);
  assert.equal(link.focus,0x10001236);
  assert.equal(session.scene.pc,undefined);
});

test("编辑器内容不冒充编译时源码",()=>{
  const {sourceAt,provenance}=require("../native/source-index.cjs");
  const file="code.c",row={file,line:1};
  const t={sources:new Map([[file,"abc"]]),sourceStatus:new Map(),image:{monitor:{}}};
  assert.deepEqual(sourceAt(t,row),{source_status:"unknown",editor_statement:"abc"});
  t.image.monitor.sourceVersions={[file]:{md5:"900150983cd24fb0d6963f7d28e17f72"}};
  t.sourceStatus.set(file,provenance(t,file,"abc"));
  assert.equal(sourceAt(t,row).build_statement,"abc");
  t.sources.set(file,"updated");
  t.sourceStatus.set(file,provenance(t,file,"updated",true));
  assert.deepEqual(sourceAt(t,row),{source_status:"edited",editor_statement:"updated"});
});
