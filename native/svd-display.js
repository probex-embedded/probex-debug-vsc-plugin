// SPDX-License-Identifier: BSD-3-Clause
"use strict";
// Shared by the sidebar and inspector. Only the UI's access hints are
// localized. Descriptions, enum identifiers and option labels come from XML.
(function(root){
  const node=typeof module==="object" && module.exports;
  const locale=node?require("../prototype/i18n.js"):root.probeXLocale;
  function forReading(options,value){
    if(!options?.length || !Number.isInteger(value))return;
    let masked,fallback;
    for(const item of options){
      if(item.usage==="write")continue;
      if(item.value===value)return item;
      if(item.isDefault){fallback??=item;continue}
      if(item.value!=null || !item.rawValue)continue;
      // CMSIS-SVD bit patterns use x for don't-care bits. Do not guess
      // the value of unrecognized literals, but retain them for display.
      const bits=item.rawValue.replaceAll("_","").match(/^(?:#|0b)([01x]{1,32})$/i)?.[1];
      if(!bits)continue;
      const mask=parseInt(bits.replace(/[01]/g,"1").replace(/x/gi,"0"),2);
      const target=parseInt(bits.replace(/x/gi,"0"),2);
      if(value<2**bits.length && ((value&mask)>>>0)===target)masked??=item;
    }
    return masked??fallback;
  }
  function label(field,observed){
    const option=forReading(field.enumeratedValues,observed?.value);
    return option?.inferred?option.description:option?.name??observed?.label;
  }
  function access(badge){
    const meanings={RW:"可读写",RO:"只读",WO:"只写",RC:"读取后清零","RW/RC":"可读写，读取后清零",
      W1C:"写 1 清零",W1S:"写 1 置位",W1T:"写 1 翻转",W0C:"写 0 清零",W0S:"写 0 置位",W0T:"写 0 翻转"};
    return Object.hasOwn(meanings,badge)?locale.text(meanings[badge]):badge;
  }
  const api={forReading,label,access};
  if(node)module.exports=api;else root.SvdDisplay=api;
})(globalThis);
