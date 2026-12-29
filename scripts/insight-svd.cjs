// SPDX-License-Identifier: BSD-3-Clause
// Adapt only the Insight metadata projection at build time. Its XML parser,
// number parsing, dimensions, registry and inheritance remain shared.
"use strict";
module.exports=function adaptSvd(source){
  function adapt(from,to){
    if(source.split(from).length!==2)throw Error("Review Insight SVD adapter near "+from);
    source=source.replace(from,()=>to);
  }
  // A relative register reference inside a cluster is local to that instance.
  const lookup="localRegByName.get(rDerived) ??";
  adapt(lookup,
    '(!rDerived.includes(".") && rName.includes(".") ? localRegByName.get(rName.slice(0,rName.lastIndexOf(".")+1)+rDerived) : undefined) ?? '+lookup);
  // Do not present editor defaults as data supplied by the file.
  adapt("resetValue: resetVal,","resetValue: resetValStr || baseReg?.resetValue != null ? resetVal : undefined,");
  adapt("baseReg?.description || rName;","baseReg?.description || '';");

  // Keep read and write meanings separate. Register the original usage before
  // derivedFrom copies an enum, and keep literal values and default entries
  // that would not be selectable as numeric values in the desktop editor.
  adapt("  const seen = new Set<number>();\n  for (const evEl of enumEls)", "  for (const evEl of enumEls)");
  adapt("  if (parsed.length === 0) return undefined;\n  parsed.sort((a, b) => a.value - b.value);",
    "  if (parsed.length === 0) return undefined;");
  adapt(`    if (!rawVal || /[xX]/.test(rawVal.replace(/^0x/i, ''))) {
      continue;
    }`,`    const isDefault = /^(true|1)$/i.test(textOf(evEl,'isDefault'));
    if (!rawVal && !isDefault) continue;
    const numeric = /^(0x[\\da-f]+|\\d+|0b[01]+|#[01]+)$/i.test(rawVal.replaceAll('_',''));`);
  adapt(`    const val = parseSvdNumber(rawVal);
    if (seen.has(val)) continue;
    seen.add(val);`,`    const val = numeric ? parseSvdNumber(rawVal) : undefined;`);
  adapt("      description: desc || undefined,","      description: desc || undefined,rawValue:rawVal || undefined,isDefault,");
  adapt("      if (parsedEv) {\n        const evName",`      if (parsedEv) {
        const usage = textOf(evGroup, 'usage').toLowerCase();
        parsedEv = parsedEv.map(v=>({...v,usage:usage || v.usage || 'read-write'}));
        const evName`);
  adapt(`        // Prefer read-write or first available enumeratedValues block
        const usage = textOf(evGroup, 'usage').toLowerCase();
        if (!enumeratedValues || usage === 'read-write') {
          enumeratedValues = parsedEv;
        }`,`        enumeratedValues ??= [];
        for (const entry of parsedEv) enumeratedValues.push(entry);`);
  return source;
};
