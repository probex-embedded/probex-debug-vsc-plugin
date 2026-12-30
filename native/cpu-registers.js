// SPDX-License-Identifier: BSD-3-Clause
"use strict";
var pxText=typeof module==="object" && module.exports?require("../prototype/i18n.js").text:globalThis.pxText;
// Shared by the extension host, watch expressions, saved snapshots and editors.
// The ordered subset is the input to Insight's unwinder. Additional registers
// can be displayed without changing the positional DWARF register layout.
const CpuRegisters=(()=>{
  const {coreAliases,decodeMstatus,decodeMisa}=typeof module!=="undefined"?require("./insight-registers.js"):InsightRegisters;
  const numbered=(prefix,length)=>Array.from({length},(_,i)=>prefix+i);
  function bank(abi,general,special,aliases,labels,details,extra=[],fp=[]){
    const names=[...general,...special];
    const regular=new Set(general);
    const known=new Set([...names,...extra,...fp]);
    const canonical=new Map(aliases.flatMap(([name,...other])=>other.map(alias=>[alias,name])));
    const aliasFor=new Map(aliases.map(([name,...other])=>[name,other]));
    const normalize=name=>canonical.get(name.toLowerCase())??name.toLowerCase();
    const args=aliases.filter(([,alias])=>/^a\d+$/.test(alias));
    const range=column=>args[0][column]+"–"+args.at(-1)[column];
    const argumentHint=()=>pxText("{0} 整数参数寄存器为 {1}（{2}）",abi,range(0),range(1));
    return {
      abi,argumentHint,
      // Keep values under one canonical key. Tools can resolve a name
      // without inventing a second reading or colliding with C symbols.
      aliasMap:registers=>Object.fromEntries([...canonical].filter(([,name])=>Object.hasOwn(registers,name))),
      unknownArgument(token){
        const name=token.replace(/^\$/,"").toLowerCase();
        if(/^a\d+$/.test(name) && !canonical.has(name))return pxText("没有寄存器 {0}。{1}",name,argumentHint());
      },
      width:32,names,normalize,has:name=>known.has(name),alias:name=>aliasFor.get(name)?.[0]??"",
      aliases:name=>aliasFor.get(name)??[],
      get groups(){return [["gpr","GPR"],[labels[0],pxText(labels[1])],...(fp.length?[["fpu","FPU"]]:[])]},
      group:name=>regular.has(name)?"gpr":fp.includes(name)?"fpu":labels[0],
      description(name){return Object.hasOwn(details,name)?pxText(details[name]):details.describe?.(aliasFor.get(name)?.[0]??"",name)??""}
    };
  }
  const rv=bank("RISC-V psABI",[...numbered("x",32),"pc"],
    ["mstatus","misa","mie","mtvec","mepc","mcause","mtval","mip","dcsr"],
    coreAliases.map((alias,i)=>["x"+i,alias]),["csr","CSR"],{
      pc:"程序计数器",x0:"恒为 0",x1:"返回地址",x2:"栈指针",x3:"全局指针",x4:"线程指针",
      mstatus:"机器状态",mtvec:"异常向量基址",mepc:"异常返回地址",mcause:"最近一次陷阱原因",mtval:"陷阱附加信息",
      dcsr:"调试控制与状态",mie:"中断使能",mip:"中断挂起",mscratch:"机器模式暂存器",misa:"指令集",mhartid:"Hart ID",
      describe(alias){
        if(/^a[0-7]$/.test(alias))return pxText("参数{0}",Number(alias[1])<2?pxText(" / 返回值"):"");
        if(/^s\d+$/.test(alias))return pxText("被调用者保存");
        if(/^t\d+$/.test(alias))return pxText("临时寄存器");
      }
    },["mscratch","mhartid"]);
  // AAPCS32 section 6.1.1. Put the portable name in the grid. The alternative
  // names are searchable but do not assert the toolchain's use of r9/r11.
  const fpNames=["fpscr",...numbered("s",32)];
  const arm=bank("AAPCS32",[...numbered("r",13),"sp","lr","pc"],[],[
    ["r0","a1"],["r1","a2"],["r2","a3"],["r3","a4"],
    ["r4","v1"],["r5","v2"],["r6","v3"],["r7","v4"],["r8","v5"],
    ["r9","v6","sb","tr"],["r10","v7"],["r11","v8","fp"],["r12","ip"],
    ["sp","r13"],["lr","r14"],["pc","r15"]
  ],["special","特殊寄存器"],{
      pc:"程序计数器",sp:"栈指针",lr:"链接寄存器",xpsr:"程序状态",psp:"进程栈指针",msp:"主栈指针",
      primask:"中断屏蔽",basepri:"异常优先级屏蔽",faultmask:"异常屏蔽",control:"控制寄存器",
      describe(_,name){
        if(/^r[01]$/.test(name))return pxText("参数 / 返回值");
        if(/^r[23]$/.test(name))return pxText("参数 / 临时寄存器");
        if(/^r(?:[4-8]|10)$/.test(name))return pxText("被调用者保存");
        if(name==="r9")return pxText("平台指定用途，可能用作静态基址 (SB)、线程寄存器 (TR) 或被调用者保存的变量 (v6)");
        if(name==="r11")return pxText("被调用者保存，也可用作帧指针 (FP)");
        if(name==="r12")return pxText("过程调用临时寄存器");
      }
    },["xpsr","msp","psp","primask","basepri","faultmask","control",
      "dauthstatus","dscsr",
      ...["msp","psp","msplim","psplim","control","primask","basepri","faultmask"].flatMap(k=>[k+"_s",k+"_ns"])],fpNames);
  arm.fpNames=fpNames;
  arm.isSingle=name=>name!=="fpscr" && fpNames.includes(name);
  const fpBits=new DataView(new ArrayBuffer(4));
  arm.floatValue=bits=>{
    fpBits.setUint32(0,bits);
    return fpBits.getFloat32(0);
  };
  // The compact grid uses the numbered register first for every Arm row,
  // including SP/LR/PC, whose stored keys are the architectural names.
  arm.compactNames=name=>/^r\d+$/.test(name)?[name,arm.alias(name)]:[arm.alias(name),name];
  // Field ranges belong to the architecture. The UI presents the rows
  // returned by the bank without interpreting register names or chip IDs.
  const descriptors=(fields,value)=>fields.map(([name,high,low=high])=>{
    const bitRange=String(high)+(high===low?"":":"+low);
    return {name,bitRange,value:(value>>>low)&(2**(high-low+1)-1)};
  });
  rv.bitFields=(name,value)=>{
    switch(name){
      case "mstatus":return [...decodeMstatus(value),...descriptors([["MPRV",17]],value)];
      case "misa":return [...decodeMisa(value),...descriptors([["MXL",31,30]],value)];
      case "mcause":return descriptors([["Interrupt",31],["Code",30,0]],value);
      case "mtvec":return descriptors([["BASE",31,2],["MODE",1,0]],value);
      case "dcsr":return descriptors([["cause",8,6],["step",2],["prv",1,0]],value);
      case "mie":case "mip":return descriptors(["SSI","MSI","STI","MTI","SEI","MEI"].map((label,i)=>
        [label+(name==="mie"?"E":"P"),1+2*i]),value);
      default:return [];
    }
  };
  arm.bitFields=(name,value)=>{
    switch(name){
      case "dscsr":return descriptors([["CDS",16],["SBRSEL",1],["SBRSELEN",0]],value);
      case "dauthstatus":return descriptors([["SPNIDEN",7,6],["SPIDEN",5,4],["NIDEN",3,2],["DBGEN",1,0]],value);
      case "fpscr":return descriptors([["N",31],["Z",30],["C",29],["V",28],["DN",25],["FZ",24],["RMode",23,22],["IXC",4],["UFC",3],["OFC",2],["DZC",1],["IOC",0]],value);
      case "xpsr":return descriptors([["N",31],["Z",30],["C",29],["V",28],["T",24],["IPSR",8,0]],value);
      case "control":return descriptors([["SPSEL",1],["nPRIV",0]],value);
      case "primask":return descriptors([["PRIMASK",0]],value);
      case "faultmask":return descriptors([["FAULTMASK",0]],value);
      case "basepri":return descriptors([["BASEPRI",7,0]],value);
      default:return [];
    }
  };
  const machines=new Map([[243,rv],[40,arm]]);
  function annotations(csr,register){
    const fields=csr?.fields?.[register];
    if(!fields)return;
    const labels=csr.annotations?.[register];
    return Object.fromEntries(Object.entries(fields).map(([key,value])=>[
      pxText(key),labels && Object.hasOwn(labels,key)?pxText.render(labels[key]):value
    ]));
  }
  return {forMachine:machine=>machines.get(machine),annotations};
})();
if(typeof module!=="undefined")module.exports=CpuRegisters;
