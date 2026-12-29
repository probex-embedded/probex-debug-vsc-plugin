// Transport and target profiles are local examples. The decoder reads actual ELF bytes.
const profiles = {
  cm4: {board:"PSoC 6", part:"CY8C624ABZI-S2D44", core:"Cortex-M4", access:"AP2", isa:"Armv7E-M", decoder:"Thumb-2", ram:0x080f0200},
  cm0plus: {board:"PSoC 6", part:"CY8C624ABZI-S2D44", core:"Cortex-M0+", access:"AP1", isa:"Armv6-M", decoder:"Thumb", ram:0x080f0200},
  hpm5151: {board:"HPM5100EVK", part:"HPM5151xPEx", core:"HPM5151", access:"Hart 0", isa:"RV32IMAFC", decoder:"RV32 + C", ram:0x00031000, rv:true}
};
const probes = [
  {name:"ProbeX PLUS", address:"PX-2408-0031", type:"plus", voltage:"3.30 V"},
  {name:"ProbeX OB", address:"OB-5100-0216", type:"ob", voltage:"3.28 V"},
  {name:"ProbeX Lite", address:"LT-1250-0842", type:"lite", busy:true},
  {name:"ProbeX Ethernet", address:"192.168.1.72:7799", type:"eth", voltage:"3.31 V", tcp:true}
];

// Build paths often have a different prefix on the machine doing the debugging.
// Require a unique best path suffix in both directions before reading a local file.
function matchSources(docs,files){
  const groups=new Map();
  for(const doc of docs){
    if(!groups.has(doc.name))groups.set(doc.name,[]);
    groups.get(doc.name).push(doc);
  }
  const matches=new Map();
  const parts=path=>path.split(/[\\/]/).filter(Boolean).reverse();
  for(const file of files){
    const candidates=groups.get(file.name);
    if(!candidates)continue;
    const path=parts(file.relativePath||file.webkitRelativePath||file.name);
    let best=0,winner;
    for(const doc of candidates){
      const source=parts(doc.path);
      let n=0;
      while(n<path.length&&path[n]===source[n])n++;
      if(n===best)winner=null;
      if(n>best){best=n;winner=doc}
    }
    if(!winner)continue;
    const old=matches.get(winner);
    if(!old||best>old.best)matches.set(winner,{best,file});
    else if(best===old.best)old.file=null;
  }
  return [...matches].filter(([,m])=>m.file).map(([doc,m])=>[doc,m.file]);
}

if (typeof module !== "undefined") module.exports = { profiles, probes, matchSources };
