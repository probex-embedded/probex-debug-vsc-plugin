// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {text:pxText}=require("../prototype/i18n.js");
const path=require("node:path");
const {widthOf}=require("./insight-live.cjs");

const quoted=value=>'"'+String(value).replaceAll('"','""')+'"';
function checkFrame(f){
  if(!Array.isArray(f?.channels) || !f.channels.length || f.channels.length>8 ||
    !Array.isArray(f.rows) || !f.rows.length || f.rows.length>1024 ||
    f.types?.length!==f.channels.length || f.channels.some(n=>typeof n!=="string") ||
    !f.rows.every((r,i)=>Array.isArray(r) && r.length===f.channels.length+1 &&
      Number.isFinite(r[0]) && r[0]>=0 && (!i || r[0]>f.rows[i-1][0]) &&
      r.every(value=>value===null || Number.isFinite(value))))throw Error(pxText("采样窗口不完整"));
}
// Use probe timestamps even for a late frame. Do not interpolate or
// concatenate independent capture windows into one fictitious time axis.
function csv(f,header=true) {
  checkFrame(f);
  const lines=header?[["t_us",...f.channels.map(quoted),"window","sample_index","ticks","timer_hz",
    "late_frames_in_window","trigger","raw_le_hex"].join(",")]:[];
  const raw=f.raw?Buffer.from(f.raw,"base64"):null;
  if(raw && raw.length!==f.sampleBytes*f.rows.length)throw Error(pxText("采样字节记录不完整"));
  f.rows.forEach((row,i)=>{
    const bytes=raw?"0x"+raw.toString("hex",i*f.sampleBytes,(i+1)*f.sampleBytes):"";
    lines.push([...row,f.id,i,f.cycles?.[i],f.probe_hz,f.late,Number(i===f.trigger?.sample),bytes].join(","));
  });
  return lines.join("\n")+"\n";
}
function vcd(f){
  checkFrame(f);
  const lines=["$timescale 1 ns $end","$scope module ProbeX $end"];
  const channels=f.channels.map((name,i)=>{
    const type=f.types[i],bits=widthOf(type)*8,real=type==="f32" || type==="f64";
    const id=String.fromCharCode(65+i);
    const variable=name.replace(/[^A-Za-z0-9_$]/g,"_");
    const reference=id+"_"+variable;
    lines.push(`$var ${real?"real":"wire"} ${bits} ${id} ${reference} $end`);
    if(real && f.rows.some(row=>row[i+1]==null))lines.push(`$var wire 1 ${id}v ${reference}_valid $end`);
    return {id,real,bits,valid:real && f.rows.some(row=>row[i+1]==null)};
  });
  lines.push("$upscope $end","$enddefinitions $end");
  f.rows.forEach((row,i)=>{
    lines.push("#"+Math.round(row[0]*1000));
    if(!i)lines.push("$dumpvars");
    channels.forEach(({id,real,bits,valid},j)=>{
      const x=row[j+1];
      if(i && x===f.rows[i-1][j+1])return;
      if(real){
        // VCD real variables do not have an X state. A companion validity
        // wire prevents a missing reading from being reported as real zero.
        if(valid)lines.push((x==null?"0":"1")+id+"v");
        if(x!=null)lines.push("r"+x+" "+id);
      }else{
        const value=x==null?"x":BigInt.asUintN(bits,BigInt(x)).toString(2).padStart(bits,"0");
        lines.push("b"+value+" "+id);
      }
    });
    if(!i)lines.push("$end");
  });
  return lines.join("\n")+"\n";
}
async function save(vscode,target,stem,formats) {
  const {Uri,workspace,window}=vscode;
  const root=workspace.getWorkspaceFolder?.(Uri.file(target.elfPath))?.uri??Uri.file(path.dirname(target.elfPath));
  const name=path.basename(target.elfPath,path.extname(target.elfPath))+"-"+stem;
  const types=Object.keys(formats);
  const uri=await window.showSaveDialog({saveLabel:pxText("保存"),defaultUri:Uri.joinPath(root,name+"."+types[0]),
    filters:Object.fromEntries(types.map(ext=>[formats[ext][0],[ext]]))});
  if(!uri)return;
  const format=formats[path.extname(uri.path).slice(1).toLowerCase()];
  if(!Array.isArray(format))throw Error(pxText("请选择文件格式 {0}",types.join(" / ")));
  const bytes=Buffer.from(format[1](),"utf8");
  await workspace.fs.writeFile(uri,bytes);
  window.setStatusBarMessage(pxText("已保存 {0}",uri.fsPath),4200);
  return uri;
}
function exportWindow(vscode,target,f){
  return save(vscode,target,"scope-"+f.id,{csv:[pxText("CSV 采样数据"),()=>csv(f)],vcd:[pxText("VCD 波形"),()=>vcd(f)]});
}
function exportMemory(vscode,target,memory){
  const bytes=Buffer.from(memory.bytes);
  const hex=address=>address.toString(16).padStart(8,"0").toUpperCase();
  return save(vscode,target,"memory-"+hex(memory.address),{
    bin:[pxText("二进制数据"),()=>bytes],
    txt:[pxText("十六进制文本"),()=>{
      const lines=[];
      for(let i=0;i<bytes.length;i+=16){
        const row=bytes.subarray(i,i+16).toString("hex").toUpperCase().match(/../g);
        lines.push("0x"+hex(memory.address+i)+"  "+row.join(" "));
      }
      return lines.join("\n")+"\n";
    }]
  });
}
module.exports={checkFrame,csv,vcd,save,exportWindow,exportMemory};
