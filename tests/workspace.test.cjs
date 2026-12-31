const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const scripts = ["session", "decoder", "fixtures", "elf", "targets", "navigator"]
  .map(name => readFileSync(join(__dirname, "../prototype", name + ".js"), "utf8"));
const { DemoSession, trace, frameName, ElfTools, demoElfs, makeModel, matchSources } = vm.runInNewContext(
  [...scripts, "({ DemoSession, trace, frameName, ElfTools, demoElfs, makeModel, matchSources })"].join("\n"),
  { TextDecoder, pxText:require("../prototype/i18n.js").text, configuration: () => "{}", document: { addEventListener() {} } }
);
const bytes = name => Buffer.from(demoElfs[name], "base64");

for (const [name, offset] of [["cm4.elf", 0], ["cm0plus.elf", 0x10000], ["hpm5151.elf", 0x70000000]]) {
  test(name + " 的全部停机地址、源码行和函数符号双向对应", () => {
    const image = ElfTools.parse(bytes(name), name);
    const model = makeModel({ image });
    const session = new DemoSession(1, { image, probe: {} }, model.addresses);
    assert.equal(model.addresses.length, trace.length);
    trace.forEach(([file, line, base], i) => {
      session.index = i;
      const { pc } = session.scene;
      assert.equal(pc, base + offset);
      const row = model.byAddress(pc);
      assert.equal(row.key, file);
      assert.equal(row.line, line);
      const doc = model.paths.get(row.file);
      assert.equal(doc, model.docs.get(file));
      assert.equal(doc.map.get(line)[0], pc);
      assert.ok(doc.lines[line - doc.start]?.trim());
      const fn = image.symbols.find(s => s.type === "FUNC" && s.address <= pc && pc < s.address + s.size);
      assert.equal(fn?.name, frameName(file, line));
      assert.equal(model.labels.get(fn.address), fn.name);
      assert.equal(model.byAddress(fn.address).symbolLabel, fn.name);
    });
  });
}

test("无 DWARF 的本地 ELF 仍可按入口和符号浏览汇编", () => {
  // Hide the DWARF sections without changing section sizes or symbol offsets.
  const raw = bytes("cm4.elf").toString("latin1").replaceAll(".debug_", ".other_");
  const image = ElfTools.parse(Buffer.from(raw, "latin1"), "stripped.elf");
  const model = makeModel({ image, custom: true });
  assert.equal(model.addresses, null);
  assert.equal(model.paths.size, 0);
  assert.equal(model.docs.get("@elf").name, image.name);
  assert.equal(model.firstPC, image.codeEntry);
  assert.equal(model.labels.get(model.firstPC), "main");
  assert.ok(model.rows.every(row => !row.key && !row.line));
});

test("同名源文件以完整路径区分，各自的同一行可独立定位", () => {
  const files = ["src/left/main.c", "src/right/main.c"];
  const instructions = files.map((file, i) => ({ file, line: 76, address: 0x1000 + i * 4 }));
  const model = makeModel({ custom: true, image: { name: "pair.elf", files, instructions, symbols: [] } });
  const [left, right] = files.map(path => model.paths.get(path));
  assert.notEqual(left.key, right.key);
  const local = {name:"main.c", webkitRelativePath:"build/src/right/main.c"};
  assert.equal(matchSources([left,right],[local])[0][0],right);
  assert.equal(matchSources([left,right],[{name:"main.c"}]).length,0);
  assert.equal(matchSources([right],[local,{...local}]).length,0);
  for (const { file, address, line } of instructions) {
    const doc = model.docs.get(model.byAddress(address).key);
    assert.equal(doc.path, file);
    assert.deepEqual([...doc.map.get(line)], [address]);
    assert.equal(doc.lines, undefined);
  }
});
