"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const {spawn} = require("node:child_process");
const {createInterface} = require("node:readline");
const path = require("node:path");
const fs = require("node:fs");
const {hex} = require("../prototype/session.js");
const rvPlacement=require("./rv-placement.cjs");
const {access}=require("./hardware-points.cjs");
const rvRegisters=require("./cpu-registers.js").forMachine(243);
const {scalar,printable}=require("./signals.cjs");
const {memoryAccess,splitPayload,regionAt,peripheralReadIssue}=require("./memory-map.cjs");

// Halted RAM only. Split unaligned edges off the word stream without
// touching neighbouring bytes. Flash and MMIO have separate writers.
async function writeCpuRam(client,plan,address,data){
  if(!Number.isSafeInteger(address) || !data.length ||
      !plan.ramRanges?.some(r=>address>=r.start && address+data.length<=r.end))
    throw pxText.error("该位置不支持写入");
  for(let offset=0;offset<data.length;){
    const at=address+offset,left=data.length-offset;
    const width=at%4===0 && left>=4?4:at%2===0 && left>=2?2:1;
    const length=width===4?Math.min(4096,left-left%4):width;
    const result=await client.call("memory_write",{path:"progbuf",address:hex(at),width,
      data_base64:data.subarray(offset,offset+length).toString("base64")});
    if(result.written_bytes!==length || Number(result.address)!==at)
      throw pxText.error("目标内存写入不完整 {0}",hex(at));
    offset+=length;
  }
}

function binary() {
  const platform=process.platform+"-"+process.arch;
  const exe=path.join(__dirname,"runtime",platform,process.platform==="win32"?"probex-mcp.exe":"probex-mcp");
  if(!fs.existsSync(exe)) throw Error(pxText("此安装包缺少当前平台的内置 ProbeX 运行时 · {0}",platform));
  // Some VSIX installers do not retain Unix execute permissions.
  if(process.platform!=="win32" && !(fs.statSync(exe).mode & 0o100)) fs.chmodSync(exe,0o755);
  return exe;
}

// One stdio connection owns a session from launch until detach. Chat never
// opens the USB interface or performs a second read of a changing target.
class ProbeClient {
  constructor(elf,exe=binary(),flash=[],passive=false,start=spawn,isa="",dfp,launchElf=elf) {
    if(passive) this.requests=Object.create(null);
    const args=["--transport","stdio","--daemon","off","--toolset","debug"];
    for(const range of flash.length?flash:[null])
      args.push("--allow-flash-range",range?hex(range.start)+".."+hex(range.end):"none");
    if (elf) args.push("--allow-artifact-root",path.dirname(elf));
    for(const root of new Set([dfp].flat().filter(Boolean).map(file=>path.dirname(file))))
      args.push("--allow-artifact-root",root);
    const child=this.child=start(exe,args,{cwd:path.dirname(exe),windowsHide:true,
      env:{...process.env,PROBEX_LAZY_HARTS:"1",PROBEX_LAUNCH_ELF:!passive && flash.length?launchElf:undefined,PROBEX_PASSIVE_ATTACH:passive?"1":"0",
        PROBEX_RV32_XANDES:/xandes/i.test(isa)?"1":"0"}});
    this.pending=new Map();
    this.disconnectListeners=new Set();
    this.id=0;
    this.stderr="";
    child.stderr.on("data",data=>{this.stderr=(this.stderr+data).slice(-480)});
    const lost=err=>this.close(Error(pxText("ProbeX 运行时连接中断 · {0}",err.message)));
    child.on("error",err=>this.close(Error(err.code==="ENOENT"?pxText("此安装包缺少当前平台的内置 ProbeX 运行时"):err.message)));
    child.stdin.on("error",lost);
    child.stderr.on("error",lost);
    child.on("close",(code,signal)=>{
      clearTimeout(this.killTimer);
      this.fail(Error(pxText("probex-mcp 已退出 ({0}) {1}",signal??code,this.stderr)));
    });
    // readline forwards stream errors. Reject every outstanding request, even
    // when the child closes stdout but fails to exit after a USB disconnect.
    const lines=createInterface({input:child.stdout});
    lines.on("error",lost);
    lines.on("close",()=>this.close(Error(pxText("ProbeX 运行时输出已关闭 {0}",this.stderr))));
    lines.on("line",line=>{
      let response;
      try {response=JSON.parse(line)} catch {return}
      if(response?.method==="notifications/progress"){
        const {progressToken,progress,total}=response.params??{};
        this.pending.get(progressToken)?.advance?.(progress,total);
        return;
      }
      const pending=this.pending.get(response?.id);
      if (!pending) return;
      this.pending.delete(response.id);
      clearTimeout(pending.timer);
      if(response.error) pending.reject(Error(response.error.message));
      else if(!Object.hasOwn(response,"result")) pending.reject(Error(pxText("ProbeX 响应缺少 result")));
      else pending.resolve(response.result);
    });
  }
  onDisconnect(fn) {
    this.disconnectListeners.add(fn);
    return ()=>this.disconnectListeners.delete(fn);
  }
  fail(err) {
    if(this.closed)return;
    this.closed=err;
    for(const p of this.pending.values()) {clearTimeout(p.timer);p.reject(err)}
    this.pending.clear();
    for(const notify of this.disconnectListeners)notify(err);
    this.disconnectListeners.clear();
  }
  rpc(method,params,onProgress) {
    if(this.closed) return Promise.reject(this.closed);
    return new Promise((resolve,reject)=>{
      const id=++this.id;
      const flash=params.name==="probex_flash";
      if(flash)params={...params,_meta:{...params._meta,progressToken:id}};
      const request=JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n";
      const pending={resolve,reject};
      const lost=()=>this.close(Error((params.name??method)+pxText(" 响应超时，会话已关闭")));
      if(flash){
        // Only measured progress extends the idle deadline. Cancel once and
        // allow the backend to unwind the FLM before closing a stalled worker.
        let last=-1;
        pending.advance=(value,total=1)=>{
          if(!Number.isFinite(value) || value<=last)return;
          last=value;
          clearTimeout(pending.timer);
          pending.timer=setTimeout(()=>{
            delete pending.advance;
            pending.timer=setTimeout(lost,10000);
            this.send(JSON.stringify({jsonrpc:"2.0",method:"notifications/cancelled",
              params:{requestId:id,reason:"Flash progress stalled"}})+"\n");
          },60000);
          if(value>0 && Number.isFinite(total) && value<=total)onProgress?.(value/total);
        };
        pending.advance(0);
      }else pending.timer=setTimeout(lost,10000);
      this.pending.set(id,pending);
      this.send(request);
    });
  }
  send(line) {
    if(this.closed) throw this.closed;
    try {this.child.stdin.write(line)}
    catch(e) {this.close(e);throw e}
  }
  async init() {
    await this.rpc("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"probex-vscode",version:require("../package.json").version}});
    this.send('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  }
  async call(name,args={},onProgress) {
    if(this.closed)throw this.closed;
    // Stop through the owner so its committed RTT tail reaches the old channel.
    if(this.scopeOwner && !(name==="periodic_dump" && (args.scope_stream || args.scope_stop)) &&
        !(name==="rtt" && args.action==="write" && args.scope_write && this.scopeOwner.window?.slots)){
      const error=await this.scopeOwner.drainScope();
      if(error)throw error;
    }
    if(this.requests) {
      const key=[name,args.action].filter(Boolean).join(".");
      this.requests[key]=(this.requests[key]??0)+1;
    }
    if(name==="breakpoints" && ["set_bp","set_wp"].includes(args.action) && this.beforePoint)
      await this.beforePoint();
    const result=await this.rpc("tools/call",{name:"probex_"+name,arguments:args},onProgress);
    if(result?.isError || !result?.structuredContent) {
      const error=result?.structuredContent?.error;
      const message=String(error?.message??result?.content?.[0]?.text??pxText("缺少结构化响应"));
      if(name==="session_open" && /interface is busy/i.test(message))
        throw Error(args.probe+pxText(" 正被其他进程使用，请在该进程释放探针后重试。"));
      const failure=Error(name+" · "+message.slice(0,700));
      if(error?.code){
        failure.code=error.code;
        // ToolError::to_mcp_value adds "error" alongside the receipt fields.
        const {error:_,...receipt}=result.structuredContent;
        if(error.receipt || Object.keys(receipt).length)failure.receipt=error.receipt??receipt;
        if(["session_not_found","probe_not_found","target_flash_dirty"].includes(error.code))this.close(failure);
      }
      if(name!=="breakpoints" || args.action!=="flash_recovery"){
        if(!this.closed && !this.requests && /get_flash_recovery|saved Flash breakpoint transaction/i.test(message)){
          try{
            const {flash_recovery:status}=await this.call("breakpoints",{action:"flash_recovery"});
            if(status?.required){
              failure.message+=" · "+pxText("上次 Flash 断点未恢复 · {0} · {1} 个断点，{2} 个扇区",status.board??"Flash",status.points,status.sectors);
              if(status.error)failure.message+=" · "+status.error;
            }
          }catch{/* The original operation's failure is authoritative. */}
        }
      }
      throw failure;
    }
    const body=result.structuredContent;
    if(name==="breakpoints" && body.trigger_receipts && this.saveTriggers)
      await this.saveTriggers(body.trigger_receipts);
    return body;
  }
  close(err=Error(pxText("ProbeX 运行时会话已关闭"))) {
    if(this.closed)return;
    this.fail(err);
    const child=this.child;
    child.stdin.end();
    if(child.pid && child.exitCode==null && child.signalCode==null)
      this.killTimer=setTimeout(()=>child.kill(),2000).unref();
  }
}

async function probeQuery(args) {
  const client=new ProbeClient();
  try {
    await client.init();
    return await client.call("probe_discover",args);
  } finally {client.close()}
}


async function discover() {
  const {probes}=await probeQuery({action:"list"});
  return probes.map(p=>({...p,name:p.product||"ProbeX",address:p.serial??p.handle}));
}

// USB identity only. This is a setup action, never part of session_open.
// The same product/serial prefix can be used by several hardware profiles.
async function firmwareInfo(serial){
  const client=new ProbeClient();
  try {
    await client.init();
    const {capabilities}=await client.call("probe_discover",{action:"capabilities",probe:serial});
    const {probe,firmware}=await client.call("probe_discover",{action:"firmware_info",probe:serial})
      .catch(()=>({probe:serial}));
    if(probe!==serial)return;
    return {serial,capabilities,profileId:firmware?.profile_id,version:firmware?.version,hardware:firmware?.hardware_version};
  } finally {client.close()}
}

const {planImage}=require("./plan.cjs");
function segments(bytes,board,coreId) {
  return planImage(bytes,board,coreId).segments;
}

// Merge overlapping erase or word units, without writing the holes between them.
function alignedRanges(plan,unit) {
  const result=[];
  let lastRegion;
  for(const r of [...plan.ranges].sort((a,b)=>a.start-b.start)) {
    const start=Math.floor(r.start/unit)*unit,end=Math.ceil(r.end/unit)*unit;
    const last=result.at(-1);
    if(last && lastRegion===r.region && last.end>=start) last.end=Math.max(last.end,end);
    else result.push({start,end});
    lastRegion=r.region;
  }
  return result;
}
// Split a contiguous dirty run at physical block boundaries. Neither edge
// is rounded outwards: an unchanged sector must never be erased.
function* flashBatches({address,parts,bank,blockSize}){
  const sector=bank.sectorSize;
  const block=Number.isSafeInteger(blockSize) && blockSize>sector &&
    blockSize<=256*1024 && blockSize%sector===0 && (blockSize&(blockSize-1))===0 ? blockSize : 0;
  const perBlock=block/sector;
  const max=block ? Math.min(4,Math.floor(256*1024/block))*perBlock :
    Math.max(1,Math.floor(64*1024/sector));
  for(let i=0;i<parts.length;){
    const start=address+i*sector,remaining=parts.length-i;
    let count=Math.min(max,remaining);
    if(block){
      const offset=((start-bank.start)/sector)%perBlock;
      if(offset)count=Math.min(count,perBlock-offset);
      else if(count>=perBlock)count-=count%perBlock;
    }
    yield {address:start,parts:parts.slice(i,i+count),length:count*sector};
    i+=count;
  }
}
function flashBanks(t) {
  const banks=new Map();
  if(t.request!=="launch")return banks;
  for(const range of [...(t.plan.ranges??[]),...(t.flashRecovery?.ranges()??[])]){
    if(range.type!=="flash")continue;
    const bank=regionAt(t.plan.memoryMap,range.start);
    if(bank?.type!=="flash" || range.end>bank.end)
      throw Error(pxText("装载范围超出已启用的 Flash 窗口 {0}",hex(range.start)));
    if(!["xpi-v1","gd32vw553"].includes(bank.loader) || !Number.isSafeInteger(bank.sectorSize) || bank.sectorSize<1)
      throw Error(bank.name+pxText(" 缺少对应的 Flash 下载算法或扇区参数"));
    if(!banks.has(bank))banks.set(bank,[]);
    banks.get(bank).push(range);
  }
  // Resolve erase boundaries independently. Adjacent banks must never share a
  // transfer, even if they happen to have the same sector size.
  for(const [bank,ranges] of banks){
    const local=ranges.map(({start,end})=>({start:start-bank.start,end:end-bank.start}));
    const aligned=alignedRanges({ranges:local},bank.sectorSize).map(({start,end})=>
      ({start:start+bank.start,end:end+bank.start}));
    if(aligned.at(-1).end>bank.end)throw Error(pxText("擦除范围超出 {0} 窗口",bank.name));
    banks.set(bank,aligned);
  }
  return banks;
}
function flashRanges(t){
  return [...flashBanks(t).values()].flat();
}
function overlay(address,original,loads) {
  const data=Buffer.from(original);
  for(const s of loads) {
    const start=Math.max(s.address,address),end=Math.min(s.address+s.data.length,address+data.length);
    if(start<end) s.data.copy(data,start-address,start-s.address,end-s.address);
  }
  return data;
}
const {csr}=require("./insight-registers.js");
const registerNames=["pc",...Array.from({length:32},(_,i)=>"x"+i),...Object.keys(csr)];
// probex-core protocol.rs, CAP_MEMORY_BATCH. MCP exposes this flag in the
// full capability mask, not in older versions' named capability subset.
const CAP_MEMORY_BATCH=1n<<29n;
// Share the capture format and breakpoint ownership across transports.
// The actual bus, register, reset and wait operations belong to each driver.
class TargetBoard {
  constructor(target,client) {
    this.target=target;
    this.client=client;
    this.points=new Set();
    this.flashPoints=new Set();
    this.rvAuto=new Set();
    this.releasedSlots=0;
    this.watches=new Map();
    this.protocol={...(client.requests && {requests:client.requests}),clockMHz:target.clock,capabilities:[],registerReads:0,memoryReads:0,
      readBytes:0,rttReads:0,rttWrites:0,captures:0,samples:0,lateFrames:0};
  }
  async chunks(ranges,size=4096,read=this.read) {
    const chunks=[];
    for(const {start,end} of ranges) for(let address=start;address<end;address+=size)
      chunks.push({address,data:await read.call(this,address,Math.min(size,end-address))});
    return chunks;
  }
  async runTo(address) {
    await this.point(address,true);
    try {
      await this.control("resume");
      const r=await this.control("wait_stop",{timeout_ms:3500});
      if(r.stopped && this.target.catchFaults && r.observation?.vectorCatch)return r.observation;
      if(!r.stopped && this.target.board==="hpm6e00evk" && this.target.plan.entryLoad?.type==="flash")
        throw pxText.error("启动时未命中 {0}。请检查 HPM6E00EVK 的 SW2 第 1、2 位是否均为 OFF（QSPI NOR 启动），并核对启动头和停机函数。",hex(address));
      if(!r.stopped && this.target.plan?.provider==="hpm" && this.target.plan.entryLoad?.type==="flash")
        throw pxText.error("启动时未命中 {0}。请检查 {1} 的 NOR 启动模式、启动头和停机函数。",hex(address),this.target.plan.chip);
      if(!r.stopped || Number(r.observation?.pc)!==address)
        throw Error(pxText("启动时未命中 {0}，请检查启动头和停机函数",hex(address)));
      return r.observation;
    } finally {
      if((await this.control("status")).state==="running") await this.control("halt");
      await this.point(address,false);
    }
  }
  async capture(observation,values) {
    const registers=values??await this.registers();
    const pc=registers.pc,t=this.target;
    if(observation?.pc!=null && Number(observation.pc)!==pc) throw Error(pxText("停机 PC 与寄存器读取不一致"));
    // Bound the initial watch list even for a full SDK image. Always include
    // the selected channels. Read cached ranges from the halted hart.
    const vars=[...new Set([...t.variables.slice(0,32),...t.sampleVariables])];
    const ranges=vars.map(v=>({start:v.address,end:v.address+v.size}));
    const size=t.ramSize??128;
    if(size)ranges.unshift({start:t.ram,end:t.ram+size});
    for(const r of ranges)r.region=regionAt(t.plan.ramRanges??[],r.start)?.name;
    const windows=await this.stoppedWindows(alignedRanges({ranges},4));
    const bytes=(addr,size)=>{
      const {address,data}=windows.find(w=>addr>=w.address && addr+size<=w.address+w.data.length);
      return data.subarray(addr-address,addr-address+size);
    };
    const variables=Object.fromEntries(vars.map(v=>[v.name,printable(scalar(bytes(v.address,v.size),v))]));
    return {pc,registers,...(observation?.vectorCatch && {vectorCatch:true}),deviceStop:observation?.stop_id,variables,ramBytes:size?[...bytes(t.ram,size)]:undefined,time:Date.now()};
  }
  // Only persistent user points are eligible. Run-to and F10 remain
  // hardware operations. The runtime owns patching, step-over and recovery.
  async breakpointKind(address){
    // Auto may have moved since set_bp. Query the runtime inventory only
    // for an actual stop, never a target read or a polling operation.
    if(this.autoPoints?.has(address)){
      try{
        const {breakpoints}=await this.client.call("breakpoints",{action:"list_bp",ap:this.ap});
        return breakpoints.find(p=>Number(p.address)===address)?.kind??"unknown";
      }catch{return "unknown"}
    }
    return this.flashPoints.has(address)?"software":"hardware";
  }
  canFlashPoint(address,persistent){
    const t=this.target;
    return persistent && t.flashBreakpoints && t.request==="launch" &&
      (t.plan.machine!==40 || t.plan.flashBanks?.some(bank=>bank.loader &&
        address>=bank.start && address<bank.end)) &&
      t.plan.ranges.some(r=>r.type==="flash" && address>=r.start && address<r.end);
  }
  // DAP pre-arms a whole layout in one write. Direct instruction edits and
  // grouped installs must have the same durable intent before runtime placement.
  async installAuto(address,options){
    await this.target.flashRecovery?.arm(options.group??[address]);
    return this.client.call("breakpoints",{action:"set_bp",kind:"auto",address:hex(address),...options});
  }
  async flashPoint(address,enable,persistent,deferred){
    const t=this.target,arm=t.plan?.machine===40;
    const managed=arm?this.autoPoints:this.flashPoints;
    if(enable?!this.canFlashPoint(address,persistent):!managed.has(address))return false;
    if(!arm && enable && !deferred)await this.borrowEbreak?.();
    const options={...(deferred && {defer_flash:true}),...(arm?{device:t.plan.chip,ap:this.ap}:enable?rvPlacement.placement(this,address):{})};
    const result=enable?await this.installAuto(address,options):
      await this.client.call("breakpoints",{action:"clear_bp",kind:"auto",address:hex(address),...options});
    if(!arm && enable && result.waiting_hardware===address){
      this.waitingHardware.add(address);
      return true;
    }
    this.waitingHardware?.delete(address);
    if(deferred && result.deferred===address){
      deferred.add.push(address);
      return true;
    }
    if(!arm && result.exchange!=null){
      if(deferred?.moves){
        await rvPlacement.transfer(this,result.exchange,address);
        deferred.moves.push([address,result.exchange]);
        deferred.add.push(result.exchange);
        return true;
      }
      await rvPlacement.exchange(this,address,result.exchange);
      this.rvAuto.add(address);
      this.points.add(address);
      return true;
    }
    if(enable?!result.set || Number(result.address)!==address:!result.cleared)
      throw pxText.error("Flash 断点操作未完成 · {0}",hex(address));
    if(!arm)enable?this.rvAuto.add(address):this.rvAuto.delete(address);
    // RV auto already tries a hardware trigger before a Flash patch.
    if(enable && !arm && result.kind!=="software"){
      this.points.add(address);
      if(this.releasedSlots)this.releasedSlots--;
      return true;
    }
    for(const set of [managed,this.points])enable?set.add(address):set.delete(address);
    return true;
  }
  async point(address,enable,persistent=false,deferred) {
    if(this.points.has(address)===enable) return;
    if(!this.target.byAddress.has(address)) throw Error(pxText("无效断点地址"));
    if(await this.flashPoint(address,enable,persistent,deferred))return;
    await this.client.call("breakpoints",{action:enable?"set_bp":"clear_bp",kind:!enable && persistent && this.rvAuto.has(address)?"auto":"hardware",address:hex(address)});
    if(enable) this.points.add(address);
    else {
      this.points.delete(address);
      if(persistent)this.rvAuto.delete(address);
      if(persistent && this.flashPoints.size)this.releasedSlots++;
    }
  }
  disconnect() {
    return this.closing??=this.release();
  }
}
class Board extends TargetBoard {
  // Logical DAP points without an installed trigger or Flash patch.
  waitingHardware=new Set();
  constructor(target,client,link) {
    client??=link?.client??new ProbeClient(target.elfPath,undefined,flashRanges(target),target.request==="attach",spawn,target.image?.empty?target.plan.extensions?.join("_"):target.image?.isa);
    if(target.plan?.harts?.length>1){
      link??=new (require("./hart-link.cjs").HartLink)(client);
      client=link.port(target);
    }
    super(target,client);
    this.link=link;
    const {mode="riscv",transport="jtag",hart=target.plan?.hart??0}=target.connection??{};
    this.connection={mode,transport,hart};
    if(target.triggerState){
      const key="rvTriggers."+JSON.stringify([target.probe.address,target.board,target.plan.idcode,hart]);
      this.ebreakKey="dcsr."+key;
      let saved=target.triggerState.get(key);
      this.triggerRecord=()=>saved;
      if(target.request==="attach" && this.triggerRecord())client.beforePoint=async()=>{
        await this.recoverTriggers();
        client.beforePoint=undefined;
      };
      client.saveTriggers=async receipts=>{
        const next=receipts.length?receipts:undefined;
        if(require("node:util").isDeepStrictEqual(saved,next))return;
        await target.triggerState.update(key,next);
        saved=next;
      };
    }
  }
  async ebreakBits(){
    const r=await this.client.call("register_batch",{mode:"riscv_csr",ops:[{op:"read",csr:0x7b0}]});
    if(!Number.isInteger(r.items?.[0]?.value))throw Error("DCSR read failed");
    return r.items[0].value;
  }
  // Match probex-core DCSR_EBREAK_MASK. Only the current hart and the bits
  // missing before the first software patch belong to this launch.
  async borrowEbreak(){
    if(!this.ebreakKey || this.ebreakLoan!=null)return;
    const bits=0xb000&~await this.ebreakBits();
    if(bits)await this.target.triggerState.update(this.ebreakKey,bits);
    this.ebreakLoan=bits;
  }
  async releaseEbreak(){
    if(!this.ebreakKey)return;
    const bits=this.target.triggerState.get(this.ebreakKey)&0xb000;
    if(bits){
      const current=await this.ebreakBits();
      if(current&bits){
        const r=await this.client.call("register_batch",{mode:"riscv_csr",ops:[
          {op:"write",csr:0x7b0,value:(current&~bits)>>>0},{op:"read",csr:0x7b0}]});
        if(!Number.isInteger(r.items?.[1]?.value) || (r.items[1].value&bits))throw Error("DCSR restore failed");
      }
      await this.target.triggerState.update(this.ebreakKey,undefined);
    }
    this.ebreakLoan=undefined;
  }
  // Only the original hart can consume its firmware receipts. Never discover
  // or stop a passive target on attach. An explicit point edit already owns it.
  async recoverTriggers(client=this.client){
    const receipts=this.triggerRecord?.();
    if(!receipts?.length)return;
    const result=await client.call("breakpoints",{action:"rv_restore",receipts});
    if(result.restored)await this.client.saveTriggers([]);
  }
  async releaseLostTriggers(){
    if(!this.triggerRecord?.()?.length)return;
    const {child}=this.client;
    if(child.exitCode==null && child.signalCode==null)
      await new Promise(resolve=>child.once("close",resolve));
    const t=this.target,client=new ProbeClient();
    let opened=false,resume=false;
    try{
      await client.init();
      const info=await client.call("session_open",{...this.connection,probe:t.probe.address,clock_hz:t.clock*1e6});
      opened=true;
      if(Number(info.interface.idcode)!==t.plan.idcode || info.opened.default_hart!==this.connection.hart ||
          info.opened.probe!==t.probe.address)return;
      const {result}=await client.call("core_control",{action:"status"});
      if(result.state==="running"){
        await client.call("core_control",{action:"halt"});
        resume=true;
      }
      await this.recoverTriggers(client);
    }finally{
      try{
        if(resume)await client.call("core_control",{action:"resume"});
        if(opened)await client.call("session_manage",{action:"close"});
      }finally{client.close()}
    }
  }
  async control(action,options={}) {
    this.stopRegisters=undefined;
    const r=(await this.client.call("core_control",{action,...options})).result;
    const {context,observation}=r;
    // Like the SWD driver, use only the context attached to this exact
    // stop. The RISC-V runtime reports ABI names, GPR requests use xN.
    if(context?.registers && context.hart===this.connection.hart && observation?.state==="halted" &&
        context.stop_id!=null && context.stop_id===observation.stop_id &&
        Number(context.registers.pc)===Number(observation.pc)){
      this.stopRegisters=Object.fromEntries(Object.entries(context.registers)
        .filter(([,value])=>value!=null && Number.isInteger(Number(value)))
        .map(([name,value])=>[rvRegisters.normalize(name),Number(value)]));
      this.protocol.fusedStops=(this.protocol.fusedStops??0)+1;
    }
    return r;
  }
  // Only the runtime can confirm trigger exhaustion and XPI eligibility.
  // Add and remove overlays together so a replacement only rewrites a sector once.
  async installPoints(rounds,remove=[],halted=false){
    const errors=new Map(),batch={add:[],moves:halted?[]:undefined};
    // Snapshot existing owners before any priority transfers. A displaced
    // address in a later round must never be allocated a second time.
    const fresh=rounds.map(round=>round.filter(pc=>!this.points.has(pc)));
    try{
      for(const round of fresh){
        const order=this.target.flashBreakpoints && this.target.request==="launch"?
          await rvPlacement.ordered(this,round):round;
        for(const pc of order){
          try{await this.point(pc,true,true,batch)}
          catch(e){errors.set(pc,e.message)}
        }
      }
      if(halted && errors.size){
        if(!batch.moves.length)return errors;
        throw Error(errors.values().next().value);
      }
      if(halted)await rvPlacement.applyLayout(this,batch.add,remove);
      else await rvPlacement.commit(this,batch.add,remove);
    }catch(e){
      if(batch.moves?.length)await rvPlacement.rollback(this,e,batch.moves.reverse().map(([hot,cold])=>async()=>{
        await rvPlacement.transfer(this,hot,cold);
      }));
      if(remove.length || !batch.add.length)throw e;
      for(const pc of batch.add)if(!this.points.has(pc))errors.set(pc,e.message);
    }
    return errors;
  }
  async removeFlashPoints(keep){
    const remove=[...this.flashPoints].filter(pc=>!keep?.has(pc));
    await rvPlacement.commit(this,[],remove);
  }
  get returnContext(){return "brief"}
  async waitForState(state) {
    for(let attempt=0;attempt<25;attempt++) {
      const status=await this.control("status");
      if(status.state===state) return;
      await new Promise(resolve=>setTimeout(resolve,40));
    }
    throw Error(pxText("Hart {0} 未进入预期状态 {1}",this.connection.hart,state));
  }
  busAddress(address,length) {
    // The selected core's memory map translates CPU-local RAM to the bus alias.
    // ROM, XPI and already translated bus addresses pass through unchanged.
    const end=address+length;
    if(!Number.isSafeInteger(address)||address<0||!Number.isSafeInteger(length)||length<1||end>0x100000000)
      throw Error(pxText("无效的 RV32 内存范围"));
    for(const r of this.target.plan.ramRanges??[]) {
      if(r.bus==null || r.bus===r.start || address>=r.end || end<=r.start)continue;
      if(address<r.start || end>r.end)throw Error(pxText("SBA 访问跨越本地 RAM 边界 {0}",hex(address)));
      return r.bus+(address-r.start);
    }
    return address;
  }
  async read(address,length) {
    const bus=this.busAddress(address,length);
    // A 4096-byte DAP request at an unaligned address spans 4100 bytes after
    // word alignment. ProbeX limits each explicit memory transfer to 4096.
    if(length>4096){
      const parts=await this.chunks([{start:address,end:address+length}]);
      return Buffer.concat(parts.map(p=>p.data));
    }
    const r=await this.client.call("memory_read",{path:"sba",address:hex(bus),width:4,length,format:"base64"});
    const bytes=Buffer.from(r.data,"base64");
    if(bytes.length!==length || Number(r.address)!==bus) throw Error(pxText("目标内存读取不完整 {0}",hex(address)));
    this.protocol.memoryReads++;
    this.protocol.readBytes+=length;
    return bytes;
  }
  async write({address,data}) {
    await writeCpuRam(this.client,this.target.plan,address,data);
    const offset=address%4;
    const bytes=await this.cpuBytes(address-offset,Math.ceil((offset+data.length)/4)*4);
    if(!data.equals(bytes.subarray(offset,offset+data.length))) throw Error(pxText("RAM 回读校验失败 {0}",hex(address)));
  }
  async readPeripheral(address,width=4) {
    // Exact SBA is a single confirmed transaction. Never burst, prefetch
    // adjacent registers, change halt state or retry a peripheral read.
    const issue=peripheralReadIssue(address,width);
    if(issue)throw pxText.error(issue);
    if(!this.protocol.capabilities?.includes("memory_exact"))
      throw Error(pxText("探针未提供精确外设读取，请使用支持此功能的固件"));
    const result=await this.client.call("memory_read",{path:"exact",address:hex(address),width,length:width,format:"base64"});
    const receipt=result.exact_receipt;
    const bytes=Buffer.from(result.data??"","base64");
    if(!receipt || Number(result.address)!==address || receipt.address!==address || receipt.width!==width ||
        receipt.requested_items!==1 || receipt.completed_items!==1 || bytes.length!==width ||
        receipt.primary_status!=="Ok" || receipt.cleanup_status!=="Ok" || receipt.cleanup_uncertain ||
        receipt.current_item_may_have_taken_effect)
      throw Error(pxText("未完整读取外设寄存器 {0}{1}",hex(address),receipt?.primary_status?" · "+receipt.primary_status:""));
    this.protocol.peripheralReads=(this.protocol.peripheralReads??0)+1;
    return bytes.readUIntLE(0,width);
  }
  async registers(names=registerNames) {
    if(this.stopRegisters && names.every(name=>name in this.stopRegisters))
      return Object.fromEntries(names.map(name=>[name,this.stopRegisters[name]]));
    const r=await this.client.call("register_dump",{group:"custom",names});
    this.protocol.registerReads++;
    return Object.fromEntries(names.map(name=>{
      const value=r.registers[name]?.dec;
      if (!Number.isSafeInteger(value)) throw Error(pxText("读取寄存器失败 {0}",name));
      return [name,value];
    }));
  }
  // While halted, read the same cached word the CPU sees. These are CPU
  // addresses (no SBA translation), including per-hart local RAM.
  async cpuBytes(address,length) {
    if(length>4096){
      const chunks=[];
      for(let i=0;i<length;i+=4096)chunks.push(await this.cpuBytes(address+i,Math.min(length-i,4096)));
      return Buffer.concat(chunks);
    }
    const r=await this.client.call("memory_read",{path:"progbuf",address:hex(address),width:4,length,format:"base64"});
    const bytes=Buffer.from(r.data,"base64");
    if(bytes.length!==length || Number(r.address)!==address)throw Error(pxText("无法完整读取处理器内存 {0}",hex(address)));
    this.protocol.memoryReads++;
    this.protocol.readBytes+=length;
    return bytes;
  }
  async cpuWord(address) {
    return (await this.cpuBytes(address,4)).readUInt32LE();
  }
  async writeRegister(name,value){
    this.stopRegisters=undefined;
    if(name==="pc" || Object.hasOwn(csr,name)){
      // DPC is the halted hart's resume address.
      const id=name==="pc"?0x7b1:csr[name];
      await this.client.call("register_batch",{mode:"riscv_csr",ops:[{op:"write",csr:id,value}]});
    }else{
      if(!/^x(?:[1-9]|[12]\d|3[01])$/.test(name))throw pxText.error("该位置不支持写入");
      await this.client.call("register_batch",{mode:"riscv_gpr",ops:[{op:"write",name,value}]});
    }
  }
  async setRegisters({mstatus,...gprs}) {
    this.stopRegisters=undefined;
    const r=await this.client.call("register_batch",{mode:"riscv_csr",ops:[
      {op:"write",csr:0x300,value:mstatus},{op:"read",csr:0x300}]});
    if(r.items[1]?.value!==mstatus) throw Error(pxText("mstatus 写入校验失败"));
    const ops=Object.entries(gprs).map(([name,value])=>({op:"write",name,value}));
    const check=await this.client.call("register_batch",{mode:"riscv_gpr",ops:[...ops,...ops.map(({name})=>({op:"read",name}))]});
    for(const {name,value} of ops)
      if(check.reads[name]?.value!==value) throw Error(name+pxText(" 写入校验失败"));
  }
  async captureWindows(ranges) {
    // The 128-byte memory viewer and contiguous objects use block reads. Fold
    // scattered scalar words into one ProbeX 0x26 request when advertised.
    const batch=this.protocol.capabilities.includes("memory_batch");
    const singles=ranges.filter(r=>r.end-r.start===4);
    if(!batch || singles.length<2)return this.chunks(ranges);
    const windows=await this.chunks(ranges.filter(r=>r.end-r.start!==4));
    const addresses=singles.map(r=>this.busAddress(r.start,4));
    const {words}=await this.client.call("memory_read",{path:"sba",addresses});
    if(words?.length!==addresses.length)throw Error(pxText("ProbeX SBA 批读结果不完整"));
    for(const [i,{start}] of singles.entries()) {
      const word=words[i];
      if(Number(word?.addr)!==addresses[i] || !Number.isInteger(word.dec) || word.dec<0 || word.dec>0xffffffff)
        throw Error(pxText("ProbeX SBA 批读结果与目标地址不符 {0}",hex(start)));
      const data=Buffer.alloc(4);
      data.writeUInt32LE(word.dec);
      windows.push({address:start,data});
    }
    this.protocol.memoryReads++;
    this.protocol.batchReads=(this.protocol.batchReads??0)+1;
    this.protocol.batchWords=(this.protocol.batchWords??0)+words.length;
    this.protocol.readBytes+=4*words.length;
    return windows;
  }
  async stoppedWindows(ranges) {
    const bus=[],windows=[];
    for(const {start,end} of ranges){
      if(memoryAccess(this.target,start,end-start,true)==="progbuf")
        windows.push({address:start,data:await this.cpuBytes(start,end-start)});
      else bus.push({start,end});
    }
    return bus.length?windows.concat(await this.captureWindows(bus)):windows;
  }
  async resetAndHalt(){
    this.resetOnExit=true;
    await this.control("reset",{reset_kind:"ndm",halt_on_reset:true});
    await this.waitForState("halted");
  }
  async loadRam(loads,enter=true) {
    const t=this.target;
    const ranges=t.plan.ranges.filter(r=>r.type==="ram");
    if(!ranges.length)return;
    // Preserve only direct RAM writes until verification completes. Reset can
    // change memory, so capture the halted CPU view after reset and init hooks.
    const undo=[];
    try {
      for(const segment of loads){
        const {address,data}=segment;
        const offset=address%4;
        const before=await this.cpuBytes(address-offset,Math.ceil((offset+data.length)/4)*4);
        undo.push({address,data:before.subarray(offset,offset+data.length)});
        await this.write(segment);
      }
      await this.control("fence_i");
    } catch(error) {
      const failures=[];
      for(const segment of undo.reverse()){
        try{await this.write(segment)}catch(e){failures.push(e)}
      }
      if(undo.length){
        try{await this.control("fence_i")}catch(e){failures.push(e)}
      }
      if(failures.length)throw new AggregateError([error,...failures],
        error.message+" · RAM rollback: "+failures.map(e=>e.message).join(", "));
      throw error;
    }
    if(!enter)return;
    const {mstatus}=await this.registers(["mstatus"]);
    this.resetOnExit=true;
    await this.setRegisters({mstatus:(mstatus & ~8)>>>0,pc:t.entry});
  }
  async program(address,data,onProgress) {
    const r=await this.client.call("flash",{action:"program",board:this.target.plan.backendBoard??this.target.board,address:hex(address),
      verify:true,erase:true,confirm:true,reset_and_run:false,data_base64:data.toString("base64")},onProgress);
    const report=r.verify_report;
    if(Number(r.base_addr)!==address || r.programmed_bytes!==data.length || !r.verify ||
        report?.total_bytes!==data.length || report.mismatches?.length!==0)
      throw Error(pxText("Flash 写入校验失败 {0}",hex(address)));
    return r.timings?.acceleration;
  }
  async loadFlash(loads,windows=flashBanks(this.target),progress) {
    const t=this.target;
    const banks=[],dirty=[],skipped=[];
    this.resetOnExit=true;
    // Check all bank geometries before issuing the first erase.
    for(const [bank,ranges] of windows){
      // The MCP board resolver auto-configures XPI only. Bind the built-in
      // GD32 algorithm by exact order code before querying its geometry.
      if(bank.loader==="gd32vw553")await this.client.call("flash",{action:"configure_manifest",
        manifest:JSON.stringify({gd32vw553_code_flash:t.plan.part})});
      const {geometry}=await this.client.call("flash",{action:"geometry",board:t.plan.backendBoard??t.board,address:hex(bank.start)});
      if(geometry?.sector_size!==bank.sectorSize || !Number.isSafeInteger(geometry.total_size) ||
         ranges.some(r=>r.end>bank.start+geometry.total_size))
        throw Error(bank.name+pxText(" 板载 Flash 容量或扇区大小与加载计划不符"));
      banks.push({name:bank.name,base:hex(bank.start),sectorSize:bank.sectorSize,capacity:geometry.total_size});
      progress?.compare();
      const blockSize=bank.loader==="xpi-v1"?geometry.block_size:undefined;
      // Compare while the selected loader still maps this bank.
      for(const {start,end} of ranges){
        let batch;
        for(let address=start;address<end;){
          const limit=t.flashRecovery?.windowEnd?.(address,bank.sectorSize,end)??address+bank.sectorSize;
          const base=address,parts=[];
          for(let at=address;at<limit;at+=bank.sectorSize)parts.push(await this.read(at,bank.sectorSize));
          const data=parts.length===1?parts[0]:Buffer.concat(parts);
          const next=overlay(address,data,loads);
          t.flashRecovery?.merge(address,data,next,loads);
          for(const part of parts){
            const bytes=next.subarray(address-base,address-base+part.length);
            const same=bytes.equals(part);
            if(same){
              skipped.push(hex(address));
              batch=undefined;
            }else{
              // Keep the boot configuration sector separate. Write batches
              // high to low, with ascending bytes inside each request.
              if(!batch){
                batch={address,parts:[],bank,blockSize};
                dirty.push(batch);
              }
              batch.parts.push(bytes);
              if(address===bank.start)batch=undefined;
            }
            progress?.advance(same?2*part.length:part.length);
            address+=bank.sectorSize;
          }
        }
      }
    }
    t.flash={banks,changed:[],skipped:skipped.reverse()};
    if(banks.length===1)Object.assign(t.flash,{sectorSize:banks[0].sectorSize,capacity:banks[0].capacity});
    const batches=dirty.flatMap(run=>Array.from(flashBatches(run)));
    for(const {address,parts,length} of batches.reverse()){
      const data=parts.length===1?parts[0]:Buffer.concat(parts,length);
      const stats=await this.program(address,data,progress?.program(length));
      if(stats)(t.flash.operations??=[]).push({address:hex(address),length,...stats});
      progress?.advance(length);
      for(let i=parts.length-1;i>=0;i--)t.flash.changed.push(hex(address+i*parts[i].length));
    }
    progress?.reset();
    await this.resetAndHalt();
  }
  capabilities(iface){
    if(!iface)return;
    this.protocol.version=iface.tunnel_version;
    const dtmcs=Number(iface.dtmcs);
    if(Number.isInteger(dtmcs) && dtmcs>0 && dtmcs<=0xffffffff){
      const extra=iface.adaptive_extra_idle;
      this.target.dmi=this.protocol.dmi={addressBits:dtmcs>>>4&63,idle:dtmcs>>>12&7,extraIdle:Number.isInteger(extra) && extra>0?extra:0};
    }
    const capabilities={...iface.capabilities};
    const mask=iface.riscv_capability_mask_hex;
    if(/^0x[\da-f]+$/i.test(mask)){
      const bits=BigInt(mask);
      if(bits&CAP_MEMORY_BATCH)capabilities.memory_batch=true;
      // ProbeX Insight rvCapabilities: caps1 bit 3, caps2 bits 0–6 and PX ETH timed slots (12–13).
      const caps2=Number(bits>>64n&0xffffffffn);
      const scopeTail=process.platform==="linux" && process.arch==="x64";
      this.target.rvSampling={scopeTail,slots:scopeTail && !!(caps2&4096),
        wideSlots:scopeTail && (caps2&0x3000)===0x3000,periodic:!!(bits&1n<<35n),
        fixedWordWithRegionFallback:!!(caps2&1),fixedRegions20MHz:!!(caps2&2),
        timerRegions20MHz:!!(caps2&4),pacedRegions:!!(caps2&8),regionRtt:!!(caps2&16),
        frameRtt:!!(caps2&32),busService:!!(caps2&64)};
    }
    this.protocol.capabilities=Object.keys(capabilities).filter(k=>capabilities[k]===true);
  }
  async completeAttach() {
    if(!this.deferred) return;
    const result=await this.client.call("session_manage",{action:"complete_attach"});
    this.deferred=false;
    this.capabilities(result?.interface);
  }
  async open() {
    const t=this.target;
    const {mode,transport,hart}=this.connection;
    if(mode!=="riscv" || !["jtag","cjtag"].includes(transport) || !Number.isSafeInteger(hart) || hart<0 ||
       (t.plan.harts && !t.plan.harts.includes(hart)) || (t.plan.hart!=null && t.plan.hart!==hart))
      throw Error(pxText("RISC-V 调试需要有效的 Hart 和 JTAG 或 cJTAG 连接"));
    const connection={probe:t.probe.address,mode,transport,hart,clock_hz:t.clock*1e6};
    if(t.request==="attach") {
      // ProbeX configures only the transport pins. Do not discover the CPU,
      // examine ROM/ELF bytes, poll status or arm triggers on entry or exit.
      await this.client.init();
      const info=await this.client.call("session_open",{...connection,defer_discovery:true});
      // Firmware flags are already in session_open. Do not discover the CPU.
      this.capabilities(info?.interface);
      this.opened=this.deferred=true;
      return;
    }
    if(t.request!=="launch" || !t.plan.capabilities?.launch)
      throw Error(pxText("所选 Hart 不支持下载。{0}",t.plan.launchHint??""));
    // Program the same image snapshot used for DWARF and address planning.
    const loads=t.image.loadSegments??segments(t.image.debugBytes,t.board,t.coreId);
    const payload=splitPayload(t.plan,loads);
    const windows=flashBanks(t);
    const bootFromFlash=t.plan.entryLoad.type==="flash";
    await this.client.init();
    if(t.flashBreakpoints && windows.size)connection.board=t.plan.backendBoard??t.board;
    const info=await this.client.call("session_open",connection);
    this.opened=true;
    if(!info.interface || !info.opened)throw Error(pxText("ProbeX 没有返回目标连接信息"));
    t.idcode=info.interface.idcode;
    this.capabilities(info.interface);
    if (Number(t.idcode)!==t.plan.idcode || info.opened.default_hart!==hart || info.opened.probe!==t.probe.address)
      throw Error(pxText("JTAG 识别结果与 {0} 的调试配置不符，请检查探针、芯片和目标核。",t.board));
    // A TAP ID is a transport check. The selected board describes the memory
    // layout. Neither the TAP nor one ROM revision identifies a specific PCB.
    const symbols=await this.client.call("symbols_load",{elf_path:t.elfPath,core:{hart}});
    if(symbols.rtt_control_addr!=null && Number(symbols.rtt_control_addr)!==t.rttAddress)
      throw Error(pxText("RTT 控制块地址与 ELF 不一致"));
    const {state}=await this.control("status");
    if(!["running","halted"].includes(state)) throw Error(pxText("无法确认 Hart {0} 状态",hart));
    this.originalState=state;
    if(state==="running") await this.control("halt");
    await this.recoverTriggers();
    if(t.initScript)await require("./init-script.cjs").run(this);
    // The Flash algorithm uses scratch RAM and resets the target. Install
    // file-backed RAM ranges afterwards. A Flash LMA copied to a RAM VMA
    // belongs to the boot process, not to the direct RAM writes.
    if(windows.size){
      await require("./flash-progress.cjs").withFlashProgress(t,[...windows.values()].flat(),async progress=>{
        await this.loadFlash(payload.flash,windows,progress);
        await t.flashRecovery?.downloaded();
      });
    }
    await this.releaseEbreak();
    // Reset can invalidate local RAM. Finish it before writing and verifying the image.
    if(require("./drivers.cjs").resetStage(t,t.plan)==="ram")await this.resetAndHalt();
    if(t.postResetScript)await require("./init-script.cjs").run(this,"postResetScript");
    await this.loadRam(payload.ram,!bootFromFlash);
    const obs=bootFromFlash || t.stopAddress!==t.entry ? await this.runTo(t.stopAddress) : undefined;
    const initial=await this.capture(obs);
    if(initial.pc!==t.stopAddress) throw Error(pxText("启动 PC 与 ELF 不符"));
    t.download=loads.map(s=>({address:hex(s.address),bytes:s.data.length,verified:true}));
    if(windows.size && !payload.ram.length)this.resetOnExit=false;
    return initial;
  }
  async watch(point,enable) {
    const {address,size,accessType}=point;
    if(enable){
      const r=await this.client.call("breakpoints",{action:"set_wp",address:hex(address),
        wp_mode:access[accessType],wp_length:size,wp_access_size:0});
      if(!r?.set)throw Error(pxText("无法设置数据断点 {0}",hex(address)));
      this.watches.set(address,point);
    }else if(this.watches.has(address)){
      const r=await this.client.call("breakpoints",{action:"clear_wp",address:hex(address)});
      if(!r?.cleared)throw Error(pxText("无法移除数据断点 {0}",hex(address)));
      this.watches.delete(address);
    }
  }
  async step(pc,guard={},count=1) {
    const current=this.points.has(pc) && !this.flashPoints.has(pc);
    if (current) await this.point(pc,false);
    try {
      const r=await this.control("step",{...guard,steps:count,context:"debug"});
      if(r.guard_accepted===false || r.stepped!=null && r.stepped!==count)
        throw pxText.error("停机位置已改变，单步已中止");
      const obs=r.observation??(await this.control("status")).observation;
      if(obs?.pc==null || obs.state && obs.state!=="halted")throw pxText.error("无法读取停机地址");
      await rvPlacement.crossed(this,pc);
      return obs;
    } finally {
      if(current) await this.point(pc,true);
    }
  }
  async release() {
    if(this.client.closed){
      try{return await this.releaseLostTriggers()}finally{await this.client.release?.()}
    }
    try {
      if(this.target.request==="attach") {
        // Leave a running hart alone. Only release points that we installed
        // after a manual pause and undo a pause explicitly made by this session.
        for(const point of this.watches.values())await this.watch(point,false);
        for(const address of this.points) await this.point(address,false);
        if(this.pausedByUs) await this.control("resume");
      } else if(this.originalState) {
        if((await this.control("status")).state==="running") await this.control("halt");
        await this.removeFlashPoints();
        await this.releaseEbreak();
        await this.target.flashRecovery?.released();
        for(const point of this.watches.values())await this.watch(point,false);
        for(const address of this.points) await this.point(address,false);
        if(this.resetOnExit) {
          await this.control("reset",{reset_kind:"ndm",halt_on_reset:this.originalState==="halted"});
        } else if(this.originalState==="running") await this.control("resume");
        await this.waitForState(this.originalState);
      }
    } finally {
      if(this.link)await this.client.release();
      else try {
        if(this.opened) await this.client.call("session_manage",{action:"close"});
      } finally {
        this.client.close();
      }
    }
  }
}
module.exports={writeCpuRam,binary,ProbeClient,discover,firmwareInfo,segments,TargetBoard,Board,alignedRanges,flashRanges,overlay};
