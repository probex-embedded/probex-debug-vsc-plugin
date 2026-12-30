"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const {boards,findTarget,chooseCore,boardMemoryMap,targetModes}=require("./catalog.cjs");
const {architecture}=require("./architectures.cjs");

// Boards and cores are supplied by the Insight catalog. Qualification on a
// particular lab unit is recorded separately from the supported transports.
function hardwareBoards(){
  return boards.map(b=>({...b,live:targetModes(b).attach}));
}

function clockOptions(board){
  return board.clocks??[];
}

// Keep the firmware's four independent frequency tables separate.
function debugLinks(device,core,caps,request){
  const links=[];
  const add=(id,label,hz)=>{
    const clocks=[...new Set((hz??[]).filter(n=>Number.isSafeInteger(n)&&n>0))].sort((a,b)=>a-b).map(n=>n/1e6);
    if(clocks.length || !caps)links.push({id,label,clocks});
  };
  if(core?.connection?.mode==="riscv"){
    const available=caps?.available_transports;
    if(!available || available.includes("jtag4_wire"))add("jtag","JTAG",caps?.frequencies_hz);
    if(device.cjtag && (!available || available.includes("cjtag2_wire_oscan1")))
      add("cjtag","cJTAG",caps?.cjtag_frequencies_hz);
  }else if(core?.connection?.mode==="arm_swd"){
    if(core.swd!==false)add("swd","SWD",caps?.arm_swd?.frequencies_hz);
    // A selected SWD multidrop address or a board-specific SWD DP identity
    // pins the link. AP address width and DFP lifecycle hooks do not.
    if(core.jtag!==false && core.connection.swdTargetSel==null && !core.connection.apv2?.requiresSwdDpidr)
      add("jtag","JTAG",caps?.arm_jtag?.frequencies_hz);
  }
  return links;
}
function preferredClock(link,preferred){
  const list=link?.clocks??[];
  return list.filter(n=>n<=preferred).at(-1)??list[0];
}

function probeInfo(serial,product,firmware){
  if(typeof serial!=="string")return;
  const m=/^PX([A-Z][A-Z0-9]*)-[a-zA-Z0-9][a-zA-Z0-9_-]*$/.exec(serial);
  if(!m)return;
  const names={OB:"ProbeX OB",LITE:"ProbeX Lite",PRO:"ProbeX Pro",PLUS:"ProbeX Plus",ML:"ProbeX MCU-Link"};
  const info={name:names[m[1]]||product||"ProbeX "+m[1],type:m[1].toLowerCase(),address:serial,serial};
  if(firmware?.serial===serial){
    const {probeProfiles,ETH}=require("./insight-live.cjs");
    // Insight's Ethernet profile number is shared with other USB products.
    // Preserve the USB identity for ambiguous or not-yet-catalogued profiles.
    const label=probeProfiles[firmware.profileId];
    if(label && firmware.profileId!==ETH)info.name=label;
    info.firmware=firmware;
  }
  return info;
}

// Resolve by board ID. One part can be sold on several boards with different
// NOR capacities. The selected hart is independent of the DAP thread handle.
function resolveDevice(config){
  const chip=(config.chip||config.profile)?.toUpperCase();
  const devices=config.board?[findTarget(config.board)].filter(Boolean):boards.filter(b=>b.chip===chip);
  if(devices.length!==1)throw Error(devices.length?pxText("此芯片对应多个开发板，请指定开发板"):pxText("请选择有效的芯片与开发板"));
  const device=devices[0];
  if([config.profile,config.chip].some(v=>v && v.toUpperCase()!==device.chip.toUpperCase()))throw Error(pxText("芯片与所选开发板不一致"));
  const core=chooseCore(device,config.coreId??config.hart);
  if(config.hart!=null && config.hart!==core.hart)throw Error(pxText("目标核与指定的 Hart 不一致"));
  const supported=boardMemoryMap(device.board,core.id).capabilities;
  if(!supported.launch && !supported.attach)throw Error(pxText("当前目标支持离线分析，尚未接入真机驱动"));
  if(!supported[config.request])throw Error(pxText("所选目标核不支持此操作。{0}",device.launchHint??""));
  const arch=architecture(core.machine);
  const probe=probeInfo(config.probe,undefined,config.probeFirmware);
  if(!probe)throw Error(pxText("请选择已连接的 ProbeX USB 探针"));
  const caps=probe.firmware?.capabilities;
  const links=debugLinks(device,core,caps,config.request);
  const link=config.debugInterface?links.find(l=>l.id===config.debugInterface):links[0];
  if(!link)throw pxText.error("探针与目标没有匹配的调试接口");
  const connection={...core.connection,transport:link.id};
  if(core.machine===40 && link.id==="jtag"){
    connection.mode="arm_jtag";
    if(core.bypass!=null)connection.bypass_ir_bits=core.bypass;
  }
  // A saved clock is a ceiling. Never silently increase the link speed.
  const requested=config.clockMHz??device.clockMHz;
  const clock=caps?preferredClock(link,requested):requested;
  if(!Number.isSafeInteger(requested*1e6) || requested<=0 || config.clockMHz!=null && clock>requested)throw Error(pxText("当前接口不支持该时钟"));
  return {
    id:device.chip.toLowerCase(),board:device.board,part:device.part,core:device.chip,
    access:core.access??core.label,coreId:core.id,isa:core.isa,rv:arch.machine===243,decoder:arch.decoder(core.isa),
    driver:core.driver,clock,probe,link:link.label,transport:"USB",connection
  };
}

module.exports={debugLinks,preferredClock,hardwareBoards,clockOptions,probeInfo,resolveDevice};
