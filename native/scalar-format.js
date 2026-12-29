// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// DAP, the global-variable list and the paused register view agree on
// the representation, including narrow signed integers and IEEE-754 bits.
const scalarFormat=(()=>{
  const typeOf=v=>v?.type??"u"+(v?.size??4)*8;
  function hex(v,n){
    if(n==null)return;
    const type=typeOf(v);
    const size=v?.size??4;
    let raw;
    if(type==="f32" || type==="f64"){
      const view=new DataView(new ArrayBuffer(size));
      if(type==="f64"){
        view.setFloat64(0,Number(n));
        raw=view.getBigUint64(0);
      }else{
        view.setFloat32(0,Number(n));
        raw=BigInt(view.getUint32(0));
      }
    }else{
      if(!Number.isSafeInteger(Number(n)))return String(n);
      raw=BigInt.asUintN(size*8,BigInt(n));
    }
    return "0x"+raw.toString(16).toUpperCase().padStart(size*2,"0");
  }
  function valueText(v,n,asHex=false){
    return asHex || typeOf(v)==="hex32"?hex(v,n):Object.is(n,-0)?"-0":String(n);
  }
  return {typeOf,hex,valueText};
})();
if(typeof module!=="undefined")module.exports=scalarFormat;
