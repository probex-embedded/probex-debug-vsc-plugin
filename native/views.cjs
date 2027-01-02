"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const vscode = require("vscode");
const language=require("./language.cjs");
const { randomBytes } = require("node:crypto");

const layout = {
  timeline:{
    css:["native/timeline.css"],js:["native/timeline.js"],
    body:'<header></header><div id="status"></div><div id="lanes"><canvas></canvas></div><input type="range" id="pan" min="0" max="10000"><div id="events"><div></div></div><footer></footer>'
  },
  asm: {
    css:["native/asm.css"],
    js:["prototype/icons.js","native/asm.js"],
    body:'<main id="asm"></main>'
  },
  peripherals: {
    css:["native/peripheral-sidebar.css"],
    js:["prototype/icons.js","native/svd-display.js","native/peripheral-sidebar.js"],
    body:'<main id="peripherals"></main>'
  },
  registers: {
    css:["prototype/style.css","prototype/inspect.css","native/tools.css","native/register-tools.css","native/register-sidebar.css"],
    js:["prototype/icons.js","native/scalar-format.js","native/insight-registers.js","native/cpu-registers.js","native/register-tools.js","native/register-sidebar.js"],
    get body(){return `<main id="cpu-registers" aria-label="${pxText("CPU 寄存器")}"></main><div id="toast" role="status"></div>`}
  },
  ai: {
    css:["native/ai.css"],
    js:["prototype/icons.js","native/insight-registers.js","native/cpu-registers.js","native/task-view.js","native/assistant.js","native/ai.js"],
    body:'<div id="ai"></div>'
  },
  target: {
    css:["native/sidebar.css"],
    js:["prototype/icons.js","native/sidebar.js"],
    body:'<div id="target"></div>'
  },
  tools: {
    css:["prototype/style.css","prototype/inspect.css","native/tools.css","native/live-scope.css","native/monitor-tools.css","native/register-tools.css","native/register-details.css","native/rtos-tools.css","native/peripheral-tools.css"],
    js:["prototype/icons.js","prototype/session.js","prototype/scope.js","prototype/inspect.js","native/scalar-format.js","native/insight-registers.js","native/cpu-registers.js","native/task-view.js","native/assistant.js","native/svd-display.js","native/peripheral-tools.js","native/segment-view.js","native/insight-memory.js","native/register-tools.js","native/register-details.js","native/live-tools.js","native/live-scope.js","native/monitor-tools.js","native/rtos-tools.js","native/tools.js"],
    get body(){return `<section id="panel" aria-label="${pxText("调试面板")}"></section><dialog id="dialog"></dialog><div id="toast" role="status"></div>`}
  }
};

function mount(root, view, kind, receive, title) {
  language.bind(view,title);
  const themeAttribute=require("./theme.cjs").bind(view);
  const web = view.webview;
  web.options = { enableScripts: true, localResourceRoots: ["native","prototype"].map(dir=>vscode.Uri.joinPath(root,dir)) };
  const src = p => web.asWebviewUri(vscode.Uri.joinPath(root, ...p.split("/")));
  const nonce = randomBytes(16).toString("base64");
  const {css, js, body} = layout[kind];
  const content = web.onDidReceiveMessage(message => {
    Promise.resolve(receive(message)).catch(e=>vscode.window.showErrorMessage(e.message));
  });
  view.onDidDispose(()=>content.dispose());
  web.html = `<!doctype html><html ${language.attributes()}><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${web.cspSource} 'unsafe-inline'; font-src ${web.cspSource}; img-src ${web.cspSource} data:">
    ${[...css,"native/theme.css"].map(p=>`<link rel="stylesheet" href="${src(p)}">`).join("")}
    ${["native/theme.js","prototype/messages.en.js","prototype/i18n.js",...js].map(p=>`<script defer nonce="${nonce}" src="${src(p)}"></script>`).join("")}
    </head><body ${themeAttribute} data-logo="${src("native/probex-icon.png")}" class="webview native-${kind}">${body}</body></html>`;
}

class Views {
  constructor(context, receive) {
    this.root = context.extensionUri;
    this.workspaceState=context.workspaceState;
    this.receive = receive;
    this.pending={};
    this.floating=new (require("./floating.cjs").FloatingTools)(vscode,(type,tab,onMessage)=>{
      const title=()=>"ProbeX · "+(tab==="scope"?pxText("示波器"):"SEGGER RTT");
      const panel=vscode.window.createWebviewPanel(type,title(),vscode.ViewColumn.Active,{retainContextWhenHidden:true});
      panel.iconPath=vscode.Uri.joinPath(this.root,"native","probex-icon.png");
      mount(this.root,panel,"tools",onMessage,title);
      return panel;
    },msg=>receive("tools",msg),msg=>{
      if(msg.dock)this.reveal("tools","probex.instruments",msg).catch(e=>vscode.window.showErrorMessage(e.message));
      else this.send("tools",msg);
    });
    this.timelines=new Set();
    this.memoryPanels=new Set();
    for(const [kind,id] of Object.entries({tools:"probex.instruments",peripherals:"probex.peripheralRegisters",registers:"probex.registers",ai:"probex.assistant",target:"probex.target"})){
      const provider={resolveWebviewView:view=>this.mountView(kind,view)};
      context.subscriptions.push(vscode.window.registerWebviewViewProvider(id,provider,
        {webviewOptions:{retainContextWhenHidden:true}}));
    }
    context.subscriptions.push(this);
  }

  mountView(kind,view) {
    this[kind]=view;
    this[kind+"Ready"]=false;
    view.onDidDispose(()=>{
      if(this[kind]===view){this[kind]=null;this[kind+"Ready"]=false}
    });
    mount(this.root,view,kind,async msg=>{
      if(this[kind]!==view)return;
      if(kind==="tools" && ["floatTool","dockTool","focusTool"].includes(msg.type))return this.floating.request(msg);
      if(msg.type==="ready"){
        this[kind+"Ready"]=true;
        await this.receive(kind,msg);
        this.flush(kind);
      }else await this.receive(kind,msg);
    },kind==="peripherals"?()=>pxText("外设"):kind==="registers"?()=>pxText("寄存器"):kind==="ai"?()=>pxText("Chat · 调试记录"):undefined);
  }

  async reveal(kind,id,message) {
    if(message)(this.pending[kind]??=[]).push(message);
    if(!this[kind]?.visible)await vscode.commands.executeCommand(id+".focus",{preserveFocus:true});
    this.flush(kind);
  }

  showTools(tab,evidence,recall) {
    if(this.floating.focus(tab==="sampling"?"scope":tab,recall))return;
    if(tab==="ai")return this.showAI(evidence);
    if(tab==="peripherals")return this.reveal("peripherals","probex.peripheralRegisters",recall);
    if(tab==="registers")return this.reveal("registers","probex.registers");
    return this.reveal("tools","probex.instruments",tab?{type:"tab",tab,recall}:null);
  }

  inspectRegister(name,generation,stop) {
    return this.reveal("tools","probex.instruments",{type:"inspectRegister",name,generation,stop});
  }

  showMemory(location) {
    return this.reveal("tools","probex.instruments",{type:"selectSymbol",...location});
  }

  async showAI(text,windowId,rtos,peripheral,parts,interval) {
    try {
      await this.reveal("ai","probex.assistant",text?{type:"evidence",text,windowId,rtos,peripheral,parts,interval}:null);
    }catch(error){
      // Older editors without secondarySidebar keep the inline snapshot view.
      this.pending.ai=[];
      await this.reveal("tools","probex.instruments",{type:"inlineAI",text,windowId,interval});
    }
  }

  async showSession(tab) {
    // A new debug session can recreate a previously collapsed workbench view.
    if(tab && vscode.workspace.getConfiguration("debug").get("openDebug")!=="neverOpen"){
      if(!this.peripherals?.visible)await vscode.commands.executeCommand("workbench.view.debug");
      if(!this.peripherals?.visible)await this.showTools("peripherals");
    }
    const sidebar=async()=>{
      if(tab)await this.showTools("registers");
      await this.showAI();
    };
    await Promise.all([tab && this.showTools(tab),sidebar()]);
  }

  flush(kind) {
    if(!this[kind+"Ready"])return;
    const messages=this.pending[kind]??[];
    this.pending[kind]=[];
    for(const msg of messages)this.send(kind,msg);
  }

  broadcast(message,cpu) {
    if(message.type==="end"){
      this.pending={};
      if(!cpu)this.send("registers",message);
      // The peripheral view switches to local SVD browsing on detach.
    }
    if(cpu)this.send("registers",cpu);
    this.send("tools",cpu?{...message,cpu}:message);
    this.send("ai",message);
  }

  revealTimeline(){
    const panel=Array.from(this.timelines).at(-1);
    if(panel)return panel.reveal(panel.viewColumn);
    this.showTimeline();
  }

  showTimeline(uri,live,stop){
    const stream=!!live && !uri;
    const caption=uri?"SystemView · "+require("node:path").basename(uri.fsPath):"SystemView · RTT";
    const title=()=>uri?caption:pxText("RTOS 时间线")+(stream?" · SystemView":"");
    const panel=vscode.window.createWebviewPanel("probex.timeline",title(),vscode.ViewColumn.Active,{retainContextWhenHidden:true});
    panel.iconPath=vscode.Uri.joinPath(this.root,"native","probex-icon.png");
    try{
      const focus=()=>{this.timelines.delete(panel);this.timelines.add(panel)};
      focus();
      panel.onDidChangeViewState(()=>{if(panel.active)focus()});
      panel.onDidDispose(()=>this.timelines.delete(panel));
      if(uri || live)this.timelineStart?.dispose();
      else{
        this.timelineStart=panel;
        panel.onDidDispose(()=>{if(this.timelineStart===panel)this.timelineStart=undefined});
      }
      const timeline=uri || live?require("./timeline.cjs").timeline(panel,live,{
        stream,
        stop,
        exportCsv:async index=>{
          const target=await vscode.window.showSaveDialog({filters:{CSV:["csv"]},
            defaultUri:uri?.with({path:uri.path.replace(/\.svdat$/i,".csv")})});
          if(!target || !/\.csv$/i.test(target.fsPath))return;
          if(await index.exportCsv(target.fsPath))vscode.window.setStatusBarMessage("ProbeX · "+target.fsPath,5000);
        },
        share:interval=>{
          const text=caption;
          if(live?.current())return this.showAI(text,undefined,undefined,undefined,undefined,interval);
          return vscode.env.clipboard.writeText(text+" · A–B (µs)\n"+JSON.stringify(interval));
        },
        task:async(id,name)=>{
          const os=await live.pausedTasks();
          if(!live.current() || !os || os.stop_identity!==live.adapter.session.identity)
            return vscode.window.showInformationMessage(pxText("需要当前停机现场才能定位任务"));
          const task=os.tasks?.find(t=>String(t.tcb)===id && t.name===name);
          if(!task)return vscode.window.showInformationMessage(pxText("当前现场没有匹配的任务"));
          const generation=live.data.generation;
          await this.showTools("rtos",null,{page:"tasks",address:task.tcb,time:os.time,generation});
          if(live.current() && os.stop_identity===live.adapter.session.identity)
            await this.receive("tools",{type:"focusTask",tcb:task.tcb,identity:os.stop_identity,generation});
        }
      }):undefined;
      mount(this.root,panel,"timeline",msg=>{
        if(!uri && !live && msg.type==="ready")return panel.webview.postMessage({type:"start"});
        if(msg.type==="openTimeline")return vscode.commands.executeCommand("probex.openTimeline");
        if(msg.type==="liveTimeline")return vscode.commands.executeCommand("probex.record","live");
        if(msg.type==="recordTimeline")return vscode.commands.executeCommand("probex.record","svdat");
      },title);
      return timeline;
    }catch(error){panel.dispose();throw error}
  }

  memoryEditor(title,receive){
    const panel=vscode.window.createWebviewPanel("probex.memory",title,vscode.ViewColumn.Active,{retainContextWhenHidden:true});
    this.memoryPanels.add(panel);
    panel.onDidDispose(()=>this.memoryPanels.delete(panel));
    mount(this.root,panel,"tools",message=>receive(panel,message));
    return panel;
  }

  showHistory(data,uri){
    // Isolated editor with no connection to the active debug adapter.
    const panel=vscode.window.createWebviewPanel("probex.registerHistory",
      pxText("调试快照 · {0}",data.target.image.name),vscode.ViewColumn.Active,{retainContextWhenHidden:true});
    panel.iconPath=vscode.Uri.joinPath(this.root,"native","probex-icon.png");
    mount(this.root,panel,"tools",msg=>{
      if(msg.type==="ready")return panel.webview.postMessage(data);
      if(msg.type==="openJson")return vscode.window.showTextDocument(uri);
      if(msg.type==="exportWindow"){
        const frame=data.windows.find(w=>w.id===msg.id);
        if(frame)return require("./exports.cjs").exportWindow(vscode,{elfPath:uri.fsPath},frame);
      }
      if(msg.type==="copy" && typeof msg.text==="string")return vscode.env.clipboard.writeText(msg.text);
    },()=>pxText("调试快照 · {0}",data.target.image.name));
  }

  showAsm() {
    if (this.asm) {
      if(!this.asm.visible)this.asm.reveal(this.asm.viewColumn, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel("probex.insight", pxText("Insight · 反汇编"),
      {viewColumn:vscode.ViewColumn.Beside, preserveFocus:true}, { retainContextWhenHidden:true });
    panel.iconPath = vscode.Uri.joinPath(this.root,"native","probex-icon.png");
    this.asm = panel;
    this.asmReady = false;
    panel.onDidDispose(()=>{ this.asm = null; this.asmReady = false; });
    mount(this.root,panel,"asm",msg=>{
      if (msg.type === "ready") this.asmReady = true;
      return this.receive("asm",msg);
    },()=>pxText("Insight · 反汇编"));
  }

  send(which, message) {
    if(which==="tools"){
      // The tools render time, direction, channel and text. Keep per-entry
      // provenance in the adapter and the AI view instead of serializing
      // hundreds of repeated session descriptors for every scope frame.
      const rtt=message.instruments?.rtt;
      if(message.type==="instruments" && rtt?.entries?.length && message.instruments.stream){
        const entries=rtt.entries.map(({origin,...row})=>row);
        message={...message,instruments:{...message.instruments,rtt:{...rtt,entries}}};
      }
      this.floating.observe(message);
      if(message.type==="state")message={...message,open:this.floating.open};
    }
    if (this[which+"Ready"]) return this[which]?.webview.postMessage(message);
  }

  dispose() { this.floating.dispose();this.asm?.dispose();for(const panel of this.memoryPanels)panel.dispose() }
}

module.exports = { Views };
