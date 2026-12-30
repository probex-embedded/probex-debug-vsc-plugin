"use strict";
const {text:pxText}=require("../prototype/i18n.js");

// Only the adapter's serialized queue calls these operations. In particular,
// sampling, RTT cursor updates and breakpoint handling share one USB owner.
const {TextDecoder}=require("node:util");
const {hex}=require("../prototype/session.js");

const {ramBus,sampleLayout,channelPlan}=require("./signals.cjs");
const {waveform,requestWindow,streamWindows}=require("./acquisition.cjs");
const {coherence,memoryAccess,probeAddress}=require("./memory-map.cjs");
const {PeripheralBank}=require("./peripherals.cjs");
const {kernelFor,readTasks}=require("./rtos.cjs");
const {configureWatch,observe,watchIntervals}=require("./live-watch.cjs");

const {controlBlock,terminals,choose,peek,binaryName}=require("./rtt.cjs");

// Keep the original phase. Skip missed releases instead of polling in a burst.
function deadline(previous,interval){
  const now=Date.now();
  return previous==null?now+interval:previous+Math.max(1,Math.floor((now-previous)/interval)+1)*interval;
}

class Instruments {
  constructor(adapter) {
    this.adapter=adapter;
    this.board=adapter.board;
    this.pages=new Map();
    this.decoders=new Map();
    this.unsent=new Map();
    this.txToken=0;
    // A click can be queued behind a capture. Resolve its window by ID,
    // never by whichever frame happened to finish last.
    this.recent=[];
    this.pinned=new Map();
    const t=this.target=adapter.target;
    this.peripherals=new PeripheralBank(t.plan?.chip);
    // MCP's RISC-V RTT scanner cannot pass per-hart memory aliases. Even a
    // control block in shared RAM can point at a local CPU ring. In that case
    // resolve both pointers ourselves for explicit, non-consuming previews.
    this.mappedRtt=t.plan?.ramRanges?.some(r=>probeAddress(t.plan,r,r.start)!==r.start);
    // Reading and error indicators belong to this view, never the shared
    // ELF description used by the stepper and subsequent snapshots.
    const os=adapter.rtos?adapter.rtos.info:kernelFor(t);
    const status=t.rttAddress==null?(t.plan?.rttErrorDiagnostic??t.plan?.rttError??pxText.message("当前 ELF 未提供 RTT 控制块")):
      this.mappedRtt?pxText.message("本地 RAM 映射 · 按需只读预览"):
      t.request==="attach"?pxText.message("仅附加 · 只读预览不会移动板端读指针"):pxText.message("等待目标初始化 RTT");
    this.data={generation:t.generation,scopeSettings:t.scopeSettings,protocol:this.board.protocol,memory:null,ram:t.ram,entry:t.entry,
      watch:configureWatch(t,t.watches??[]),rtos:os && {...os},
      variables:t.variables??[],sampleVariables:t.sampleVariables??[],sampling:t.sampleVariables?.length && t.board?channelPlan(t):undefined,
      rtt:{address:t.rttAddress,ready:false,...pxText.field("status",status),
        streaming:t.request==="launch" && !this.mappedRtt && t.rttAddress!=null,
        up:0,down:0,maxWrite:0,rx:0,tx:0,entries:[]},capture:null,stream:false,busy:false};
  }

  current() {
    const {target,session,board,ready,live}=this.adapter;
    return (!live || live===this) && target===this.target && board===this.board && target.generation===this.data.generation &&
      (session.generation==null || session.generation===this.data.generation) &&
      session.phase!=="detached" && (ready || session.phase==="connecting");
  }

  async connect() {
    if(this.current() && this.adapter.session.phase==="attached")
      await this.board.completeAttach?.();
    return this.current();
  }

  async prepareObservation(){
    if(!await this.connect())return false;
    if(this.target.request==="attach" && this.target.sampleVariables?.length && this.target.board)
      this.data.sampling=channelPlan(this.target);
    return this.current();
  }

  async rttChannels(){
    const target=this.target,{rttAddress:cb,rttSize}=target;
    controlBlock(target.plan,cb,rttSize);
    if(!await this.connect()) return false;
    const result=await this.board.client.call("rtt",{action:"scan",start:cb,length:rttSize||24});
    if(!this.current()) return false;
    if(result.control_addr==null) throw pxText.error("等待目标初始化 RTT · {0}",hex(cb));
    if(Number(result.control_addr)!==cb) throw pxText.error("RTT 扫描结果与当前 ELF 不一致");
    const response=await this.board.client.call("rtt",{action:"channels",...(target.plan.machine===40 && {control_addr:cb})});
    const arm=response.control_block;
    const channels=arm?{...arm,control_block:arm.address,extent:24+24*(arm.up.length+arm.down.length)}:response.channels;
    if(!this.current()) return false;
    if(channels?.control_block==null || Number(channels.control_block)!==cb ||
        (channels.extent!=null && (channels.extent<48 || channels.extent>24+32*24 ||
        channels.extent%24!==0 || rttSize && channels.extent>rttSize ||
        ramBus(target.plan,cb,channels.extent)==null))) throw pxText.error("RTT 控制块与当前 ELF 不一致");
    return channels;
  }

  async bind(initial) {
    const {target,session}=this.adapter;
    const {rtt}=this.data,{rttAddress:cb,rttSize}=target;
    if(cb==null || this.mappedRtt || !this.current()) return false;
    // At the reset entry, a .data block copied by startup still belongs to
    // the previous program. Wait for execution unless we loaded it in place.
    const pc=initial?.pc??(session.phase==="paused"?session.scene.pc:undefined);
    if(target.request==="launch" && pc===target.entry && target.plan?.ranges &&
       !target.plan.ranges.some(r=>r.start<=cb && cb+(rttSize||24)<=r.end)) return false;
    // RISC-V writes use the scan-selected block. Never fall back to searching
    // the whole RAM, which can still contain another image's valid terminal.
    Object.assign(rtt,{address:cb,ready:false,up:0,down:0,maxWrite:0});
    try {
      const channels=await this.rttChannels();
      if(!channels)return false;
      const list={up:terminals(channels.up),down:terminals(channels.down)};
      const up=choose(list.up,rtt.upChannel,target.rttPreferences?.up);
      const down=choose(list.down,rtt.downChannel,target.rttPreferences?.down);
      if(rtt.upChannel!=null && !up || rtt.downChannel!=null && !down){
        Object.assign(rtt,{channels:list,upChannel:list.up[0]?.index,downChannel:list.down[0]?.index,streaming:false});
        this.unsent.clear();
        delete rtt.remaining;
        throw pxText.error("原 RTT 通道已关闭，请确认新通道后再接收");
      }
      if(!up && !down) throw pxText.error("等待目标初始化 RTT 通道");
      this.decoders.clear();
      const binary=channels.up?.filter(c=>binaryName(c?.name)).length??0;
      Object.assign(rtt,{ready:true,channels:list,binary,...pxText.field("status",pxText.message("已连接")),name:up?.name??down?.name,
        up:up?.capacity??0,down:down?.capacity??0,upChannel:up?.index,downChannel:down?.index,
        maxWrite:down?Math.min(down.capacity-1,1024*1024):0});
      return true;
    } catch(e) {
      if(!this.current()) return false;
      Object.assign(rtt,pxText.field("status",e.diagnostic??e.message));
      this.nextRtt=Date.now()+500;
      return false;
    }
  }

  get observing(){return !!(this.pages.size || this.window || this.data.watch.active || this.data.rtt.streaming)}
  get streamingScope(){
    const a=this.adapter;
    return this.window?.continuous && this.target.apv2Paced && this.target.connection.transport==="swd" &&
      !a.frame && !a.board.points?.size && !a.dataPoints?.active?.size && !this.stopTrace &&
      !this.pages.size && !this.data.watch.active && !this.explicitRtt && !(a.board.link?.ports?.size>1);
  }
  get observeDelay(){
    // The producer runs independently. Background terminal deadlines must
    // not spin the UI while the probe owns the SWD port.
    if(this.streamingScope)return 20;
    const at=Date.now();
    const delays=[];
    for(const page of this.pages.values())delays.push(page.next-at);
    if(this.window)delays.push(1);
    if(this.data.watch.active)delays.push((this.nextWatch??at)-at);
    if(this.data.rtt.streaming)delays.push((this.nextRtt??at)-at);
    return Math.max(1,Math.min(...delays,2000));
  }
  // Captured once, at the producer. A later view refresh or ELF change
  // must not give an old reading a new identity.
  stamp(){
    const {session:s,id}=this.adapter,t=this.target;
    return {session_id:id,generation:t.generation,core_id:t.coreId,probe_id:t.probe?.address,
      elf_fingerprint:t.image?.fingerprint,phase:s.phase,stop:s.stop,
      stop_identity:s.phase==="paused"?s.identity:undefined};
  }
  stop(snapshot={}) {
    for(const view of this.pages.keys())this.stopPage(view);
    this.data.watch.active=false;
    for(const view of [this.data.watch,this.data.memory,this.data.rtos]){
      if(view && view.stop_identity!==this.adapter.session.identity)view.valid=false;
    }
    if(this.target.request==="attach")this.data.rtt.streaming=false;
    this.stopSample(snapshot);
  }
  stopSample(snapshot={}) {
    this.recorder?.stop();
    const data=this.data;
    data.stream=false;
    data.busy=false;
    data.armed=null;
    if(this.window?.producer){
      // Queue STOP on the same port; the runtime drains the terminal receipt.
      this.board.client.call("periodic_dump",{regions:this.window.regions,scope_stop:true})
        .catch(e=>{if(this.current())Object.assign(data,pxText.field("error",e.diagnostic??e.message))});
    }
    this.window=this.pendingSample=null;
    if(snapshot.ramBytes && (!data.memory || data.memory.address===data.ram && data.memory.bytes.length===snapshot.ramBytes.length)){
      const access=memoryAccess(this.target,data.ram,snapshot.ramBytes.length,true);
      data.memory={...this.stamp(),address:data.ram,bytes:snapshot.ramBytes,time:snapshot.time,
        phase:"paused",stop:this.adapter.session.stop,access,valid:true,
        coherence:coherence(this.target,data.ram,snapshot.ramBytes.length,access)};
    }
  }

  // The RTOS panel and DAP share one snapshot for the same physical stop.
  async pausedTasks(){
    const a=this.adapter, d=this.data, os=d.rtos;
    if(!os || os.unavailable || a.session.phase!=="paused")return;
    if(os.stop===a.session.stop && os.valid)return os;
    if(a.controlWaiting || a.runWaiting)return;
    await this.handle({type:"readTasks",stop:a.session.stop,generation:a.session.generation});
    if(d.rtos!==os && d.rtos.valid)return d.rtos;
  }

  stopPage(view=this.data){
    this.pages.delete(view);
    view.memoryInterval=0;
  }

  async readPage(msg,view=this.data,notify){
    if(msg.type==="stopRam"){this.stopPage(view);return}
    const {address,length,interval=view.memoryInterval??0}=msg;
    if(interval!==0 && !watchIntervals.includes(interval))throw pxText.error("请选择刷新间隔");
    const page={address,length,interval,notify};
    this.stopPage(view);
    try{
      if(interval){
        if(!["attached","running"].includes(this.adapter.session.phase))
          throw pxText.error("处理器已暂停，可读取一次或在运行后开始刷新");
        this.pages.set(view,page);
      }
      await this.memory(address,length,view);
      if(this.pages.get(view)===page){
        view.memoryInterval=interval;
        page.next=Date.now()+interval;
      }
    }catch(e){this.stopPage(view);throw e}
  }

  async memory(address,length,view=this.data) {
    if(!Number.isInteger(address) || address<0 || address+length>0x100000000 ||
       !Number.isInteger(length) || length<1 || length>1024)
      throw pxText.error("内存窗口支持 1–1024 字节");
    if(!this.current()) return;
    const {phase,stop}=this.adapter.session;
    try{
      const result=await this.adapter.readMemory({memoryReference:address,count:length});
      if(!this.current() || phase!==this.adapter.session.phase || stop!==this.adapter.session.stop)return;
      const bytes=Buffer.from(result.data,"base64");
      if(result.address==null || Number(result.address)!==address || bytes.length!==length)
        throw pxText.error("内存返回地址或长度不匹配");
      const start=address-address%4;
      const access=memoryAccess(this.target,start,Math.ceil((address-start+length)/4)*4,phase==="paused");
      view.memory={...this.stamp(),address,bytes:[...bytes],time:Date.now(),phase,stop,access,
        valid:true,coherence:coherence(this.target,address,length,access)};
    }catch(error){
      const last=view.memory;
      if(last && this.current())view.memory={...last,valid:false};
      throw error;
    }
  }

  add(dir,bytes,text) {
    const rtt=this.data.rtt;
    const channel=dir==="rx"?rtt.upChannel:rtt.downChannel;
    rtt.traffic??={rx:{},tx:{}};
    rtt.traffic[dir][channel]=(rtt.traffic[dir][channel]??0)+bytes;
    rtt[dir]+=bytes;
    if(text) rtt.entries.push({dir,text,time:Date.now(),channel,origin:this.stamp()});
    rtt.retained=(rtt.retained??0)+text.length;
    while(rtt.entries.length>512 || rtt.retained>131072){
      rtt.retained-=rtt.entries.shift().text.length;
      rtt.trimmed=true;
    }
  }

  async peekRtt(index=this.data.rtt.upChannel) {
    const prev=this.data.rtt;
    const changed=await peek(this,index);
    if(changed && !prev.peek){
      prev.streaming=false;
      this.terminal=prev;
    }
    return changed;
  }

  selectRtt(direction,index) {
    const rtt=this.data.rtt;
    if(!["up","down"].includes(direction) || !Number.isInteger(index))throw pxText.error("请选择 RTT 通道");
    const selected=choose(rtt.channels?.[direction]??[],index);
    if(!selected)throw pxText.error("RTT 通道不可用，请刷新列表");
    if(direction==="up"){
      if(rtt.upChannel===index)return;
      rtt.upChannel=index;
      rtt.up=selected.capacity;
      rtt.name=selected.name;
      if(rtt.peek){
        rtt.ready=false;
        Object.assign(rtt,pxText.field("status",pxText.message("已选择通道 {0}，点击只读预览获取数据",index)));
        rtt.entries=[];
        rtt.rx=0;
        for(const key of ["available","buffer","writeOffset","readOffset"])delete rtt[key];
      }
    }else{
      rtt.downChannel=index;
      rtt.down=selected.capacity;
      rtt.maxWrite=Math.min(rtt.down-1,1024*1024);
    }
  }

  async readRtt() {
    if(!this.current() || this.target.rttAddress==null) return false;
    if(this.mappedRtt) return this.peekRtt();
    if(this.data.rtt.peek) {
      const {upChannel}=this.data.rtt;
      this.data.rtt={...this.terminal,address:this.target.rttAddress,ready:false,up:0,down:0,upChannel,maxWrite:0};
      this.terminal=null;
    }
    const {rtt,protocol}=this.data;
    const pending=!rtt.ready,previous=rtt.status;
    if(pending && !await this.bind()) return previous!==rtt.status;
    if(!rtt.up) return pending;
    if(!this.current()) return false;
    const limit=Math.min(rtt.up,32768);
    const live=rtt.streaming && this.adapter.session.phase==="running" &&
      this.target.connection?.transport==="swd" && !this.target.connection.apv2;
    const res=await this.board.client.call("rtt",{action:"read",control_addr:rtt.address,...this.rttPort(),
      channel:rtt.upChannel,limit,format:"base64",...(live && {live:true})});
    if(!this.current()) return false;
    protocol.rttReads++;
    // A subscription may drain more than one ring during the same window.
    if(!Number.isSafeInteger(res.bytes) || res.bytes<0 || (!live && res.bytes>limit) ||
        res.channel!=null && res.channel!==rtt.upChannel) throw pxText.error("RTT 上行返回通道或长度不匹配");
    // A SEGGER ring leaves one byte empty. Drain a saturated ring on
    // the next scheduler tick, yielding to pending debug commands first.
    if(rtt.streaming)this.nextRtt=Date.now()+(res.bytes && res.bytes>=limit-1?10:85);
    if(!res.bytes) return pending;
    const bytes=Buffer.from(res.data_base64,"base64");
    if(bytes.length!==res.bytes) throw pxText.error("RTT 上行返回长度不匹配");
    if(!this.decoders.has(rtt.upChannel))this.decoders.set(rtt.upChannel,new TextDecoder());
    this.add("rx",bytes.length,this.decoders.get(rtt.upChannel).decode(bytes,{stream:true}));
    return true;
  }

  rttPort(){
    const {plan,connection}=this.target;
    return connection?.ap!=null?{ap:connection.ap}:{hart:connection?.hart??plan.hart??0};
  }
  async writeRtt(text,{channel,continuation,discard}={}) {
    if(!this.current()) return;
    const {rtt,protocol}=this.data;
    if(!rtt.ready || !rtt.down) throw Error(rtt.ready?pxText("目标没有 RTT 下行通道"):rtt.status);
    const index=rtt.downChannel;
    if(channel!=null && channel!==index)throw pxText.error("RTT 下行通道已切换，请重新发送");
    const pending=this.unsent.get(index);
    if(pending?continuation!==pending.id:continuation!=null)
      throw pxText.error("请确认当前通道的剩余数据");
    if(discard){
      this.unsent.delete(index);
      if(rtt.remaining)delete rtt.remaining[index];
      return;
    }
    const bytes=pending?.bytes??(typeof text==="string"?Buffer.from(text):null);
    if(!bytes?.length || bytes.length>rtt.maxWrite)
      throw pxText.error("RTT 通道 {0} 单次发送 1–{1} 字节",index,rtt.maxWrite);
    const result=await this.board.client.call("rtt",{action:"write",...this.rttPort(),
      channel:index,data_base64:bytes.toString("base64")});
    const {accepted_bytes:n=result.confirmed_bytes,channel:written}=result;
    if(!this.current()) return;
    protocol.rttWrites++;
    if(!Number.isInteger(n) || n<0 || n>bytes.length || written!=null && written!==index)throw pxText.error("RTT 下行返回通道或长度不匹配");
    // A partial write may bisect a UTF-8 character or CRLF. Retain the
    // original bytes on this channel, never reconstruct them from UI text.
    const decoder=pending?.decoder??new TextDecoder();
    if(n>0)this.add("tx",n,decoder.decode(bytes.subarray(0,n),{stream:n<bytes.length}));
    if(n!==bytes.length){
      if(n>0){
        const id=++this.txToken,tail=bytes.subarray(n);
        this.unsent.set(index,{bytes:tail,id,decoder});
        (rtt.remaining??={})[index]={id,length:tail.length};
      }
      throw pxText.error("RTT 下行仅接收 {0}/{1} 字节，运行后可腾出空间",n,bytes.length);
    }
    this.unsent.delete(index);
    if(rtt.remaining)delete rtt.remaining[index];
  }

  frameFor(id){
    return this.pinned.get(id)??this.recent.find(f=>f.id===id);
  }

  async acquire(window) {
    const {rate,count,regions}=window;
    const stream=!!this.streamingScope;
    window.producer=stream;
    const res=await this.board.client.call("periodic_dump",{
      regions,sample_count:count,period_us:1e6/rate,
      ...(stream && {scope_stream:true}),
      // Let STRICT_DUMP choose a frame that fits its negotiated payload and ring.
      samples_per_frame:this.target.connection?.apv2?0:Math.min(this.data.sampling?.perFrame?.[rate]??0,count),
      preview_limit:count,strict:true,decode:"u32_le",
      ...(this.target.connection?.transport==="swd" && !this.target.connection.apv2 && {live:true})
    });
    if(this.window!==window || !this.current()) return false;
    if(stream){
      let changed=false;
      for(const batch of streamWindows(res,window)){
        if(this.window!==window || !this.current())break;
        await this.publishWindow(window,batch);
        changed=true;
      }
      return changed;
    }
    return this.publishWindow(window,res);
  }

  async publishWindow(window,res){
    const {protocol,sampleVariables}=this.data;
    const frame=waveform(res,window,protocol.captures+1,sampleVariables);
    protocol.captures++;
    protocol.samples+=res.captured_sets;
    protocol.lateFrames+=res.late_frames;
    if(window.trigger && !frame.trigger){
      this.data.armed.windows++;
      return true;
    }
    this.data.capture={...frame,...this.stamp(),valid:true,after_stop:this.adapter.session.stop,access:"periodic_dump",
      coherence:sampleVariables.map(v=>coherence(this.target,v.address,v.size))};
    await this.recorder?.frame(this.data.capture);
    this.recent.unshift(this.data.capture);
    if(this.recent.length>32)this.recent.pop();
    this.data.busy=false;
    this.data.armed=null;
    if(!this.data.stream)this.window=null;
    return true;
  }

  async poll() {
    if(!this.current() || this.polling || this.adapter.controlWaiting) return false;
    this.polling=true;
    try {return await this.pollOnce()}
    finally {this.polling=false}
  }

  async pollOnce() {
    let changed=false;
    const window=this.window,before=this.data.capture;
    if(window) {
      try {changed=await this.acquire(window)}
      catch(e) {
        if(!this.current() || window!==this.window) return false;
        this.stopSample();
        if(before)this.data.capture={...before,valid:false};
        const timing=/invalid or late .*capture frame|missed its deadline/.test(e.message);
        const next=timing && this.data.sampling?.rates.filter(v=>v<window.rate).at(-1);
        const error=timing?pxText.message("探针未能稳定按设定间隔采样，本窗已丢弃。{0}",
          next?pxText.message("请降低采样率或减少读取区间。"):pxText.message("请减少通道或提高调试时钟。")):e.diagnostic??e.message;
        Object.assign(this.data,{stream:false,busy:false,armed:null,...pxText.field("error",error),
          samplingError:timing?{rate:window.rate,detail:e.message,next}:null});
        changed=true;
      }
      if(!this.current())return false;
      if(this.streamingScope)return changed;
    }
    const {watch}=this.data;
    if(this.adapter.controlWaiting)return changed;
    if(watch.active && Date.now()>=(this.nextWatch??0)){
      this.nextWatch=deadline(this.nextWatch,watch.interval);
      try {
        const frame=before!==this.data.capture && this.data.capture?.valid?this.data.capture:null;
        const result=await observe(this.board,this.target,watch,frame);
        if(this.current() && watch.active && watch===this.data.watch)Object.assign(watch,result,this.stamp(),{phase:this.adapter.session.phase,stop:this.adapter.session.stop});
      }catch(e){
        if(!this.current())return false;
        Object.assign(watch,{...pxText.field("error",e.diagnostic??e.message),active:false,valid:false});
      }
      if(!changed)this.adapter.onChange?.(this.adapter,"watch");
    }
    if(this.adapter.controlWaiting)return changed;
    // Share the existing serialized observation loop. A closed editor or a
    // newer page request must never inherit an in-flight timer or its result.
    for(const [view,page] of this.pages){
      if(this.adapter.controlWaiting || !this.current())return changed;
      if(Date.now()<page.next)continue;
      const row={memory:view.memory};
      let error;
      try{await this.memory(page.address,page.length,row)}
      catch(e){error=e}
      if(this.pages.get(view)!==page || !this.current())continue;
      view.memory=row.memory;
      if(error)this.stopPage(view);
      else page.next=deadline(page.next,page.interval);
      if(page.notify)page.notify(error);
      else if(error){Object.assign(this.data,pxText.field("error",error.diagnostic??error.message));changed=true}
      else if(!changed)this.adapter.onChange?.(this.adapter,"memory");
    }
    if(this.adapter.controlWaiting)return changed;
    if(this.data.rtt.streaming && !this.mappedRtt && this.data.rtt.address!=null && Date.now()>=(this.nextRtt??0)) {
      this.nextRtt=Date.now()+85;
      try {changed=await this.readRtt() || changed}
      catch(e) {
        if(!this.current()) return false;
        this.nextRtt=Date.now()+1000;
        Object.assign(this.data.rtt,{streaming:false,ready:false,up:0,down:0,maxWrite:0,...pxText.field("status",e.diagnostic??e.message)});
        changed=true;
      }
    }
    return changed;
  }

  async handle(msg) {
    const a=this.adapter,d=this.data;
    if(!a.ready || msg.generation!==d.generation || !this.current()) return;
    d.error="";
    delete d.errorDiagnostic;
    try {
      switch(msg.type) {
        case "sample":{
          d.samplingError=null;
          const window={...requestWindow(msg,d.sampling,d.sampleVariables),...sampleLayout(d.sampleVariables,this.target.plan)};
          this.pendingSample=window;
          if(a.session.phase==="paused") await a.advance("continue");
          else if(a.session.phase==="attached"){
            if(!await this.prepareObservation())return;
            if(d.sampling && !d.sampling.rates.includes(window.rate)){
              this.pendingSample=null;
              throw pxText.error("当前调试时钟下所选采样率不可用，请重新选择采样率");
            }
          }
          if(!this.current()) return;
          if(!["running","attached"].includes(a.session.phase)) throw pxText.error("目标已停机，请核对断点后继续采样");
          if(this.pendingSample!==window) return;
          this.pendingSample=null;
          if(!window.continuous)this.recorder?.stop();
          this.window=window;
          d.armed=window.trigger?{...window.trigger,windows:0}:null;
          d.stream=window.continuous;
          d.busy=true;
          break;
        }
        case "stopSample": this.stopSample();break;
        case "watchOnce": case "watchStart":{
          const {watch}=d;
          if(!watch.variables.length)throw pxText.error("请先选择实时变量");
          if(a.session.phase!=="paused" && watch.variables.every(v=>v.haltOnly))
            throw pxText.error("选择的变量仅暂停时可读");
          if(!watchIntervals.includes(msg.interval))throw pxText.error("请选择刷新间隔");
          if(msg.type==="watchStart" && a.session.phase==="paused")throw pxText.error("处理器已暂停，可读取一次或在运行后开始刷新");
          delete watch.error;
          delete watch.errorDiagnostic;
          watch.active=false;
          if(!await this.prepareObservation())return;
          try{
            const result=await observe(this.board,this.target,watch,null,a.session.phase==="paused");
            if(!this.current() || d.watch!==watch)return;
            Object.assign(watch,result,this.stamp(),{stop:a.session.stop,active:msg.type==="watchStart",phase:a.session.phase,interval:msg.interval});
            this.nextWatch=Date.now()+watch.interval;
          }catch(e){watch.valid=false;Object.assign(watch,pxText.field("error",e.diagnostic??e.message));throw e}
          break;
        }
        case "watchStop": d.watch.active=false;break;
        case "watchReset":{
          const w=d.watch;
          for(const row of w.rows){
            row.changes=0;
            row.changed=false;
            row.min=row.max=Number.isFinite(row.value)?row.value:undefined;
          }
          break;
        }
        case "citeWindow": {
          const selected=this.frameFor(msg.id);
          if(msg.id!=null && !selected)throw pxText.error("所选窗口的原始数据已过期，仍可查看摘录摘要");
          if(selected){
            this.pinned.delete(selected.id);
            this.pinned.set(selected.id,selected);
            // Store raw data only in this adapter. No extra samples are
            // attached to webview updates or a VS Code model request.
            if(this.pinned.size>16)this.pinned.delete(this.pinned.keys().next().value);
          }else if(msg.release==="all")this.pinned.clear();
          else if(Number.isInteger(msg.release))this.pinned.delete(msg.release);
          d.cited=selected??(this.pinned.has(d.cited?.id) && msg.release!=null?d.cited:undefined);
          break;
        }
        case "readPeripheral":{
          const readings=await this.peripherals.read(this,msg.id,msg.version);
          if(readings){
            const row=readings.rows.at(-1);
            if(row)Object.assign(row,this.stamp());
            d.peripherals=readings;
          }
          break;
        }
        case "readTasks":{
          const os=d.rtos;
          if(!os || os.reading || os.unavailable)return;
          if(a.session.phase==="paused" && os.valid && os.stop===a.session.stop)return;
          // A delayed stop refresh must never turn into a running read.
          if(msg.stop!=null && (a.session.phase!=="paused" || a.session.stop!==msg.stop))return;
          os.reading=true;
          delete os.error;
          delete os.errorDiagnostic;
          a.onChange(a,"instruments");
          try{
            const next=await readTasks(this);
            if(this.current() && next)d.rtos=Object.assign(next,this.stamp());
          }catch(e){
            // Preserve the previous snapshot and its timestamp on a failed refresh.
            if(this.current() && !a.controlWaiting)Object.assign(os,{valid:false},pxText.field("error",e.diagnostic??e.message));
          }finally {delete os.reading}
          break;
        }
        case "stopRam": case "readRam": await this.readPage(msg); break;
        case "sendRtt":{
          const rtt=d.rtt,prev=rtt.tx;
          try {await this.writeRtt(msg.text,msg)}
          finally {if(Number.isSafeInteger(msg.id))rtt.ack={id:msg.id,accepted:rtt.tx-prev}}
          break;
        }
        case "peekRtt": await this.peekRtt(); break;
        case "readRtt": await this.readRtt(); break;
        case "selectRtt":this.selectRtt(msg.direction,msg.index);break;
        case "startRtt":{
          if(this.mappedRtt || d.rtt.address==null)throw pxText.error("当前会话只支持 RTT 只读预览");
          if(!["running","attached"].includes(a.session.phase))throw pxText.error("处理器运行后可连续接收");
          await this.readRtt();
          if(this.current() && d.rtt.ready && d.rtt.up){
            this.explicitRtt=true;
            d.rtt.streaming=true;
            this.nextRtt=Date.now()+85;
          }
          break;
        }
        case "stopRtt":this.explicitRtt=false;d.rtt.streaming=false;break;
        case "clearRtt":Object.assign(d.rtt,{entries:[],retained:0,trimmed:false});break;
        default: return;
      }
    } catch(e) {if(this.current()){Object.assign(d,pxText.field("error",e.diagnostic??e.message)); throw e}}
    finally {if(this.current()) a.onChange(a,"instruments")}
  }
}

module.exports={Instruments,requestWindow,waveform};
