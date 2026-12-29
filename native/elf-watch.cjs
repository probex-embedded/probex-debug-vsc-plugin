// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const fs=require("node:fs");

// Watch the selected path, including linkers that replace the inode. Only
// stat the file while idle. Serialize builds so the final relink always wins.
function watchElf(file,refresh,report){
  let closed=false,pending=false,loading=false;
  async function changed(stat){
    if(closed || !stat.isFile() || !stat.size)return;
    pending=true;
    if(loading)return;
    loading=true;
    try{
      while(!closed && pending){
        pending=false;
        try{await refresh()}
        catch(error){if(!closed && !pending)report(error)}
      }
    }finally{loading=false}
  }
  fs.watchFile(file,{persistent:false,interval:750},changed);
  return {dispose(){closed=true;fs.unwatchFile(file,changed)}};
}
module.exports={watchElf};
