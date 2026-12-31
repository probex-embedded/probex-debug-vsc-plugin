const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const source = name => readFileSync(join(__dirname, "../prototype", name), "utf8");
const { ElfTools, demoElfs } = vm.runInNewContext(
  [source("decoder.js"), source("elf.js"), source("fixtures.js"), "({ ElfTools, demoElfs })"].join("\n"),
  { TextDecoder, pxText:require("../prototype/i18n.js").text }
);
const bytes = id => readFileSync(join(__dirname, "../fixtures", id + ".elf"));
const {profiles}=require("../prototype/targets.js");
const target = id => ({ id, ...profiles[id] });
const load = id => ElfTools.parse(bytes(id), id + ".elf");

for (const [id, isa, address] of [
  ["cm4", "Armv7E-M · Thumb-2", 0x10001234],
  ["cm0plus", "Armv6S-M · Thumb", 0x10011234],
  ["hpm5151", "RV32IMAC", 0x80001234]
]) {
  test(id + " 解析真实 ELF、函数跳转和一对多 DWARF 行号", () => {
    const binary = bytes(id);
    assert.deepEqual(Buffer.from(demoElfs[id + ".elf"], "base64"), binary);
    const image = load(id);
    assert.equal(image.isa, isa);
    assert.equal(image.machine, id === "hpm5151" ? 243 : 40);
    assert.equal(image.entry, binary.readUInt32LE(24));
    assert.equal(image.codeEntry, image.symbols.find(s => s.name === "main").address);
    assert.equal(ElfTools.check(image, target(id)).ok, true);
    assert.ok(image.files.includes("src/control/motor_control.c"));
    assert.equal(image.mapped, image.instructions.filter(i => i.file && i.line).length);
    const rows = image.instructions.filter(i => i.file === "src/control/motor_control.c" && i.line === 128);
    assert.ok(rows.length > 1);
    assert.equal(rows[0].address, address);
    const call = image.instructions.find(i => i.address === address + 6);
    assert.equal(call.line, 129);
    assert.equal(call.mnemonic, id === "hpm5151" ? "jal" : "bl");
    assert.equal(call.bytesHex.split(" ").length, call.size);
    const callee = image.instructions.find(i => i.address === call.branchTarget);
    assert.equal(callee.symbolLabel, "pwm_disable");
    assert.equal(callee.file, "src/drivers/pwm.c");
    assert.equal(callee.line, 54);
    assert.ok(image.instructions.some(i => i.symbolLabel === "board_init" && !i.file));
  });
}

test("按 ELF 声明检查目标指令集，文件名不能覆盖机器属性", () => {
  const image = ElfTools.parse(bytes("cm4"), "cm0plus.elf");
  assert.equal(ElfTools.check(image, target("hpm5151")).ok, false);
  assert.equal(ElfTools.check(image, target("cm0plus")).ok, false);
  assert.equal(ElfTools.check(load("hpm5151"), target("cm4")).ok, false);
  const baseline = ElfTools.check(load("cm0plus"), target("cm4"));
  assert.ok(baseline.ok);
  assert.match(baseline.warning, /Armv6S-M/);
  assert(!baseline.warning.includes("M0+"));
});

test("RV32 的声明扩展和浮点 ABI 均参与核对", () => {
  const binary = bytes("hpm5151");
  const pos = binary.indexOf("_c2p0");
  assert.ok(pos > 0);
  binary[pos + 1] = "d".charCodeAt(0);
  const incompatible = ElfTools.parse(binary, "demo.elf");
  assert.equal(ElfTools.check(incompatible, target("hpm5151")).ok, false);
  const hardDouble = bytes("hpm5151");
  hardDouble.writeUInt32LE(5, 36);
  assert.match(ElfTools.check(ElfTools.parse(hardDouble, "demo.elf"), target("hpm5151")).error, /双精度/);
});

test("在没有架构属性或行号时保留可浏览的代码，不伪造匹配结论", () => {
  const binary = bytes("cm4");
  const offset = binary.readUInt32LE(32);
  for (const index of [8, 9]) binary.writeUInt32LE(0, offset + 40 * index + 20);
  const image = ElfTools.parse(binary, "stripped.elf");
  assert.match(ElfTools.check(image, target("cm4")).warning, /缺少/);
  assert.equal(image.mapped, 0);
  assert.equal(image.files.length, 0);
  assert.ok(image.instructions.length);
});

test("拒绝截断文件、ELF64、大端、目标文件、未知架构及越界节表", () => {
  const original = bytes("cm4");
  assert.throws(() => ElfTools.parse(original.subarray(0, 40)), /大小/);
  assert.throws(() => ElfTools.parse(original.subarray(0, -1)), /节表/);
  const firstCode = original.readUInt32LE(32) + 40;
  for (const [offset, n] of [[0,0], [4,2], [5,2], [16,1], [18,62], [firstCode + 18,255]]) {
    const altered = Buffer.from(original);
    altered[offset] = n;
    assert.throws(() => ElfTools.parse(altered, "bad.elf"));
  }
});
