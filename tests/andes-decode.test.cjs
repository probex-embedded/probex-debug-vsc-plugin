"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { parseElfBinary } = require("../prototype/decoder.js");

// Exercise the shipped parser and its ELF ISA gate. Replace one instruction in
// an in-memory copy of the RV32 fixture, keeping section sizes and DWARF intact.
const fixture = readFileSync(join(__dirname, "../fixtures/hpm5151.elf"));
const { sections } = parseElfBinary(fixture, "rv32.elf");
const code = sections.find(s => (s.flags & 4) && s.size >= 4);
const attributes = sections.find(s => s.name === ".riscv.attributes");

function decode(word, andes = true) {
  const bytes = Buffer.from(fixture);
  if (andes) {
    const tag = Buffer.from(attributes.data).indexOf("_zalrsc");
    assert.ok(tag >= 0);
    bytes.write("_xandes", attributes.offset + tag);
  }
  bytes.writeUInt32LE(word, code.offset);
  const { instructions } = parseElfBinary(bytes, "rv32.elf");
  const inst = instructions.find(i => i.address === code.addr);
  assert.equal(inst.size, 4);
  return inst;
}

test("XAndes addigp 正负奇偶偏移与 18 位有符号边界", () => {
  // First pair includes the 0x1ca8578b word seen in both RAM and Flash XIP.
  for (const [word, operands] of [
    [0x1ca8578b, "a5, 16843"], [0x1ca8178b, "a5, 16842"],
    [0xeb1fd70b, "a4, -335"], [0xeb1f970b, "a4, -336"],
    [0x8000150b, "a0, -131072"], [0x8000550b, "a0, -131071"],
    [0xffffd50b, "a0, -1"], [0x0000150b, "a0, 0"],
    [0x0000550b, "a0, 1"], [0x7fffd50b, "a0, 131071"]
  ]) {
    const inst = decode(word);
    assert.equal(inst.mnemonic, "nds.addigp", word.toString(16));
    assert.equal(inst.operands, operands, word.toString(16));
    assert.equal(inst.isaExt, "XAndes");
  }
});

test("XAndes 位 14 在 0x0b 编码中表示偏移最低位，0x2b 仍按完整 funct3 解码", () => {
  for (const [word, mnemonic, operands] of [
    [0x0000450b, "nds.lbgp", "a0, 1"],
    [0x0000650b, "nds.lbugp", "a0, 1"],
    [0x00a0700b, "nds.sbgp", "a0, 1"],
    [0x0000152b, "nds.lhgp", "a0, 0"],
    [0x0000552b, "nds.lhugp", "a0, 0"]
  ]) {
    const inst = decode(word);
    assert.equal(inst.mnemonic, mnemonic);
    assert.equal(inst.operands, operands);
  }
});

test("ELF 未声明 XAndes 时保留自定义指令的原始字", () => {
  for (const word of [0x1ca8578b, 0x1ca8178b]) {
    const inst = decode(word, false);
    assert.equal(inst.mnemonic, ".word");
    assert.equal(inst.operands, "0x" + word.toString(16));
  }
});
