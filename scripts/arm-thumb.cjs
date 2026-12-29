// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Compile into the Insight decoder. Fill gaps only inside executable spans,
// keeping Insight's byte order, instruction length, symbols and line records.
// Integer operations and addressing modes follow probex-step's thumb_step.rs
// and thumb_step/transfers.rs. No target registers or memory are read here.
const shifted=["lsl","lsr","asr","ror"];
const dataOps={0:"and",1:"bic",2:"orr",3:"orn",4:"eor",8:"add",10:"adc",11:"sbc",13:"sub",14:"rsb"};
const tests={0:"tst",4:"teq",8:"cmn",13:"cmp"};
const memory=["str","strh","strb","ldrsb","ldr","ldrh","ldrb","ldrsh"];
const extend=["sxth","sxtb","uxth","uxtb"];
const hex=n=>"0x"+(n>>>0).toString(16).padStart(8,"0");
const list=(regs,mask)=>"{"+regs.filter((_,i)=>mask&(1<<i)).join(", ")+"}";
const immediate=(h,l)=>((h&0x400)<<1)|((l&0x7000)>>>4)|(l&255);
const shiftAmount=l=>((l>>>10)&28)|((l>>>6)&3);
function modifiedImmediate(imm){
  const byte=imm&255;
  if(imm<0x400){
    if(!byte && imm>=256)return;
    return (byte*[1,0x10001,0x1000100,0x1010101][imm>>>8])>>>0;
  }
  return ((128|(byte&127))<<(32-(imm>>>7)))>>>0;
}
function shift(l){
  const op=(l>>>4)&3,n=shiftAmount(l);
  if(!n && op===0)return "";
  if(!n && op===3)return ", rrx";
  return ", "+shifted[op]+" #"+(n||32);
}
function dataProcessing(h,l,r,imm){
  const op=(h>>>5)&15,flags=h&16,rn=h&15,rd=(l>>>8)&15,rm=l&15;
  if(!dataOps[op] || (rn===13 || rd===13) && op!==8 && op!==13)return;
  if(!imm && (rm===13 || rm===15))return;
  const value=imm?modifiedImmediate(immediate(h,l)):null;
  if(value===undefined)return;
  const rhs=imm?"#"+value:r[rm]+shift(l);
  if(rd===15){
    if(flags && rn!==15 && tests[op])return [tests[op]+(imm && op!==4?".w":""),r[rn]+", "+rhs];
    return;
  }
  const suffix=(flags?"s":"")+(op===14?"":".w");
  if(rn===15){
    if(op===2 || op===3)return [(op===2?"mov":"mvn")+suffix,r[rd]+", "+rhs];
    return;
  }
  return [dataOps[op]+suffix,r[rd]+", "+r[rn]+", "+rhs];
}
function singleTransfer(h,l,r){
  const rn=h&15,rt=l>>>12,load=h&16,size=h&96,signed=h&256;
  if(size===96 || signed && (!load || size===64) || !load && rn===15)return;
  if((rt===15 && !load) || (rt===13 || rt===15) && size!==64)return;
  const op=(load?"ldr":"str")+(signed?"s":"")+(size===0?"b":size===32?"h":"");
  const operands=r[rt]+", ["+r[rn];
  if(h&128 || rn===15){
    const n=(h&128?1:-1)*(l&4095);
    return [op+".w",operands+(n?", #"+n:"")+"]"];
  }
  if(!(l&0x800)){
    const rm=l&15,n=l>>>4&3;
    if((l&0xfc0) || rm===13 || rm===15)return;
    return [op+".w",operands+", "+r[rm]+(n?", lsl #"+n:"")+"]"];
  }
  const pre=l&0x400,up=l&0x200,writeBack=l&0x100,n=(l&255)*(up?1:-1);
  if(!pre && !writeBack || writeBack && rn===rt)return;
  const opName=pre && up && !writeBack?op+"t":op+".w";
  return [opName,operands+(pre?", #"+n+"]"+(writeBack?"!":""):"], #"+n)];
}
function narrow(h,r,addr){
  const dest=h&7,base=h>>>3&7,index=h>>>6&7,rd=h>>>8&7,load=h&0x800;
  if((h&0xfe00)===0x4400)return [h&256?"cmp":"add",r[dest|(h>>>4&8)]+", "+r[h>>>3&15]];
  if((h>>>12)===5)return [memory[h>>>9&7],r[dest]+", ["+r[base]+", "+r[index]+"]"];
  if((h>>>12)===7 || (h>>>12)===8){
    const half=h&0x8000,n=(h>>>6&31)*(half?2:1);
    return [(load?"ldr":"str")+(half?"h":"b"),r[dest]+", ["+r[base]+", #"+n+"]"];
  }
  if((h>>>12)===10)return ["add",r[rd]+(load?", sp, #":", pc, #")+((h&255)*4)];
  if((h&0xff00)===0xb200)return [extend[h>>>6&3],r[dest]+", "+r[base]];
  if((h&0xff00)===0xbe00)return ["bkpt","#"+(h&255)];
  if((h&0xff00)===0xde00 || (h&0xff00)===0xdf00)return [h&256?"svc":"udf","#"+(h&255)];
  if((h&0xf500)===0xb100){
    const target=(addr+4+((h>>>3&31)<<1)+((h>>>9&1)<<6))>>>0;
    return [load?"cbnz":"cbz",r[dest]+", "+hex(target),target];
  }
  if((h>>>12)===12 && (h&255)){
    const wb=!load || !(h&(1<<rd));
    return [load?"ldmia":"stmia",r[rd]+(wb?"!":"")+", "+list(r,h&255)];
  }
}

function wide(h,l,r,cond,addr){
  const rn=h&15,rd=l>>>8&15,rm=l&15;
  if((h&0xf800)===0xf000 && (l&0xd000)===0x8000 && (h>>>6&15)<14){
    const offset=((h&1024)<<10)|((l&2048)<<8)|((l&8192)<<5)|((h&63)<<12)|((l&2047)<<1);
    const target=(addr+4+(offset<<11>>11))>>>0;
    return ["b"+cond[h>>>6&15]+".w",hex(target),target];
  }
  if(h===0xf3bf && (l&0xff00)===0x8f00){
    const op=({4:"dsb",5:"dmb",6:"isb"})[l>>>4&15];
    if(op && (l&15)===15)return [op,"sy"];
    if(l===0x8f2f)return ["clrex",""];
  }
  if((h&0xfe00)===0xf800)return singleTransfer(h,l,r);
  if(!(l&0x8000)){
    if((h&0xfa00)===0xf000)return dataProcessing(h,l,r,true);
    if((h&0xfe00)===0xea00)return dataProcessing(h,l,r,false);
    if([0xf200,0xf2a0].includes(h&0xfbf0) && rd!==15){
      const delta=immediate(h,l),sub=h&128;
      return [(sub?"subw":"addw"),r[rd]+", "+r[rn]+", #"+delta];
    }
    if(((h&0xfff0)===0xf3c0 || (h&0xfff0)===0xf340) && !(l&32)){
      const lsb=shiftAmount(l),width=(l&31)+1;
      if(lsb+width<=32 && rn!==15 && rd!==15)
        return [h&128?"ubfx":"sbfx",r[rd]+", "+r[rn]+", #"+lsb+", #"+width];
    }
  }
  if([0xe880,0xe900].includes(h&0xffc0)){
    const wb=h&32,load=h&16,down=h&256;
    if(!l || !(l&(l-1)) || rn===15 || (wb && l&(1<<rn)) || l&8192 ||
       (l&0x8000 && (!load || l&0x4000)))return;
    if(wb && rn===13 && !!load!==!!down)return [load?"pop.w":"push.w",list(r,l)];
    return [(load?"ldm":"stm")+(down?"db.w":"ia.w"),r[rn]+(wb?"!":"")+", "+list(r,l)];
  }
  if((h&0xff80)===0xfa00 && (l&0xf0f0)===0xf000 && ![rn,rd,rm].some(k=>k===13 || k===15))
    return [shifted[h>>>5&3]+(h&16?"s.w":".w"),r[rd]+", "+r[rn]+", "+r[rm]];
  if((h&0xfff0)===0xfab0 && (l&0xf0f0)===0xf080 && rn===rm)
    return ["clz",r[rd]+", "+r[rm]];
  if((h&0xff90)===0xfb80 && !(l&0xf0) && (l>>>12)!==rd){
    const name=(h&32?"u":"s")+(h&64?"mlal":"mull");
    return [name,[r[l>>>12],r[rd],r[rn],r[rm]].join(", ")];
  }
}

// IT state is local to an uninterrupted sequence. Never let a condition
// cross a data pool, a new code section or another ELF.
function thumbSpan(regs,cond,symbols){
  const pending=[];
  return function format(inst,h,l){
    const short=inst.size===2;
    if(short && (h&0xff00)===0xbf00 && (h&15) && (h>>>4&15)<14){
      pending.length=0;
      const first=h>>>4&15;
      for(let state=h&255;state;state=state&7?((state&0xe0)|(state<<1&31)):0)pending.push(state>>>4);
      inst.mnemonic="it"+pending.slice(1).map(c=>c===first?"t":"e").join("");
      inst.operands=cond[first];
      return;
    }
    if(inst.mnemonic[0]==="."){
      const decoded=short?narrow(h,regs,inst.address):wide(h,l,regs,cond,inst.address);
      if(decoded){
        const [op,args,target]=decoded;
        inst.mnemonic=op;
        inst.operands=args;
        if(target!=null){
          inst.branchTarget=target;
          const label=symbols.get(target);
          if(label)inst.operands+=" <"+label+">";
        }
      }
    }else if(short){
      if(h===0x46c0){inst.mnemonic="nop";inst.operands=""}
      else if(h<0x40){inst.mnemonic="movs";inst.operands=regs[h&7]+", "+regs[h>>>3&7]}
      else if((h&0xffc0)===0x4240)inst.mnemonic="negs";
      else if([0x0800,0x1000].includes(h&0xffc0))
        inst.operands=inst.operands.replace(/#0$/,"#32");
    }
    if(pending.length){
      const suffix=cond[pending.shift()];
      if(inst.mnemonic[0]===".")return;
      const op=short?inst.mnemonic.replace(/s$/,""):inst.mnemonic;
      inst.mnemonic=op.replace(/^([^.]+)/,"$1"+suffix);
    }
  };
}
module.exports={thumbSpan};

