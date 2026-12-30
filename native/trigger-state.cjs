// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const fs=require("node:fs");
const path=require("node:path");
const {createHash,randomUUID}=require("node:crypto");

// VS Code echoes whole globalState snapshots. An older echo can replace a
// newer slot assignment between update() and its deferred storage write.
// Keep each probe/target/core receipt independent of other state updates.
function triggerState(context,namespace="rv-triggers"){
  const dir=path.join(context.globalStorageUri.fsPath,namespace);
  const file=key=>path.join(dir,createHash("sha256").update(key).digest("hex")+".json");
  const legacy=context.globalState;
  return {
    get(key){
      try{return JSON.parse(fs.readFileSync(file(key),"utf8"))}
      catch(error){
        if(error.code!=="ENOENT")throw error;
        return legacy.get(key);
      }
    },
    async update(key,value){
      const dest=file(key);
      if(value===undefined){
        if(legacy.get(key)!==undefined)await legacy.update(key,undefined);
        await fs.promises.rm(dest,{force:true});
        return;
      }
      await fs.promises.mkdir(dir,{recursive:true});
      const tmp=path.join(dir,randomUUID()+".tmp");
      try{
        const handle=await fs.promises.open(tmp,"wx",0o600);
        try{
          await handle.writeFile(JSON.stringify(value));
          await handle.sync();
        }finally{await handle.close()}
        await fs.promises.rename(tmp,dest);
      }catch(error){
        await fs.promises.rm(tmp,{force:true});
        throw error;
      }
    }
  };
}
module.exports={triggerState};
