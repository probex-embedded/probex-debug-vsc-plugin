// SPDX-License-Identifier: BSD-3-Clause
"use strict";

const {createHash}=require("node:crypto");
const {sourceVersion,statementLocations}=require("./insight-live.cjs");

// Both the native source breakpoints and the disassembly gutter must
// choose the same statement starts, including disjoint optimized ranges.
function locations(t,file,line){
  const first=t.lines.get(file)?.get(line);
  if(first==null)return [];
  if(!t.hardware || !(t.lineAddresses?.get(file)?.get(line)?.length>1))return [first];
  t.sourceIndex??={
    sourceFiles:Array.from(t.lineAddresses,([path,lines])=>({path,
      lines:Array.from(lines,([line,addresses])=>({line,addresses}))})),
    instructions:t.image.instructions,dwarfStatements:t.image.monitor?.statements
  };
  const starts=statementLocations(t.sourceIndex,file,line);
  return sourceStops(t,starts);
}

// A DWARF row for an unconditional loop latch can point straight back to
// another start of the same statement. Break at the destination once.
// Do not merge calls, conditional exits, self loops or instruction points.
function sourceStops(t,starts){
  if(starts.length<2)return starts;
  const keep=new Set(starts);
  for(const pc of starts){
    const row=t.byAddress.get(pc);
    if(!row)continue;
    let dest;
    if(t.image.machine===40 && row.size===2){
      const bytes=Buffer.from(row.bytesHex?.replace(/\s/g,"")??"","hex");
      if(bytes.length!==2)continue;
      const h=bytes.readUInt16LE();
      if((h&0xf800)===0xe000)dest=(pc+4+((h<<21)>>20))>>>0;
    }else if(/^(b|b\.w|j|c\.j)$/i.test(row.mnemonic))dest=row.branchTarget;
    if(dest!==pc && keep.has(dest))keep.delete(pc);
  }
  return [...keep];
}

// Check the local text against compiler metadata only. No board reads.
// Without an exact source digest we cannot claim build-time provenance.
function provenance(t,file,text,edited=false){
  if(edited)return "edited";
  const elf=t.image.monitor;
  if(!elf?.sourceVersions?.[file])return "unknown";
  const bytes=Buffer.from(text);
  const digest=elf.sourceVersions[file].md5?createHash("md5").update(bytes).digest("hex"):undefined;
  return sourceVersion({digest,byteLength:bytes.length},elf,file)??"unknown";
}

function sourceAt(t,row){
  const text=t.sources?.get(row?.file);
  if(!text || !row.line)return;
  const version=t.sourceStatus?.get(row.file)??"unknown";
  const line=text.split(/\r?\n/)[row.line-1]?.trim();
  return {source_status:version,...(version==="verified"?{build_statement:line}:{editor_statement:line})};
}
// Walk backwards from a store through its register producers. Never join
// two stores, a call, an unknown operation or a branch entry. DWARF makes
// the final decision about block, sequence and inline scope boundaries.
function instructionIndex(rows) {
  const packed=Buffer.alloc(rows.length*8);
  const targets=new Set();
  for(const row of rows)if(row.branchTarget!=null)targets.add(row.branchTarget);
  const registers=row=>row.operands?.toLowerCase().match(/\b(?:r\d+|x\d+|[ast]\d+|fp|ip|lr|ra)\b/g)??[];
  const store=/^(?:str[bh]?|(?:c\.)?s[bwhd](?:sp)?)(?:\.w)?$/i;
  const producer=/^(?:c\.)?(?:ldr(?:s?[bh])?|l(?:bu?|hu?|wu?|d|wsp)|mov|add|sub|lsl|lsr|asr|and|orr?|eor|xor|sll|srl|sra|mul|lui|auipc)[is]?(?:\.w)?$/i;
  for(let i=0;i<rows.length;i++){
    const row=rows[i];
    packed.writeUInt32LE(row.address,i*8);
    packed.writeUInt32LE(row.address,i*8+4);
    if(!row.line || !store.test(row.mnemonic))continue;
    const needed=new Set(registers(row));
    let j=i;
    while(j>0 && needed.size){
      const next=rows[j],prev=rows[j-1];
      if(next.symbolLabel || targets.has(next.address) || prev.branchTarget!=null ||
         prev.address+prev.size!==next.address || prev.file!==row.file || prev.line!==row.line ||
         !producer.test(prev.mnemonic))break;
      const [dest,...inputs]=registers(prev);
      if(!dest || !prev.operands.toLowerCase().startsWith(dest) || !needed.delete(dest))break;
      for(const reg of inputs)needed.add(reg);
      if(prev.operands.split(",").length===2 && !/^(?:l|mov)/i.test(prev.mnemonic))needed.add(dest);
      j--;
    }
    for(let k=j+1;k<=i;k++)packed.writeUInt32LE(rows[j].address,k*8+4);
  }
  return packed;
}

module.exports={instructionIndex,sourceStops,locations,provenance,sourceAt};

