// Per-question state. Only trusted verifier output can raise the effort.
"use strict";
function reasoning(){
  let previous=new Set(),pending=false,remaining=2;
  return {
    observe(checks){
      const gaps=new Set(checks.filter(c=>c.reason).map(c=>c.key));
      pending=gaps.size>=previous.size && [...gaps].some(key=>previous.has(key));
      previous=gaps;
    },
    repair(error){
      pending=/\[item \d+\]/.test(error);
    },
    take(){
      if(!pending || !remaining)return "low";
      pending=false;
      remaining--;
      return "high";
    }
  };
}
module.exports={reasoning};
