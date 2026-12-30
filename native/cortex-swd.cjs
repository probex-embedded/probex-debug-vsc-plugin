// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// SWD, one selected MEM-AP per session. The worker supplied with the
// extension owns the USB connection. Opening SWD alone never observes or
// changes CPU state, reads an ELF location or programs a breakpoint.
const {text:pxText}=require("../prototype/i18n.js");
const {hex}=require("../prototype/session.js");
const dwtRecovery=require("./dwt-recovery.cjs");
const load=require("./cortex-load.cjs");
const {access}=require("./hardware-points.cjs");
const {peripheralReadIssue}=require("./memory-map.cjs");
const {ProbeClient,TargetBoard}=require("./hardware.cjs");
const {SwdLink}=require("./swd-link.cjs");

// Same AP type mapping as probex_cortex::ApViewControl::from_idr. This is
// a debugger transaction setting. No target security settings are written.
function viewMask(idr){
  if((idr>>>13&15)!==8)throw pxText.error("所选 AP 不是内存访问端口");
  const type=idr&15;
  const bit=[1,5,8].includes(type)?30:[4,6,7].includes(type)?29:undefined;
  if(bit==null)throw pxText.error("无法选择该 MEM-AP 的访问视图");
  return 1<<bit;
}
function apView(idr,csw,domain){
  const mask=viewMask(idr);
  return (domain==="non-secure"?csw|mask:csw&~mask)>>>0;
}
const {fpNames}=require("./cpu-registers.js").forMachine(40);
const coreNames=[...Array.from({length:13},(_,i)=>"r"+i),"sp","lr","pc","xpsr","msp","psp","special"];
// DCRSR selector 0x14 packs four logical registers into a single word.
const packed={primask:[0,1],basepri:[8,255],faultmask:[16,1],control:[24,255]};
const uint=value=>Number.isInteger(value) && value>=0 && value<=0xffffffff;
function registersFrom(values,isa){
  const out={};
  for(const key of coreNames){
    const v=Number(values[key]);
    if(values[key]==null || !uint(v))throw pxText.error("读取寄存器失败 {0}",key);
    if(key!=="special")out[key]=v;
    else {
      for(const [field,[shift,mask]] of Object.entries(packed)){
        if((field==="basepri" || field==="faultmask") && ["Armv6-M","Armv8-M Baseline"].includes(isa))continue;
        out[field]=v>>>shift&mask;
      }
    }
  }
  return out;
}
class CortexBoard extends TargetBoard {
  constructor(target,client,shared){
    const download=target.request==="launch"?load.prepareDownload(target):undefined;
    const stage=download?.flash.length?load.staging():undefined;
    try {
      const link=shared??new SwdLink(client??new ProbeClient(stage?.file??target.elfPath,undefined,download?.flash,target.request==="attach",undefined,"",[target.plan.dfp,...(target.secondaryCores??[]).map(p=>p.pack)],target.elfPath));
      super(target,link.port(target));
      this.link=link;
    }catch(e){stage?.dispose();throw e}
    this.download=download;
    this.stage=stage;
    this.connection=target.connection;
    this.owned=new Map();
    // A managed PC may move between FPB and Flash on any resume. Only
    // the runtime owns its token, displacement and journal.
    this.autoPoints=new Set();
    this.ap=target.connection.ap;
    if(target.fpbState)this.fpbKey="fpb."+JSON.stringify([
      target.probe.address,target.board,target.coreId,this.ap,target.connection.apv2?.base]);
    if(this.fpbKey)this.controlKey="control."+this.fpbKey.slice(4);
    if(this.fpbKey)this.dwtKey="dwt."+this.fpbKey.slice(4);
    Object.assign(this.protocol,{memoryPath:"MEM-AP",sampleCommand:"0x0F",ap:this.ap});
  }
  async open(){
    const {target:t,ap}=this;
    if(!["arm_swd","arm_jtag"].includes(this.connection.mode) || !uint(ap) || ap>255 || ap!==t.plan.ap)
      throw pxText.error("目标核与 SWD 访问端口不一致");
    const session=await this.client.open();
    this.opened=true;
    const s=session.opened;
    this.protocol.dpidr=t.dpidr=session.dpidr??session.idcode;
    this.protocol.clockMHz=s.clock_hz/1e6;
    if(this.connection.apv2 && (t.request==="launch" || this.connection.transport==="swd"))await this.routedCapabilities();
    if(t.request==="attach")return;
    if(!this.download)throw pxText.error("目标核不支持该启动方式");
    return load.transfer(this);
  }
  // ADIv6 uses the full MEM-AP address. Mirror ProbeX batch_apv2_select
  // and drain each posted AP access through RDBUFF in the same batch.
  async routedDap(ops){
    const {base}=this.connection.apv2;
    const transfer=(reg_offset,value,ap_not_dp=false)=>({
      op:value==null?"read":"write",reg_offset,value,ap_not_dp,ap:this.ap
    });
    const batch=async ops=>{
      const {items}=await this.client.call("register_batch",{mode:"arm_dap",dap_access:"raw",execution:"firmware_required",ops});
      if(items?.length!==ops.length || items.some((x,i)=>x.status!=="ok" || (x.ack!==1 && !(this.connection.mode==="arm_jtag" && x.ack===0)) ||
         x.offset!==ops[i].reg_offset || x.ap!==ops[i].ap_not_dp || x.read!==(ops[i].op==="read") ||
         x.read && !uint(x.value)))throw pxText.error("MEM-AP 请求未完整返回");
      return items;
    };
    if(!this.apAddressBits){
      const [,id]=await batch([transfer(8,1),transfer(0),transfer(8,0)]);
      const bits=id.value&127;
      if(![12,20,32,40,48,52].includes(bits) || !Number.isSafeInteger(base) ||
         base<0 || base%4096 || base>=2**bits)throw pxText.error("目标核与 SWD 访问端口不一致");
      this.apAddressBits=bits;
    }
    const requests=[],results=[];
    if(this.apAddressBits>32)requests.push(transfer(8,5),transfer(4,Math.floor(base/2**32)));
    for(const [offset,value] of ops){
      const address=base+0xd00+offset;
      requests.push(transfer(8,(address&~15)>>>0),transfer(address&12,value,true),transfer(12));
      results.push(requests.length-1);
    }
    requests.push(transfer(8,0));
    const items=await batch(requests);
    return results.map(i=>items[i].value);
  }
  async dap(ops){
    if(this.connection.apv2)return this.routedDap(ops);
    const r=await this.client.call("register_batch",{mode:"arm_dap",dap_access:"completed",
      ops:ops.map(([reg_offset,value])=>({op:value==null?"read":"write",ap:this.ap,ap_not_dp:true,reg_offset,value}))});
    if(r.items?.length!==ops.length || r.items.some((x,i)=>x.status!=="ok" || (x.ack!==1 && x.ack!==0) ||
      x.ap_index!==this.ap || x.offset!==ops[i][0] || x.read!==(ops[i][1]==null) || x.read && !uint(x.value)))
      throw pxText.error("MEM-AP 请求未完整返回");
    return r.items.map(x=>x.value);
  }
  // Performed on first user operation only. TrustZone-disabled Armv8-M
  // profiles can power up with the non-secure transfer view selected.
  async selectView(){
    const {plan}=this.target;
    if(!plan.isa?.startsWith("Armv8"))return;
    // Loading symbols does not select a bus view. Only a programming
    // operation needs to follow the destination loader's ownership.
    const programming=this.target.request==="launch";
    const owners=new Set(programming ? plan.flashBanks?.filter(b=>plan.ranges.some(
      r=>r.type==="flash" && r.start>=b.start && r.end<=b.end)).map(b=>b.ownership) : []);
    const owner=owners.size===1?[...owners][0]:undefined;
    const known=["disabled","secure","non-secure"].includes(owner);
    let domain=plan.debugDomain??(this.connection.trustZone===false?"disabled":
      known?owner:this.connection.apv2?.secure?"secure":undefined);
    const dynamic=domain==null && (plan.isa.includes("Mainline") || this.connection.trustZone===true);
    if(!dynamic && !["disabled","secure","non-secure"].includes(domain))return;
    const [idr,csw]=await this.dap([[0xfc],[0]]);
    // Same ownership as probex_cortex::debug_view::SavedView. Do not
    // overwrite unrelated CSW bits that can change during the session.
    const mask=viewMask(idr)|0x37;
    this.savedView??={ap:this.ap,mask,csw};
    if(dynamic){
      // An unspecified loader domain is not a security policy. Resolve the executing
      // domain on this AP only, as in Insight's trustZoneSnapshot and
      // probex_cortex::debug_view. Never infer it from a sibling's loader.
      const [pfr1]=await this.exact([0xe000ed44]);
      this.pfr1=pfr1;
      if(![1,3].includes((pfr1>>>4)&15))return;
      const [auth,dscsr]=await this.exact([0xe000efb8,0xe000ee08]);
      const secure=!!(dscsr&0x10000);
      if(((auth>>>(secure?4:0))&3)!==3)return;
      domain=secure?"secure":"non-secure";
    }
    const view=apView(idr,csw,domain);
    this.protocol.apView=domain;
    if(view===csw)return;
    const [,actual]=await this.dap([[0,view],[0]]);
    if((actual^view)&mask)throw pxText.error("MEM-AP 未切换到所选视图");
  }
  async restoreView(){
    const saved=this.savedView;
    if(!saved)return;
    this.savedView=undefined;
    if(this.ap!==saved.ap)throw pxText.error("目标核与 SWD 访问端口不一致");
    const [current]=await this.dap([[0]]);
    const desired=((current&~saved.mask)|(saved.csw&saved.mask))>>>0;
    if(current===desired)return;
    const [,actual]=await this.dap([[0,desired],[0]]);
    if((actual^desired)&saved.mask)throw pxText.error("未能恢复 MEM-AP 访问视图");
  }
  async completeAttach(){
    if(this.prepared)return;
    await this.selectView();
    this.prepared=true;
  }
  // A peer started by this launch is already running. Arm debug without
  // C_HALT and keep the original enable state for release().
  async joinLaunch(){
    await this.completeAttach();
    const status=await this.control("status");
    if(status.state==="running" && !this.originalDebug){
      const dhcsr=0xe000edf0;
      this.originalDebug=!!(await this.cpuWord(dhcsr)&1);
      if(!this.originalDebug){
        await this.writeWord(dhcsr,0xa05f0001);
        this.controlled=true;
      }
    }
  }
  async faultStack(domain,process){
    const [auth]=await this.exact([0xe000efb8]);
    const secure=domain==="secure";
    if(((auth>>>(secure?4:0))&3)!==3)return;
    const key=(process?"psp":"msp")+(secure?"_s":"_ns");
    const regs=await this.coreBatch([{op:"read",name:key}]);
    return regs[key];
  }
  async stackBytes(domain,address,length){
    if(!domain || domain===this.protocol.apView)return this.cpuBytes(address,length);
    const [idr,csw]=await this.dap([[0xfc],[0]]);
    const next=apView(idr,csw,domain);
    if(next===csw)return this.cpuBytes(address,length);
    const mask=viewMask(idr);
    try{
      const [,actual]=await this.dap([[0,next],[0]]);
      if((actual^next)&mask)throw pxText.error("MEM-AP 未切换到所选视图");
      return await this.cpuBytes(address,length);
    }finally{
      const [,actual]=await this.dap([[0,csw],[0]]);
      if((actual^csw)&mask)throw pxText.error("未能恢复 MEM-AP 访问视图");
    }
  }
  async coreBatch(ops){
    const r=await this.client.call("register_batch",{mode:"arm_core",ap:this.ap,ops});
    if(r.cleanup_status || r.items?.length!==ops.length || r.items.some((item,i)=>
      item.status!=="ok" || item.name!==ops[i].name || item.write!==(ops[i].op==="write") || !uint(item.value)))
      throw pxText.error("Cortex-M 寄存器操作未完成");
    return Object.fromEntries(r.items.map(r=>[r.name,r.value]));
  }
  async writeRegister(name,value){
    if(Object.hasOwn(packed,name)){
      const [shift,mask]=packed[name];
      if(value>mask)throw pxText.error("数值或数据长度无效");
      const {special}=await this.coreBatch([{op:"read",name:"special"}]);
      value=((special&~(mask<<shift))|(value<<shift))>>>0;
      name="special";
    }else if(!coreNames.includes(name) && !(this.hasFpu && fpNames.includes(name)))throw pxText.error("该位置不支持写入");
    this.stopRegisters=undefined;
    await this.coreBatch([{op:"write",name,value}]);
    this.registersChanged=true;
    if(name==="pc"){
      this.pendingHit=undefined;
      this.lastObservation=undefined;
    }
  }
  async registers(names){
    if(this.stopRegisters && (!names || names.every(k=>k in this.stopRegisters))){
      return names?Object.fromEntries(names.map(k=>[k,this.stopRegisters[k]])):{...this.stopRegisters};
    }
    const keys=names?.every(k=>coreNames.includes(k))?names:coreNames;
    const values=await this.coreBatch(keys.map(name=>({op:"read",name})));
    this.protocol.registerReads++;
    if(keys!==coreNames)return values;
    this.stopRegisters=registersFrom(values,this.target.plan.isa);
    return {...this.stopRegisters};
  }
  // Enrich published stops only. Internal stepping and passive attach never
  // request the extended register banks. Capabilities belong to this AP.
  async capture(observation,values){
    // A DCRSR write invalidates the probe's stop ID, even for an unchanged PC.
    if(this.registersChanged){
      observation=(await this.control("status")).observation;
      if(observation.state!=="halted")throw Error(this.target.access+pxText(" 未暂停"));
      this.registersChanged=false;
      values=undefined;
    }
    const scene=await super.capture(observation,values);
    const {isa}=this.target.plan;
    if(isa?.startsWith("Armv8") && this.connection.trustZone!==false && this.protocol.apView!=="disabled"){
      try{
        this.pfr1??=(await this.exact([0xe000ed44]))[0];
        if([1,3].includes(this.pfr1>>>4&15)){
          const [dauthstatus,dscsr]=await this.exact([0xe000efb8,0xe000ee08]);
          Object.assign(scene.registers,{dauthstatus,dscsr});
          for(const [suffix,shift] of [["ns",0],["s",4]]){
            if((dauthstatus>>>shift&3)!==3)continue;
            const baseline=isa.includes("Baseline");
            const names=["msp","psp","special"];
            if(!baseline || suffix==="s")names.push("msplim","psplim");
            const bank=await this.coreBatch(names.map(k=>({op:"read",name:k+"_"+suffix})));
            const special=bank["special_"+suffix];
            delete bank["special_"+suffix];
            for(const [k,[offset,mask]] of Object.entries(packed)){
              if(baseline && (k==="basepri" || k==="faultmask"))continue;
              bank[k+"_"+suffix]=special>>>offset&mask;
            }
            Object.assign(scene.registers,bank);
          }
        }
      }catch(error){this.protocol.securityRegisterError=error.message}
    }
    if((isa==="Armv7E-M" || isa?.includes("Mainline")) && this.connection.fpu!==false){
      try{
        this.mvfr0??=(await this.exact([0xe000ef40]))[0];
        if((this.mvfr0>>>4&15)===2){
          const fp=await this.coreBatch(fpNames.map(name=>({op:"read",name})));
          this.hasFpu=true;
          Object.assign(scene.registers,fp);
        }
      }catch(error){this.protocol.floatRegisterError=error.message}
    }
    return scene;
  }
  async routedCapabilities(){
    if(!this.nativeCaps){
      const {result}=await this.client.call("core_control",{action:"native_caps"});
      this.nativeCaps=result;
      this.target.apv2MinTick=result.apv2_min_tick_us;
      this.target.apv2Paced=result.apv2_paced===true;
      this.target.apv2PacedRtt=result.apv2_paced_rtt===true;
      this.target.apv2FrameService=result.apv2_frame_service===true;
      this.protocol.maxWaitMs=result.max_wait_ms;
      this.onNativeCapabilities?.(result);
    }
    return this.nativeCaps;
  }
  async routedControl(action,options){
    const apv2_base=this.connection.apv2.base;
    const name=({wait_stop:"wait",stop_snapshot:"status"})[action]??action;
    const wait=name==="wait";
    const {max_wait_ms:limit}=await this.routedCapabilities();
    const end=wait?performance.now()+(options.timeout_ms??limit):0;
    if(wait && !(limit>0))throw pxText.error("Cortex-M 调试请求未完成 · {0} · {1}",action,"native_caps");
    const count=name==="step"?options.steps??1:1;
    let expected=options.if_stop_id;
    let stepped=0;
    let result;
    for(let i=0;i<count;i++){
      do{
        const args={action:"apv2_"+name,apv2_base};
        if(expected!=null && (name==="step" || name==="resume"))args.if_stop_id=expected;
        if(wait){
          args.timeout_ms=Math.max(1,Math.min(Math.ceil(end-performance.now()),limit,255));
          args.after_stop_id=options.after_stop_id??0;
        }
        ({result}=await this.client.call("core_control",args));
      }while(wait && result.receipt.status==="Timeout" && performance.now()<end);
      expected=result.receipt.stop_id;
      if(name==="step" && result.core.halted)stepped++;
      if(result.core.reset_sticky || result.core.lockup || result.receipt.status!=="Ok" || result.receipt.cleanup!=="Ok" || (result.core.dfsr&30))break;
    }
    const {core,receipt}=result;
    const state=core.reset_sticky || core.lockup?"uncertain":core.halted?"halted":"running";
    const snapshot={...receipt,...core,ap:this.ap,status:receipt.status.toUpperCase(),cleanup:receipt.cleanup.toUpperCase()};
    const observation={state,pc:receipt.pc,stop_id:receipt.stop_id};
    return {...snapshot,...(name==="step" && {stepped}),state,observation,stop_snapshot:snapshot,stopped:result.stopped??core.halted};
  }
  async requestControl(action,options={}){
    const r=this.connection.apv2?await this.routedControl(action,options):
      (await this.client.call("core_control",{action,ap:this.ap,...options})).result;
    const receipt=r?.stop_snapshot??r;
    const obs=r?.observation;
    if(action==="status" && this.target.request==="launch" && !this.originalState){
      const initial={ap:this.ap,base:this.connection.apv2?.base,state:obs?.state,
        dhcsr:receipt?.dhcsr,dfsr:receipt?.dfsr,reset_sticky:receipt?.reset_sticky,
        lockup:receipt?.lockup,status:receipt?.status};
      (this.protocol.initialStatus??=[]).push(initial);
      console.debug("ProbeX Cortex-M launch",JSON.stringify(initial));
    }
    const timedOut=action==="wait_stop" && r?.stopped===false && receipt?.status==="TIMEOUT";
    if(action==="status" && receipt?.status==="IO_FAULT" && this.target.request==="launch" &&
       !this.originalState && !this.target.connectUnderReset)
      throw pxText.error("无法读取处理器状态（IO_FAULT）。请检查 SWD 接线。如果程序启动后立即休眠，请连接 nRESET 并选择复位下连接。");
    if(!obs || (receipt.ap!=null && receipt.ap!==this.ap) ||
       receipt.status && receipt.status!=="OK" && !timedOut || receipt.cleanup && receipt.cleanup!=="OK" ||
       r.guard_accepted===false || r.resumed===false || r.command_attempted && !r.command_accepted ||
       (action==="halt" || action==="step") && obs.state!=="halted")
      throw pxText.error("Cortex-M 调试请求未完成 · {0} · {1}",action,receipt?.status??obs?.state??"—");
    this.stopRegisters=undefined;
    if(obs.state==="halted"){
      // A halt receipt can omit PC. Read the stopped core without
      // issuing the step, resume or reset a second time.
      if(obs.pc==null)obs.pc=(await this.registers(["pc"])).pc;
      else if(typeof obs.pc==="string" && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(obs.pc))obs.pc=Number(obs.pc);
      if(!uint(obs.pc))throw pxText.error("无法读取停机地址");
      const flags=Number(receipt.dfsr);
      if(flags&8)obs.vectorCatch=true;
      // DFSR.BKPT also covers an application's own BKPT. Only attribute
      // a fetch to an installed comparator at this exact instruction.
      if((flags&2 && this.points.has(obs.pc)) || (flags&4 && this.watches.size))obs.reason="trigger_hit";
      else if(action==="step" && !(flags&30))obs.reason="single_step";
      if(r.context?.registers && r.context.ap===this.ap && r.context.stop_id===obs.stop_id){
        this.stopRegisters=registersFrom(r.context.registers,this.target.plan.isa);
        this.protocol.registerReads++;
        this.protocol.fusedStops=(this.protocol.fusedStops??0)+1;
      }
    }
    this.lastObservation=obs;
    if(action==="status" && !this.originalState){
      // A stale reset indication is not an execution state. A locked CPU
      // wasn't stopped by the user and needs to run after the launch reset.
      if(!receipt.reset_sticky)this.originalState=receipt.lockup?"running":obs.state;
      this.originalDebug=receipt.debug_enabled;
    }
    return r;
  }
  async control(action,options={}){
    if(action==="resume" && this.points.has(this.lastObservation?.pc)){
      const next=await this.step(this.lastObservation.pc,options);
      if(next.reason==="trigger_hit" || this.points.has(next.pc)){
        this.pendingHit={...next,reason:"trigger_hit"};
        return {resumed:true};
      }
      options=next.stop_id==null?{}:{if_stop_id:next.stop_id};
    }
    if(action==="wait_stop" && this.pendingHit){
      const observation=this.pendingHit;
      this.pendingHit=undefined;
      return {stopped:true,observation};
    }
    // The runtime splits the requested interval into firmware-sized waits.
    // ProbeX accepts a fused register context only for a single Arm step.
    const context=["halt","step","wait_stop"].includes(action) && !(options.steps>1)?{context:"core"}:{};
    const r=await this.requestControl(action,{...context,...options});
    if(action==="halt" || action==="step" || action==="resume")this.controlled=true;
    if(action==="resume")this.pausedByUs=r.observation.state==="halted";
    else if(action==="halt" || action==="step")this.pausedByUs=true;
    return r;
  }
  async step(pc,guard={},count=1){
    const managed=this.autoPoints.has(pc);
    const current=this.points.has(pc) && !managed;
    if(current)await this.point(pc,false);
    try{
      const result=await this.control("step",{...guard,steps:count});
      if(result.stepped!=null && result.stepped!==count)throw pxText.error("停机位置已改变，单步已中止");
      return result.observation;
    }finally{
      if(current)await this.point(pc,true);
      // Runtime rearm can move a comparator even below FPB capacity.
      // Commit before F5 continues, including steps with no published stop.
      else if(managed)await this.commitFpb();
    }
  }
  async comparator(watch,address,enable,options={}){
    const key=(watch?"wp":"bp")+":"+address;
    const id=this.owned.get(key)?.id;
    const action=(enable?"set_":"clear_")+(watch?"wp":"bp");
    let r;
    if(this.connection.apv2){
      const {result}=await this.client.call("core_control",{apv2_base:this.connection.apv2.base,
        ...(enable?{action:"apv2_install",address,span:options.wp_length??2,
          point_kind:watch?(options.wp_mode==="read_write"?"access":options.wp_mode):"execute"}:
          {action:"apv2_remove",token:id})});
      const {receipt,slot,observed_dwt_matches}=result;
      r={...receipt.core,dwt_receipt:receipt.dwt_receipt,pc:receipt.pc,status:receipt.status.toUpperCase(),cleanup:receipt.cleanup.toUpperCase(),
        address,slot,observed_dwt_matches,set:enable && !!receipt.token,cleared:!enable,point_id:enable?receipt.token:id};
    }else r=await this.client.call("breakpoints",{action,address:hex(address),ap:this.ap,point_id:id,...options});
    if(r.ap!=null && r.ap!==this.ap || r.cleanup && r.cleanup!=="OK" || r.status && r.status!=="OK" ||
       (enable?!r.set || Number(r.address)!==address || !uint(r.point_id):!r.cleared || r.point_id!==id))
      throw pxText.error("硬件断点操作未完成 · {0}",hex(address));
    if(enable)this.owned.set(key,{id:r.point_id,slot:r.slot});
    else {
      // A point can fire in the gap between Continue and the next wait.
      // The clear receipt already carries the halt cause, PC and DWT mask.
      const slot=this.owned.get(key).slot;
      if(this.releasing && r.halted && this.lastObservation?.state==="running" &&
        (watch?((Number(r.dfsr)&4) && uint(slot) && slot<16 && (r.observed_dwt_matches&(1<<slot))):
          ((Number(r.dfsr)&2) && Number(r.pc)===address)))this.pausedByUs=true;
      this.owned.delete(key);
    }
    return r;
  }
  async saveControl(){
    if(!this.controlKey)return;
    const loan={dpidr:this.target.dpidr,faultBits:this.faultBits??0,
      debug:this.originalDebug===false && this.originalState==="running"};
    this.controlLoan=loan.debug || !!loan.faultBits;
    await this.target.fpbState.update(this.controlKey,loan.debug || loan.faultBits?loan:undefined);
  }
  async recoverControl(relaunch){
    const state=this.target.fpbState,loan=state?.get(this.controlKey);
    if(!loan || loan.dpidr!==this.target.dpidr)return;
    if(loan.faultBits){
      this.faultBits=loan.faultBits&0x7f0;
      await this.catchFaults(false);
    }
    // Transfer a borrowed debug enable to a new launch. Never resume a stopped
    // CPU to release C_DEBUGEN. Leave that decision to the session owner.
    if(loan.debug){
      if(relaunch)this.originalDebug=false;
      else{
        const dhcsr=await this.cpuWord(0xe000edf0);
        if(dhcsr&0x20000)return;
        if(dhcsr&1)await this.writeWord(0xe000edf0,0xa05f0000);
      }
    }
    await state.update(this.controlKey,undefined);
  }
  async recoverPoints(){
    await dwtRecovery.recover(this);
    await this.recoverFpb();
  }
  async recoverFpb(){
    const saved=this.target.fpbState?.get(this.fpbKey);
    if(!saved || saved.dpidr!==this.target.dpidr)return;
    await this.restoreFpb(saved,saved.sites);
    await this.target.fpbState.update(this.fpbKey,undefined);
  }
  async beginFpb(add){
    if(!this.link.client.child)return;
    if(!this.fpb){
      // Passive attach only takes ownership on an explicit breakpoint edit.
      if(this.target.request==="attach")await this.recoverFpb();
      const [ctrl]=await this.exact([0xe0002000]);
      const count=((ctrl>>>8)&0x70)|((ctrl>>>4)&15);
      const slots=Array.from({length:count},(_,i)=>0xe0002008+4*i);
      const original=slots.length?await this.exact(slots):[];
      this.fpb={ctrl,original,dpidr:this.target.dpidr};
    }
    // Hardware/Flash placement can change on resume. Persist intent before
    // a batch mutates the target, including partially installed batches.
    if(this.target.fpbState && this.fpb.original.length){
      const sites=[...new Set([...this.points,...add])];
      if(sites.length===this.fpb.sites?.length && sites.every(pc=>this.fpb.sites.includes(pc)))return;
      await this.target.fpbState.update(this.fpbKey,{...this.fpb,sites});
      this.fpb.sites=sites;
    }
  }
  async commitFpb(){
    if(!this.fpb?.sites || this.releasing)return;
    const {ctrl,original}=this.fpb;
    const sites=[...this.points];
    const values=this.fpbValues(ctrl,sites);
    const current=values.size?await this.exact(original.map((_,i)=>0xe0002008+4*i)):[];
    const installed=current.map((v,i)=>!(original[i]&1) && values.has(v)?v:null);
    if(JSON.stringify(this.fpb.installed)===JSON.stringify(installed) &&
       this.fpb.sites.length===sites.length && sites.every(pc=>this.fpb.sites.includes(pc)))return;
    const next={...this.fpb,installed,sites};
    await this.target.fpbState.update(this.fpbKey,sites.length?next:undefined);
    this.fpb=next;
  }
  // Match probex_cortex::programmer::fpb_encoding.
  fpbValues(ctrl,sites){
    const values=new Set();
    for(const pc of sites){
      if(ctrl>>>28===1)values.add((pc|1)>>>0);
      if(ctrl>>>28===0 && pc<0x20000000)
        values.add(((pc&0x1ffffffc)|(pc&2?0x80000000:0x40000000)|1)>>>0);
    }
    return values;
  }
  async restoreFpb({ctrl,original,installed},sites){
    const slots=original.map((_,i)=>0xe0002008+4*i);
    const values=this.fpbValues(ctrl,sites);
    if(!slots.length || !values.size)return;
    const [now,...current]=await this.exact([0xe0002000,...slots]);
    if((now>>>1)!==(ctrl>>>1))return;
    const removed=[];
    for(const [i,value] of current.entries()){
      if(original[i]&1 || !values.has(value) || (installed && installed[i]!==value))continue;
      await this.writeWord(slots[i],original[i]);
      current[i]=original[i];
      removed.push(i);
    }
    if(removed.length){
      const check=await this.exact(removed.map(i=>slots[i]));
      if(check.some((v,j)=>v!==original[removed[j]]))
        throw Error("FPB restore failed");
    }
    if(removed.length && !(ctrl&1) && !current.some(v=>v&1))
      await this.writeWord(0xe0002000,ctrl|2);
  }
  async releaseLostPoints(){
    if(!this.fpb && !this.dwtTouched && !this.controlLoan)return;
    // Wait for USB ownership to be released. Serialize sibling APs and
    // open only a memory port, never launch, reset, halt or download.
    const {child}=this.link.client;
    if(child.exitCode==null && child.signalCode==null)
      await new Promise(resolve=>child.once("close",resolve));
    await this.link.serialize(async()=>{
      const t=this.target;
      const port=new CortexBoard({...t,request:"attach",fpbState:t.fpbState},new ProbeClient(
        undefined,undefined,[],false,undefined,"",t.plan.dfp));
      try{
        await port.open();
        if(port.target.dpidr!==t.dpidr)return;
        await port.selectView();
        if(this.controlLoan)await port.recoverControl(false);
        if(this.dwtTouched)await dwtRecovery.recover(port);
        if(this.fpb)await port.restoreFpb(this.fpb,this.fpb.sites??this.points);
        if(this.fpb?.sites)await t.fpbState.update(this.fpbKey,undefined);
      }finally{
        try{await port.restoreView()}finally{await port.client.release()}
      }
    });
  }
  async installPoints(rounds){
    const errors=new Map(),t=this.target;
    // The runtime's grouped install requires an APv2 route, even on probes
    // advertising group support for other targets.
    const limit=this.connection.apv2 && (this.nativeCaps?.actions & (1<<16))?this.nativeCaps.max_points:0;
    const fresh=[...new Set(rounds.flat())].filter(pc=>!this.points.has(pc));
    if(fresh.length)await this.beginFpb(fresh);
    // Keep source priority order and split only at loader or capability boundaries.
    const bank=pc=>limit>1 && t.byAddress.has(pc) && this.canFlashPoint(pc,true)
      ?t.plan.flashBanks.find(b=>b.loader && pc>=b.start && pc<b.end):undefined;
    for(let i=0;i<fresh.length;){
      const region=bank(fresh[i]),group=[fresh[i++]];
      while(region && i<fresh.length && group.length<limit && bank(fresh[i])===region)
        group.push(fresh[i++]);
      if(group.length>1){
        try{
          this.runtimePoints=true;
          const {installed}=await this.installAuto(group[0],{device:t.plan.chip,ap:this.ap,group});
          if(!group.every(pc=>installed?.includes(pc)))throw Error(pxText("Flash 断点操作未完成"));
          for(const pc of group){this.autoPoints.add(pc);this.points.add(pc)}
          continue;
        }catch(e){
          // A missing catalog binding is reported before the first mutation.
          if(e.code!=="flash_binding"){
            for(const pc of group)errors.set(pc,e.message);
            break;
          }
        }
      }
      for(const pc of group){
        try{await this.point(pc,true,true)}catch(e){errors.set(pc,e.message)}
      }
    }
    if(fresh.length)await this.commitFpb();
    return errors;
  }
  async point(address,enable,persistent=false){
    if(this.points.has(address)===enable)return;
    if(!this.target.byAddress.has(address))throw pxText.error("无效断点地址");
    if(enable)await this.beginFpb([address]);
    if(enable?this.canFlashPoint(address,persistent):this.autoPoints.has(address)){
      try{
        if(enable)this.runtimePoints=true;
        await this.flashPoint(address,enable,persistent);
        await this.commitFpb();
        return;
      }catch(error){
        // A device without a patch algorithm still has ordinary FPB.
        if(!enable || error.code!=="flash_binding")throw error;
      }
    }
    await this.comparator(false,address,enable,{kind:"hardware"});
    if(enable)this.points.add(address);
    else this.points.delete(address);
    await this.commitFpb();
  }
  async watch(point,enable){
    const {address,size,accessType}=point;
    if(this.watches.has(address)===enable)return;
    if(enable && this.dwtKey && !this.dwt && this.target.request==="attach")
      await dwtRecovery.recover(this);
    const receipt=enable && this.dwtKey && ((await this.routedCapabilities()).actions & (1<<17));
    const snapshot=enable && this.dwtKey && !receipt?await dwtRecovery.prepare(this,point):undefined;
    if(receipt || snapshot)this.dwtTouched=true;
    if(snapshot){
      await dwtRecovery.arm(this,point,snapshot);
    }
    const result=await this.comparator(true,address,enable,enable?{wp_mode:access[accessType],wp_length:size}:{});
    if(enable){
      this.watches.set(address,{point,slot:result.slot,address});
      if(receipt)await dwtRecovery.recordNative(this,point,result.slot,result.dwt_receipt);
      else if(snapshot)await dwtRecovery.record(this,point,result.slot,snapshot);
    }else{
      this.watches.delete(address);
      await dwtRecovery.forget(this,address);
    }
  }
  async matchPoint(obs,snapshot){
    const state=snapshot??(await this.control("stop_snapshot")).stop_snapshot;
    if(!state || state.ap!==this.ap || state.stop_id!==obs.stop_id || Number(state.pc)!==obs.pc)return;
    const reason=Number(state.dfsr)&6;
    if(reason===2 && this.points.has(obs.pc))return {execution:true};
    if(reason!==4)return;
    // DWT FUNCTIONn.MATCHED clears on read. Read only comparators owned
    // by this session and attribute a stop only on a unique hardware hit.
    const watches=[...this.watches.values()];
    if(!watches.every(w=>uint(w.slot) && w.slot<16))return;
    const flags=await this.exact(watches.map(w=>0xe0001028+16*w.slot));
    const hits=watches.filter((_,i)=>flags[i]&0x01000000);
    if(hits.length!==1)return;
    const {point,slot}=hits[0];
    return {point,evidence:{type:"attributed",point:point.address,slot,ap:this.ap}};
  }
  async writeBytes(address,data){
    const r=await this.client.call("memory_write",{ap:this.ap,address:hex(address),data_base64:data.toString("base64")});
    if(r.written_bytes!==data.length || Number(r.address)!==address)
      throw pxText.error("目标内存写入不完整 {0}",hex(address));
  }
  writeWord(address,value){
    const bytes=Buffer.alloc(4);
    bytes.writeUInt32LE(value>>>0);
    return this.writeBytes(address,bytes);
  }
  async resetPin(reset_kind){
    return (await this.client.call("core_control",{ap:this.ap,action:"reset",reset_kind})).result;
  }
  async connectUnderReset(){
    // Explicit launch option, following Insight's connectUnderReset. SWD
    // transport is already open. First MEM-AP access is made under nRESET.
    if(this.target.request!=="launch" || !this.target.connectUnderReset || this.link.ports.size!==1)
      throw pxText.error("复位下连接仅适用于独占探针的下载调试");
    if((await this.resetPin("nreset_query"))?.nreset_asserted!==false)
      throw pxText.error("处理器仍处于复位状态");
    const DEMCR=0xe000edfc,DHCSR=0xe000edf0;
    let before;
    try{
      try{
        if((await this.resetPin("nreset_assert"))?.nreset_asserted!==true)
          throw pxText.error("探针未能拉低复位引脚");
        await this.completeAttach();
        before=await this.cpuWord(DEMCR);
        this.originalDebug=!!(await this.cpuWord(DHCSR)&1);
        this.originalState="running";
        this.controlled=true;
        if(!this.originalDebug)await this.writeWord(DHCSR,0xa05f0001);
        await this.writeWord(DEMCR,before|1);
      }finally{
        if((await this.resetPin("nreset_release"))?.nreset_asserted!==false)
          throw pxText.error("探针未能释放复位引脚");
      }
      // The sticky reset flag can already have been consumed by an
      // under-reset read. Do not require a second software reset here.
      await new Promise(resolve=>setTimeout(resolve,20));
      await this.selectView();
      const status=await this.control("status");
      if(status.state!=="halted")throw pxText.error("未在复位后捕获处理器");
      this.pausedByUs=true;
      this.protocol.connectUnderReset=true;
      return status;
    }finally{
      if(before!=null && !this.client.closed)await this.writeWord(DEMCR,before);
    }
  }
  // Only own vector-catch bits enabled by this Launch. Preserve trace,
  // reset catch and the user's pre-existing debugger settings.
  async catchFaults(enable){
    const demcr=0xe000edfc;
    if(!enable && !this.faultBits)return;
    const value=await this.cpuWord(demcr);
    if(enable){
      const mask=/^Armv(6|8-M Baseline)/.test(this.target.plan.isa)?0x400:0x7f0;
      this.faultBits=mask&~value;
      if(this.faultBits){
        await this.saveControl();
        await this.writeWord(demcr,(value|mask)>>>0);
      }
    }else{
      await this.writeWord(demcr,(value&~this.faultBits)>>>0);
      this.faultBits=0;
    }
  }
  async resetAndHalt(){
    if(this.connection.dfpLaunch && this.target.request==="launch"){
      const reset=await this.client.call("session_manage",{action:"dfp_reset"});
      if(reset.executed){
        this.stopRegisters=this.lastObservation=this.pendingHit=undefined;
        this.protocol.resetMethod="ResetTarget";
        await this.selectView();
        const status=await this.control("status");
        if(status.state==="running")await this.control("halt");
        else if(status.state!=="halted")throw pxText.error("未在复位后捕获处理器");
        return;
      }
    }
    // Mirror probex_cortex::programmer::reset_with_catch. A reset can
    // interrupt SWD's posted ACK. Issue SYSRESETREQ exactly once and use
    // the sticky reset indication, release and halt as the evidence.
    const DEMCR=0xe000edfc,DHCSR=0xe000edf0,DFSR=0xe000ed30,AIRCR=0xe000ed0c;
    const catchBefore=await this.cpuWord(DEMCR);
    this.stopRegisters=this.lastObservation=this.pendingHit=undefined;
    try{
      await this.writeWord(DEMCR,catchBefore|1);
      if(!(await this.cpuWord(DEMCR)&1))throw pxText.error("复位向量捕获不可用");
      await this.writeWord(DFSR,0x1f);
      const reset=1<<25;
      let before=await this.cpuWord(DHCSR);
      if(before&reset)before=await this.cpuWord(DHCSR);
      if(before&reset)throw pxText.error("处理器仍处于复位状态");
      if(!(before&1))await this.writeWord(DHCSR,0xa05f0001);
      let fault;
      try{await this.writeWord(AIRCR,0x05fa0004)}catch(e){fault=e}
      this.protocol.resetMethod="SYSRESETREQ";
      const stopped=await this.waitForReset(fault);
      if(stopped)return;
      // A healthy link with no reset indication can use the physical reset
      // line, just like the ProbeX Flash tool. Never pulse a shared target,
      // replay a write with a lost ACK, or interrupt a reset already seen.
      if(this.target.request==="launch" && this.link.ports.size===1){
        const pin=await this.resetPin("nreset_query");
        if(pin?.nreset_asserted!==false)throw pxText.error("处理器仍处于复位状态");
        const pulse=await this.resetPin("nreset_pulse");
        if(!pulse?.nreset_pulsed || pulse.nreset_asserted!==false)
          throw pxText.error("探针未能释放复位引脚");
        this.protocol.resetMethod="nRESET";
        if(await this.waitForReset())return;
      }
      throw pxText.error("未检测到系统复位，请检查复位引脚连接");
    }finally{
      if(!this.client.closed){
        await this.writeWord(DEMCR,catchBefore);
        if((await this.cpuWord(DEMCR)^catchBefore)&1)throw pxText.error("无法恢复复位向量捕获设置");
      }
    }
  }
  async captureReset(){
    // Reset invalidates the old execution context. Use the status for
    // halt ownership and take PC and xPSR from the same core batch.
    const {state,observation}=await this.control("status");
    if(state!=="halted")throw pxText.error("未在复位后捕获处理器");
    const bank=await this.registers();
    this.lastObservation={...observation,pc:bank.pc};
    return this.capture(this.lastObservation,bank);
  }
  async waitForReset(fault){
    // S_RESET_ST is sticky until read. Discard a latched assertion and
    // require a separate observation of release with the core stopped.
    const start=performance.now();
    let seen=false,reads=0,last=fault;
    while(performance.now()-start<2200 && !this.client.closed){
      await new Promise(resolve=>setTimeout(resolve,8));
      let state;
      try{
        await this.selectView();
        state=await this.cpuWord(0xe000edf0);
      }catch(e){last=e;continue}
      reads++;
      if(state&0x02000000){seen=true;continue}
      if(seen){
        // Like Arm::reset_halt, halt after reset release if vector catch
        // did not stop the core. Never repeat the reset request.
        // The stop can arrive between the sticky-bit read and the native
        // snapshot. Preserve that stop instead of overwriting its reason.
        const r=await this.control("status");
        if(r.state==="halted")return true;
        if(r.state==="running" && (await this.control("halt")).state==="halted")return true;
      }
      if(!seen && !last && reads>=3 && performance.now()-start>=250)return false;
    }
    throw this.client.closed || last || pxText.error("未在复位后捕获处理器");
  }
  async enter({vtor,sp,pc}){
    // Original v6-M implementations can lack a relocatable VTOR.
    if(this.target.plan.isa!=="Armv6-M")await this.writeWord(0xe000ed08,vtor);
    this.stopRegisters=this.lastObservation=undefined;
    await this.coreBatch([{name:"msp",value:sp},{name:"xpsr",value:0x01000000},{name:"pc",value:pc}]
      .map(op=>({op:"write",...op})));
    const check=await this.registers(["sp","pc","xpsr"]);
    if(check.pc!==pc || check.sp!==sp || !(check.xpsr&0x01000000))throw pxText.error("启动 PC 与 ELF 不符");
    await this.control("status");
  }
  async read(address,length){
    const flash=await load.inspectFlash(this,address,length);
    if(flash)return flash;
    if(length>4096){
      const chunks=await this.chunks([{start:address,end:address+length}]);
      return Buffer.concat(chunks.map(c=>c.data));
    }
    const r=await this.client.call("memory_read",{address:hex(address),length,format:"base64",ap:this.ap});
    const data=Buffer.from(r.data,"base64");
    if(Number(r.address)!==address || data.length!==length)throw pxText.error("目标内存读取不完整 {0}",hex(address));
    this.protocol.memoryReads++;
    this.protocol.readBytes+=length;
    return data;
  }
  cpuBytes(address,length){return this.read(address,length)}
  async cpuWord(address){return (await this.read(address,4)).readUInt32LE()}
  async exact(addresses,width=4){
    const r=await this.client.call("memory_read",{path:"exact",reads:addresses.map(address=>({ap:this.ap,address,width}))});
    if(r.completed!==addresses.length || r.items?.length!==addresses.length ||
       r.items.some((x,i)=>x.status!=="ok" || x.width!==width || x.ap!==this.ap || Number(x.address)!==addresses[i] ||
        !Number.isInteger(x.value) || x.value<0 || x.value>=2**(8*width)))
      throw pxText.error("MEM-AP 请求未完整返回");
    return r.items.map(x=>x.value);
  }
  async readPeripheral(address,width=4){
    const issue=peripheralReadIssue(address,width);
    if(issue)throw pxText.error(issue);
    const [value]=await this.exact([address],width);
    this.protocol.peripheralReads=(this.protocol.peripheralReads??0)+1;
    return value;
  }
  async captureWindows(ranges){
    const singles=ranges.filter(r=>r.end-r.start===4);
    if(singles.length<2)return this.chunks(ranges);
    const windows=await this.chunks(ranges.filter(r=>r.end-r.start!==4));
    const words=await this.exact(singles.map(r=>r.start));
    words.forEach((value,i)=>{
      const data=Buffer.alloc(4);
      data.writeUInt32LE(value);
      windows.push({address:singles[i].start,data});
    });
    const p=this.protocol;
    p.memoryReads++;
    p.readBytes+=4*words.length;
    p.batchReads=(p.batchReads??0)+1;
    p.batchWords=(p.batchWords??0)+words.length;
    return windows;
  }
  stoppedWindows(ranges){return this.captureWindows(ranges)}
  async releasePoints(){
    const errors=[];
    // The engine owns the actual tokens, including partial group installs and
    // hardware/software exchanges. End ownership without scheduling new edits.
    if(this.runtimePoints || this.autoPoints.size){
      try{
        const r=await this.client.call("breakpoints",{action:"release_owned",ap:this.ap});
        if(!r.released || r.ap!==this.ap)throw pxText.error("Flash 断点操作未完成");
        for(const pc of this.autoPoints)this.points.delete(pc);
        this.autoPoints.clear();
        this.runtimePoints=false;
      }catch(e){errors.push(e)}
    }
    for(const pt of this.watches.values()){
      try{await this.watch(pt.point,false)}catch(e){errors.push(e)}
    }
    for(const addr of this.points){
      if(this.autoPoints.has(addr))continue;
      try{await this.point(addr,false)}catch(e){errors.push(e)}
    }
    if(errors.length)throw new AggregateError(errors,errors.map(e=>e.message).join(" · "));
  }
  async release(){
    if(this.client.closed){
      try{await this.releaseLostPoints()}
      finally{this.stage?.dispose();await this.client.release()}
      return;
    }
    const launching=this.download && this.originalState;
    this.releasing=true;
    try{
      // A successful flash-only launch leaves a running application alone.
      if(launching && (await this.control("status")).state==="running" &&
        (this.runtimePoints || this.autoPoints.size || this.resetOnExit || this.originalState==="halted"))await this.control("halt");
      await this.releasePoints();
      if(this.fpb?.sites)await this.target.fpbState.update(this.fpbKey,undefined);
      await this.target.flashRecovery?.released();
      if(this.faultBits)await this.catchFaults(false);
      if(launching)await load.restore(this);
      else if(this.pausedByUs)await this.control("resume");
      if(this.controlled && this.originalDebug===false && this.originalState==="running" && this.lastObservation?.state==="running")
        await this.writeWord(0xe000edf0,0xa05f0000);
      if(this.controlKey && (launching || this.controlled))await this.target.fpbState.update(this.controlKey,undefined);
    }finally{
      try{
        await this.restoreView();
      }finally{
        try{await this.client.release()}
        finally{this.stage?.dispose()}
      }
    }
  }
}
module.exports={CortexBoard,apView,registersFrom};

