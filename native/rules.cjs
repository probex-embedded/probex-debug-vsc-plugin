"use strict";
const {text:pxText}=require("../prototype/i18n.js");

// Intentionally small expression language for the bundled motor trace.
const operators = {
  "==": (a,b)=>a===b, "!=": (a,b)=>a!==b, ">": (a,b)=>a>b, "<": (a,b)=>a<b,
  ">=": (a,b)=>a>=b, "<=": (a,b)=>a<=b
};
const compare = /^\s*([\w.$]+)\s*(?:(==|!=|>=|<=|>|<)\s*([\w.$]+))?\s*$/;
const names = new Set(["i_peak","i_limit","raw_peak","motor.i_peak","motor.i_limit",
  "motor.pwm_on","motor.fault","PWM_CTRL","PWM_CTRL.EN","pc","PC","$hit"]);

function operand(s) {
  if (names.has(s)) return values=>values[s];
  if (s==="true" || s==="false") return ()=>Number(s==="true");
  if (/^(?:0x[\da-f]+|\d+(?:\.\d+)?)$/i.test(s)) return ()=>Number(s);
  throw Error(pxText("示例中没有该变量或常量 {0}",s));
}

function compilePoint({condition="",hitCondition="",logMessage=""},id) {
  let test=()=>true, gate=()=>true;
  if (condition) {
    const m=condition.match(compare);
    if (!m) throw Error(`${pxText("条件支持单变量或两个值比较，例如 i_peak")} > i_limit`);
    const left=operand(m[1]), right=m[2] && operand(m[3]);
    test=values=>right ? operators[m[2]](left(values),right(values)) : !!left(values);
  }
  if (hitCondition) {
    const m=hitCondition.match(/^\s*(==|>=|>|<|<=|!=|%)?\s*([1-9]\d*)\s*$/);
    if (!m) throw Error(`${pxText("次数示例为 3、")}>${pxText("= 3 或 % 3")}`);
    const n=Number(m[2]);
    gate=m[1]==="%" ? hits=>hits%n===0 : hits=>operators[m[1]||"=="](hits,n);
  }
  const placeholders = /\{([^{}]*)\}/g;
  for(const [,key] of logMessage.matchAll(placeholders)) operand(key.trim());
  return {
    id, hits:0, spec:JSON.stringify([condition,hitCondition,logMessage]),
    hit({pc,pwmOn,pwmFlag,fault},output) {
      this.hits++;
      if(!gate(this.hits)) return false;
      const values={pc,PC:pc,i_peak:3.84,i_limit:3.2,raw_peak:3072,"motor.i_peak":3.84,
        "motor.i_limit":3.2,"motor.pwm_on":+pwmFlag,"motor.fault":+fault,
        PWM_CTRL:+pwmOn,"PWM_CTRL.EN":+pwmOn,"$hit":this.hits};
      if (!test(values)) return false;
      if (!logMessage) return true;
      output(logMessage.replace(placeholders,(_,key)=>String(operand(key.trim())(values))));
      return false;
    }
  };
}
module.exports={compilePoint};
