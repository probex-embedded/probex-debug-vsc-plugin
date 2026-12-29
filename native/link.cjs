"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const path = require("node:path");
const { trace, hex } = require("../prototype/session.js");
const {locations,provenance}=require("./source-index.cjs");
const { basename } = require("./targets.cjs");

const canonical = p => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);

// The editor reports only a line for many selections. Preserve the specific
// instruction on a round trip, even when the line has several ranges.
function addressForLine(addresses, focus, pc, fromDebugger) {
  if (!addresses?.length) return;
  if (fromDebugger && addresses.includes(pc)) return pc;
  if (addresses.includes(focus)) return focus;
  return addresses.includes(pc) ? pc : addresses[0];
}

class CodeLink {
  constructor(context, views, vscode = require("vscode")) {
    this.vscode = vscode;
    this.views = views;
    this.workspaceState=context.workspaceState;
    this.hint = vscode.window.createTextEditorDecorationType({ after:{
      margin:"0 0 0 2em",color:new vscode.ThemeColor("editorCodeLens.foreground"),fontStyle:"italic"
    }});
    context.subscriptions.push(this.hint,
      vscode.window.onDidChangeTextEditorSelection(e=>{
        const key = this.keyOf(e.textEditor.document);
        if (!key || !e.selections.length) return;
        const line = e.selections[0].active.line+1;
        // Debugger positioning is already represented by the stopped event. A
        // redirect from assembly must preserve the exact instruction selected.
        const external = e.kind === vscode.TextEditorSelectionChangeKind.Mouse ||
                         e.kind === vscode.TextEditorSelectionChangeKind.Keyboard;
        const redirected = !external && this.redirect?.file === key && this.redirect.line === line;
        const pc = this.session?.phase==="paused" ? this.session.scene.pc : undefined;
        const scene=this.session?.scene;
        const selected=pc!=null && scene.selectedFrameId!=null ? (scene.savedStack??scene.frames)?.[scene.selectedFrame] : null;
        const frameAddress=selected && selected.file===key && selected.line===line ? Number(selected.pc) : pc;
        const address = redirected ? this.redirect.address :
          addressForLine(this.target.lineAddresses.get(key)?.get(line),this.focus,frameAddress,!external);
        this.redirect = undefined;
        if (address != null) {
          const atStop = !external && pc === address;
          if (!redirected && !atStop) this.state(false,address);
          this.decorate(e.textEditor, this.target.byAddress.get(address));
        } else e.textEditor.setDecorations(this.hint,[]);
      }),
      vscode.workspace.onDidChangeTextDocument(e=>{
        const key = this.keyOf(e.document);
        if (key) this.updateSource(key, e.document);
      }),
      vscode.workspace.onDidOpenTextDocument(doc=>{
        const key = this.keyOf(doc);
        if (key) this.updateSource(key,doc);
      }),
      vscode.debug.onDidChangeBreakpoints(()=>this.state(null)));
  }

  keyOf(document) {
    if (document?.uri.scheme !== "file" || !this.target) return;
    for (const [key,file] of this.target.files) if (canonical(file) === canonical(document.fileName)) return key;
  }

  updateSource(file,doc) {
    const {vscode} = this;
    const text = doc.getText();
    if (!this.initial.has(file)) this.initial.set(file,text);
    const version=provenance(this.target,file,text,doc.isDirty || this.initial.get(file)!==text);
    this.target.sourceStatus.set(file,version);
    const changed=version==="edited" || version==="mismatch";
    if (this.target.sources.get(file) === text && this.changed.has(file) === changed) return;
    if (changed) this.changed.add(file);
    else this.changed.delete(file);
    this.target.sources.set(file,text);
    this.views.send("asm",{type:"source",file,text,changed});
    const row = this.target.byAddress.get(this.focus);
    if (row?.file === file) {
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document === doc) this.decorate(editor,row);
      }
    }
  }

  clear(){
    this.revealId=(this.revealId??0)+1;
    this.target=this.session=this.focus=this.redirect=undefined;
    this.initial?.clear();
    this.changed?.clear();
    for(const editor of this.vscode.window.visibleTextEditors)editor.setDecorations(this.hint,[]);
    this.views.asm?.dispose();
  }

  attach(target,session) {
    const {vscode} = this;
    this.target = target;
    this.session = session;
    this.redirect = null;
    this.initial = new Map(target.sources);
    this.changed = new Set();
    target.sourceStatus=new Map();
    for(const [key,text] of target.sources){
      const version=provenance(target,key,text);
      target.sourceStatus.set(key,version);
      if(version==="mismatch")this.changed.add(key);
    }
    this.revealId = (this.revealId??0)+1;
    this.focus = session?.scene.pc ?? target.entry;
    for (const editor of vscode.window.visibleTextEditors) editor.setDecorations(this.hint,[]);
    for (const doc of vscode.workspace.textDocuments) {
      const key = this.keyOf(doc);
      if (key) this.updateSource(key,doc);
    }
    // Attach has no PC. Seed the browsing cursor from the application editor
    // that was open before setup, even if the setup webview still has focus.
    if (session?.scene.phase==="attached" || target.offline) {
      const {activeTextEditor,visibleTextEditors}=vscode.window;
      for(const editor of new Set([activeTextEditor,...visibleTextEditors])) {
        const line=editor?.selection?.active.line;
        if(line==null) continue;
        const file=this.keyOf(editor.document);
        const address=target.lines.get(file)?.get(line+1);
        if(address==null) continue;
        this.focus=address;
        this.decorate(editor,target.byAddress.get(address));
        break;
      }
    }
    this.image();
  }

  image() {
    const t = this.target;
    if (!t) return;
    this.views.send("asm",{type:"image", name:t.image.name, isa:t.image.isa, decoder:t.decoder,
      core:t.core, access:t.access, rows:t.image.instructions,
      symbols:t.image.symbols, hardware:t.hardware, offline:t.offline, local:t.local, changed:[...this.changed],
      bound:[...t.files.keys()], traceAddresses:t.traceAddresses && [...t.traceAddresses],
      sources:Object.fromEntries(t.sources)});
    this.state(false,this.focus);
  }

  selectFrame(frame) {
    this.redirect=null;
    this.revealId++;
    this.state(false,frame.address);
    this.decorateAt(frame.address);
  }

  // A second instruction on the same line or a different recursive
  // invocation may leave VS Code's text selection unchanged.
  decorateAt(address) {
    const row=this.target.byAddress.get(address);
    for(const editor of this.vscode.window.visibleTextEditors){
      if(row?.file && this.keyOf(editor.document)===row.file)this.decorate(editor,row);
      else editor.setDecorations(this.hint,[]);
    }
  }

  state(follow,address) {
    const {vscode} = this;
    if (!this.target) return;
    const session = this.session;
    const scene = session?.scene;
    const pc = scene?.phase==="paused" ? scene.pc : null;
    if (follow === true) {
      this.redirect = null;
      this.revealId++;
    }
    if (address != null) this.focus = address;
    const breakpoints = [];
    for (const b of vscode.debug.breakpoints) {
      if (!b.enabled || !(b instanceof vscode.SourceBreakpoint)) continue;
      const key = this.keyOf({uri:b.location.uri,fileName:b.location.uri.fsPath});
      const line=b.location.range.start.line+1;
      const installed=session?.breaks?.get(key+":"+line);
      breakpoints.push(...(installed?.addresses??locations(this.target,key,line)));
    }
    for(const address of session?.functionBreaks?.keys()??[])breakpoints.push(address);
    this.views.send("asm",{type:"state",pc,stop:scene?.stop,phase:scene?.phase??"offline",
      stops:session?.stops??[],breakpoints,instructionBreaks:[...(session?.instructionBreaks?.keys()??[])],
      address,follow});
    if (follow === true && pc != null) this.decorateAt(pc);
    if (scene?.phase === "detached") this.decorateAt(null);
  }

  decorate(editor,row) {
    if (!row?.line || row.line > editor.document.lineCount) return editor.setDecorations(this.hint,[]);
    const range = editor.document.lineAt(row.line-1).range;
    const group = this.target.lineAddresses.get(row.file)?.get(row.line);
    const ordinal = group?.length > 1 ? "  "+(group.indexOf(row.address)+1)+"/"+group.length : "";
    const label = this.changed.has(row.file) ? pxText("源码已改动 · ELF 行号未更新") :
      hex(row.address)+"  ·  "+row.mnemonic+ordinal;
    editor.setDecorations(this.hint,[{range,renderOptions:{after:{contentText:label}}}]);
  }

  async reveal(address, preserveFocus=true, ask=true) {
    const {vscode} = this;
    const target = this.target;
    const id = ++this.revealId;
    const isCurrent = () => target===this.target && id===this.revealId;
    const row = target.byAddress.get(address);
    if (!row?.file || !row.line) return;
    let file = target.files.get(row.file);
    if (!file && ask && (target.offline || target.local || target.hardware)) {
      const picked = await vscode.window.showOpenDialog({title:pxText("关联源码 · {0}",row.file), canSelectMany:false,
        defaultUri:vscode.workspace.workspaceFolders?.[0]?.uri,openLabel:pxText("关联 {0}",basename(row.file))});
      if (!picked?.length || !isCurrent()) return;
      if (picked[0].scheme !== "file")throw Error(pxText("请选择本地源码文件"));
      file = picked[0].fsPath;
      if (!isCurrent()) return;
      target.files.set(row.file,file);
      target.paths[row.file] = file;
      const original=row.file.replaceAll("\\","/");
      const dir=path.posix.dirname(original);
      if(vscode.workspace.isTrusted && basename(original)===path.basename(file)){
        const local=path.dirname(file);
        for(const source of target.lines.keys()){
          const key=source.replaceAll("\\","/");
          if(target.files.has(source) || target.explicitSource?.(source) || path.posix.dirname(key)!==dir ||
             !/\.(?:c|h|cc|cpp|cxx|hpp|hxx|hh|inc|inl|s|asm|rs)$/i.test(key))continue;
          const candidate=path.join(local,path.posix.basename(key));
          try{
            const content=await require("node:fs/promises").readFile(candidate,"utf8");
            if(!isCurrent())return;
            target.files.set(source,candidate);
            target.paths[source]=candidate;
            target.sources.set(source,content);
          }catch{continue}
        }
        if(target.sourceKey && this.workspaceState){
          const rules=this.workspaceState.get(target.sourceKey);
          await this.workspaceState.update(target.sourceKey,{...rules,[dir]:require("./workflow.cjs").portable(local,target.sourceFolder)});
        }
      }
    }
    if (!file || !isCurrent()) return;
    this.redirect = row;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    if (!isCurrent()) return;
    if (!target.sources.has(row.file)) this.updateSource(row.file,doc);
    if (row.line > doc.lineCount) throw Error(pxText("行号超出文件范围，请核对源码版本。"));
    const position = new vscode.Position(row.line-1,doc.lineAt(row.line-1).firstNonWhitespaceCharacterIndex);
    const selection = new vscode.Range(position,position);
    const column = vscode.window.visibleTextEditors.find(e=>e.document===doc)?.viewColumn ??
      (this.views.asm?.viewColumn===vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One);
    const editor = await vscode.window.showTextDocument(doc,{viewColumn:column,selection,preserveFocus,preview:false});
    if (!isCurrent()) return;
    editor.revealRange(selection,vscode.TextEditorRevealType.InCenter);
    this.decorate(editor,row);
  }

  async toggle(address) {
    const {vscode} = this;
    const t = this.target;
    if (t.offline || !this.session || this.session.phase==="detached") return;
    const row = t.byAddress.get(address);
    if (!row?.file || !row.line) return;
    if (!t.hardware && !t.local && !trace.some(([f,l])=>f===basename(row.file)&&l===row.line))
      return vscode.window.showInformationMessage(pxText("模拟轨迹未经过该行，无法停在此处。"));
    if (!t.files.has(row.file)) await this.reveal(address);
    if (this.target!==t || !t.files.has(row.file)) return;
    const uri = vscode.Uri.file(t.files.get(row.file)), line = row.line-1;
    const points = vscode.debug.breakpoints.filter(b=>b instanceof vscode.SourceBreakpoint &&
      b.location.uri.toString()===uri.toString() && b.location.range.start.line===line);
    if (points.length) vscode.debug.removeBreakpoints(points);
    else vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(uri,new vscode.Position(line,0)))]);
  }
}

module.exports = { CodeLink };
