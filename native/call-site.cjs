// SPDX-License-Identifier: BSD-3-Clause
// Port of ProbeX Insight's Image::instruction (src-tauri/src/debug_image.rs).
// The ELF reader supplies little-endian bytes. Never infer a link register
// from a printed alias such as "j", "ret" or "jalr".
"use strict";

function callReturnAddress(machine, row) {
  if (typeof row?.bytesHex !== "string" || (row.size !== 2 && row.size !== 4)) return;
  const code = row.bytesHex.replace(/\s/g, "");
  if (code.length !== row.size * 2 || !/^[0-9a-f]+$/i.test(code)) return;
  const bytes = Buffer.from(code, "hex");
  const lo = bytes.readUInt16LE();
  let call = false;
  if (machine === 243) { // ELF32 RISC-V
    if (row.size === 2) {
      // C.JAL, C.JALR (rs1 must be nonzero, otherwise C.EBREAK).
      call = (lo & 0xe003) === 0x2001 || ((lo & 0xf07f) === 0x9002 && (lo & 0xf80) !== 0);
    } else {
      const rd = (lo >> 7) & 31;
      call = (rd === 1 || rd === 5) && ((lo & 0x7f) === 0x6f || (lo & 0x707f) === 0x67);
    }
  } else if (machine === 40) { // Thumb BL / BLX
    if (row.size === 2) call = (lo & 0xff87) === 0x4780;
    else {
      const hi = bytes.readUInt16LE(2);
      call = (lo & 0xf800) === 0xf000 && ((hi & 0xd000) === 0xd000 || (hi & 0xd001) === 0xc000);
    }
  }
  if (call) return (row.address + row.size) >>> 0;
}

module.exports = {callReturnAddress};
