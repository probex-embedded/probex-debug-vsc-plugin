"use strict";
const {text:pxText}=require("../prototype/i18n.js");

const name = "probex_debugSnapshot";
const {instrumentView}=require("./rtt.cjs");
const {hex,frameName}=require("../prototype/session.js");
const cpu=require("./cpu-registers.js");

// The Chat tool and the panel consume the very same adapter snapshot. For an
// external ELF the cursor is only a position in the file, not a sampled PC.
function snapshot(adapter,includeInstruments=true) {
  const {target:t,session:s}=adapter;
  const running=t.hardware && s.phase==="running";
  if(s.phase!=="paused" && !running && s.phase!=="attached") return "";
  const scene=s.scene;
  if(scene.refreshError && s.phase==="paused")return JSON.stringify({status:s.phase,error:scene.refreshError});
  const bank=t.hardware && cpu.forMachine(t.image.machine);
  const i=t.byAddress.get(scene.pc);
  const common={
    mode:t.hardware?"hardware":t.local?"elf_preview":"simulation", simulated:!t.hardware&&!t.local, access:"snapshot_only",
    session_id:adapter.id,generation:s.generation,
    probe:t.probe.name,probe_id:t.probe.address,board:t.board,core:t.core,core_id:t.coreId,
    elf:t.image.name,elf_fingerprint:t.image.fingerprint,isa:t.image.isa,request:t.request,
    ...(t.hardware && {status:s.phase,source:["ProbeX",t.link].filter(Boolean).join(" "),clock_mhz:t.clock,
      elf_machine:t.image.machine,register_abi:bank?.abi,core_access:t.access,hart:t.connection?.hart,ap:t.connection?.ap,
      transport:t.connection?.transport,jtag_idcode:t.idcode,swd_dpidr:t.dpidr,
      download:t.download,flash:t.flash,binding:t.binding,chip:t.plan?.chip,
      elf_path:t.elfPath,image_match:t.request==="attach" && !t.image.empty?"unchecked":undefined,entry:t.entry==null?undefined:hex(t.entry),memory_map:t.plan?.memoryMap,load_ranges:t.plan?.ranges,segment_map:t.plan?.placements,
      stop_at:t.request==="launch"?t.stopAt||"entry":undefined,sample_variables:t.sampleVariables,rtt_address:t.rttAddress==null?null:hex(t.rttAddress)})
  };
  if(s.phase==="attached") return JSON.stringify({...common,instruments:includeInstruments?instrumentView(adapter.live?.data,adapter):undefined},null,2);
  const stop={
    stop_id:s.stop,identity:s.identity,
    pc:hex(scene.pc),instruction:i?{bytes:i.bytesHex,mnemonic:i.mnemonic,operands:i.operands,file:i.file,line:i.line}:null,
    ...(t.hardware ? {time:scene.time,
      selected_frame:scene.selectedFrame??0,selected_task:scene.selectedTask,saved_registers:scene.selectedRegisters,
      ...(scene.savedStack && {cpu_stack:scene.frames,stack_source:"saved"}),
      stack:scene.savedStack??scene.frames??[{function:scene.function??i?.symbolLabel??hex(scene.pc),file:i?.file,line:i?.line}],...require("./source-index.cjs").sourceAt(t,i),
      data_breakpoint:scene.dataBreakpoint,breakpoint_error:scene.breakpointError,
      hit_counts:scene.hitCounts,logpoints:s.logpoints,
      registers:scene.registers,register_aliases:scene.registers && bank?.aliasMap(scene.registers),
      arm_exception:scene.armException,trap_csr:scene.csr?.trap,variables:scene.variables,reason:s.reason,previous:s.previous,
      device_stop_id:scene.deviceStop,step_context:scene.stepContext,step_over:scene.stepOver,step_out:scene.stepOut} : t.local ? {source:"ELF cursor",entry:hex(t.entry),symbols:t.image.symbols.length} : {
      stack:s.frames.map(([file,line])=>({function:frameName(file,line),file,line})),
      variables:{raw_peak:3072,i_peak_A:3.84,i_limit_A:3.2,fault:scene.fault,pwm_on:scene.pwmFlag},
      peripherals:{"PWM_CTRL.EN":Number(scene.pwmOn)},sample:{time_ms:12.8,i_meas_A:3.84,i_ref_A:2.4}
    })
  };
  return JSON.stringify({...common,...(running?{last_stop:stop}:stop),instruments:includeInstruments?instrumentView(adapter.live?.data,adapter):undefined},null,2);
}

function chatContext(adapter,focus) {
  if(!adapter?.ready) return {status:"no_session"};
  const {target,session}=adapter;
  if(session.phase!=="paused" && !(target.hardware && ["running","attached"].includes(session.phase))) return {status:session.phase};
  const result=JSON.parse(snapshot(adapter));
  const row=target.byAddress.get(focus);
  if(row) result.browsing={address:hex(row.address),file:row.file,line:row.line,
    mnemonic:row.mnemonic,operands:row.operands,atCursor:session.phase==="paused" && focus===session.scene.pc};
  if(session.phase==="paused") result.reason=session.reason;
  result.instruction_breakpoints=[...session.instructionBreaks.keys()].map(hex);
  result.source_breakpoints=[...session.breaks.keys()];
  if(session.functionBreaks?.size)result.function_breakpoints=[...session.functionBreaks.values()].map(({name,address})=>({name,address:hex(address)}));
  if(!target.hardware && !target.local && session.stops.length>1) {
    const prev=session.stops[1];
    result.previous={stop_id:prev.stop,pc:hex(prev.pc),file:prev.file,line:prev.line,
      pwm_enable:Number(prev.pwmOn),pwm_on:prev.pwmFlag,fault:prev.fault};
  }
  return result;
}

function registerChat(vscode,context,read,bind,report) {
  if(!vscode.lm?.registerTool) return false;
  context.subscriptions.push(vscode.lm.registerTool(name,{
    prepareInvocation() {
      return {invocationMessage:pxText("读取 ProbeX 当前调试现场")};
    },
    invoke(_options,token) {
      if (token.isCancellationRequested || vscode.workspace?.isTrusted===false) return;
      const value=read();
      return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(value))]);
    }
  }));
  if(!bind)return true;
  const observe=require("./live-evidence.cjs").liveEvidence(bind);
  context.subscriptions.push(vscode.lm.registerTool("probex_live",{
    async invoke({input},token){
      if(token.isCancellationRequested || !vscode.workspace.isTrusted)return;
      let value;
      try{value=await observe(input,token)}
      catch(e){value={fresh:false,error:String(e.message).slice(0,240),attempts:e.attempts}}
      if(token.isCancellationRequested || !vscode.workspace.isTrusted)return;
      report?.(input,value);
      // Keep the detailed audit in the output channel. The host receives just
      // one version of the answer, without the extended calculation log.
      const {details,...response}=value;
      return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(response))]);
    }
  }));
  return true;
}
module.exports={chatContext,registerChat,snapshot};
