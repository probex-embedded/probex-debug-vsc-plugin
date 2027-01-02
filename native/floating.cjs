"use strict";

// One presenter per instrument. No adapter, polling timer or acquisition commands here.
const tools={
  scope:["chooseSignals","sample","stopSample","scopeSettings","exportWindow","citeWindow"],
  rtt:["readRtt","peekRtt","startRtt","stopRtt","selectRtt","sendRtt","clearRtt","exportRtt"]
};
class FloatingTools {
  constructor(api,create,receive,layout){
    this.api=api;
    this.create=create;
    this.receive=receive;
    this.layout=layout;
    this.panels=new Map();
    this.frames=[];
  }
  get generation(){return this.state?.scene.generation}
  get open(){return [...this.panels.keys()]}
  observe(msg){
    if(msg.type==="end")return this.dispose();
    if(msg.type==="state"){
      if(this.generation!==msg.scene.generation || !msg.target.hardware || msg.scene.phase==="detached")this.dispose();
      if(!msg.target.hardware || msg.scene.phase==="detached")return;
      this.remember(msg.instruments);
      this.state=msg;
    }else if(msg.type==="instruments" && this.state && msg.instruments.generation===this.generation){
      this.remember(msg.instruments);
      this.state={...this.state,instruments:msg.instruments,snapshot:msg.snapshot,identity:msg.identity};
    }else return;
    for(const [tab,item] of this.panels){
      if(!item.ready)continue;
      const d=msg.instruments;
      // Keep the complete snapshot for reload and docking. During continuous
      // sampling the detached terminal only needs terminal changes. Sending
      // every 8-channel waveform here can stall the input queue.
      if(msg.type==="instruments" && d.stream && d.rtt && tab==="rtt"){
        const {entries,...info}=d.rtt;
        const key=JSON.stringify([msg.identity,d.error,info,entries.length,entries.at(-1)?.time]);
        if(key===item.rttKey)continue;
        item.rttKey=key;
        item.panel.webview.postMessage({...msg,instruments:{...d,capture:null}});
      }else{
        item.rttKey=undefined;
        const wave=msg.type==="instruments" && d.stream && d.rtt && tab==="scope";
        item.panel.webview.postMessage(wave?{...msg,instruments:{...d,rtt:{...d.rtt,entries:[]}}}:msg);
      }
    }
  }
  // Keep references to published windows while VS Code reparents/reloads
  // the webview. A renderer cannot report frames that arrive during its move.
  remember(info){
    if(info?.signalRevision!==this.state?.instruments?.signalRevision)this.frames=[];
    const frame=info?.capture;
    if(frame && frame.id>(this.frames.at(-1)?.id??-1)){
      this.frames.push(frame);
      if(this.frames.length>32)this.frames.shift();
    }
  }
  focus(tab,recall){
    const item=this.panels.get(tab);
    if(!item)return false;
    item.panel.reveal(item.panel.viewColumn);
    if(recall){
      if(item.ready)item.panel.webview.postMessage({type:"tab",tab,recall});
      else item.recall=recall;
    }
    return true;
  }
  async request({tab,generation,prefs,type}){
    if(!this.state || generation!==this.generation || !Object.hasOwn(tools,tab))return;
    if(type==="dockTool")return this.panels.get(tab)?.panel.dispose();
    if(this.focus(tab) || type!=="floatTool")return;
    const viewType="probex.float."+tab;
    const item={prefs,ready:false};
    const panel=item.panel=this.create(viewType,tab,msg=>this.message(tab,item,msg));
    this.panels.set(tab,item);
    panel.onDidDispose(()=>{
      if(this.panels.get(tab)!==item)return;
      this.panels.delete(tab);
      this.layout({type:"layout",generation,open:this.open,dock:tab,prefs:item.prefs});
    });
    this.layout({type:"layout",generation,open:this.open});
    // VS Code only exposes a move-active-editor command. Wait for this specific
    // tab, never move an unrelated file. Older hosts keep a movable editor.
    for(let i=0;i<35 && this.panels.get(tab)===item;i++){
      const input=this.api.window.tabGroups.activeTabGroup.activeTab?.input;
      if(panel.active && [viewType,"mainThreadWebview-"+viewType].includes(input?.viewType)){
        try{await this.api.commands.executeCommand("workbench.action.moveEditorToNewWindow")}
        catch{/* Independent editor remains available. */}
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,40));
    }
  }
  message(tab,item,msg){
    if(this.panels.get(tab)!==item)return;
    if(msg.type==="ready"){
      item.ready=true;
      item.rttKey=undefined;
      const web=item.panel.webview;
      const prefs=tab==="scope"?{...item.prefs,frames:this.frames.slice()}:item.prefs;
      web.postMessage({...this.state,floatingTab:tab,prefs});
      if(item.recall)web.postMessage({type:"tab",tab,recall:item.recall});
      item.recall=null;
      return;
    }
    if(msg.generation!==this.generation)return;
    if(msg.type==="checkpoint" || msg.type==="dockTool"){
      item.prefs={...item.prefs,...msg.prefs};
      if(msg.type==="dockTool")item.panel.dispose();
      return;
    }
    if(tools[tab].includes(msg.type) || ["copy","evidence","saveSnapshot"].includes(msg.type))
      return this.receive(msg);
  }
  dispose(){
    this.state=null;
    this.frames=[];
    const items=[...this.panels.values()];
    this.panels.clear();
    for(const item of items)item.panel.dispose();
  }
}
module.exports={FloatingTools};
