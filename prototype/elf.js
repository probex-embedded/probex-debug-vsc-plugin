// ELF32 inspection for the review UI. InsightElf is the bundled ProbeX decoder.
const ElfTools = (() => {
  "use strict";
var pxText=typeof module==="object" && module.exports?require("./i18n.js").text:globalThis.pxText;
  const armArch = {
    10: "Armv7-M", 11: "Armv6-M", 12: "Armv6S-M", 13: "Armv7E-M",
    16: "Armv8-M Baseline", 17: "Armv8-M Mainline", 21: "Armv8.1-M Mainline"
  };

  // Tag_CPU_arch values accepted by the selected M-profile instruction set.
  // CPU names and development board IDs are never compatibility flags.
  const armTargets = new Map([
    ["Armv6-M", [11,12]], ["Armv7-M", [11,12,10]], ["Armv7E-M", [11,12,10,13]],
    ["Armv8-M Baseline", [11,12,16]], ["Armv8-M Mainline", [11,12,10,13,16,17]],
    ["Armv8.1-M Mainline", [11,12,10,13,16,17,21]]
  ]);
  function requireValid(ok, message) {
    if (!ok) throw pxText.error(message);
  }

  // Validate ELF32 structure and file-backed bounds. Debug sections do not
  // occupy target memory. The load planner checks the actual PT_LOAD ranges.
  function validate(bytes) {
    requireValid(Object.prototype.toString.call(bytes) === "[object Uint8Array]" &&
      bytes.byteLength >= 52, "ELF32 文件大小不足 52 字节");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = offset => view.getUint16(offset, true);
    const u32 = offset => view.getUint32(offset, true);
    requireValid(u32(0) === 0x464c457f, "文件头缺少 ELF 标识");
    requireValid(bytes[4] === 1 && bytes[5] === 1, "仅支持 32 位小端 ELF");
    requireValid(bytes[6] === 1 && u32(20) === 1 && u16(40) === 52, "ELF 头版本或大小无效");
    requireValid(u16(16) === 2, "需要已链接的可执行 ELF（ET_EXEC）");
    requireValid([40, 243].includes(u16(18)), "仅支持 Arm Cortex-M 或 RISC-V RV32");
    const sh = u32(32), count = u16(48), ph = u32(28), segments = u16(44);
    requireValid(sh >= 52 && u16(46) === 40 && count > 0 &&
      sh + count * 40 <= bytes.length && u16(50) < count, "ELF 节表无效或超出范围");
    requireValid(!segments || (ph >= 52 && u16(42) === 32 &&
      ph + segments * 32 <= bytes.length), "ELF 程序头表无效或超出范围");
    for (let i = 0; i < segments; i++) {
      const h = ph + 32 * i;
      requireValid(u32(h + 4) + u32(h + 16) <= bytes.length, "ELF 段数据超出文件范围");
    }
    const sections = [];
    let code = 0;
    for (let i = 0; i < count; i++) {
      const h = sh + 40 * i;
      const type = u32(h + 4), flags = u32(h + 8), addr = u32(h + 12);
      const offset = u32(h + 16), size = u32(h + 20);
      sections.push({ type, offset, size, name: u32(h), link: u32(h + 24) });
      if (type === 8) continue; // SHT_NOBITS occupies no space in the file.
      requireValid(offset + size <= bytes.length, "ELF 节数据超出文件范围");
      if ((flags & 4) && size) {
        requireValid(!(flags & 0x800) && addr + size <= 0x100000000, "不支持压缩或越界的代码节");
        code += size;
      }
      if (type === 2 || type === 11) {
        requireValid(u32(h + 36) === 16 && size % 16 === 0, "ELF 符号表项大小无效");
      }
    }
    requireValid(code >= 2, "未找到可反汇编的指令");
    const names = sections[u16(50)];
    function verifyName(table, offset) {
      requireValid(table?.type === 3 && offset < table.size, "ELF 字符串表索引无效");
      // A non-empty ELF string table ends with NUL. Shared suffixes and
      // repeated references do not consume additional space in the file.
      requireValid(bytes[table.offset + table.size - 1] === 0, "ELF 字符串表未终止");
    }
    for (const sec of sections) {
      if (sec.name) verifyName(names, sec.name);
      if (sec.type !== 2 && sec.type !== 11) continue;
      for (let i = 0; i < sec.size; i += 16) verifyName(sections[sec.link], u32(sec.offset + i));
    }
  }

  // Parse only file-level AEABI / RISC-V build attributes, never infer an ISA
  // from an arbitrary string in .rodata or from the name of the selected file.
  function attributes(data, rv) {
    const tags = new Map();
    if (!data?.length) return tags;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const need = ok => requireValid(ok, "ELF 架构属性格式无效");
    need(data[0] === 0x41);
    let at = 1;
    function number(end) {
      let value = 0;
      for (let shift = 0; shift <= 28; shift += 7) {
        need(at < end);
        const byte = data[at++];
        value += (byte & 127) * 2 ** shift;
        if (!(byte & 128)) return value;
      }
      throw pxText.error("ELF 属性整数过长");
    }
    function string(end) {
      const start = at;
      while (at < end && data[at]) at++;
      need(at < end);
      const value = new TextDecoder().decode(data.subarray(start, at));
      at++;
      return value;
    }
    function limit(start, end) {
      need(at + 4 <= end);
      const next = start + view.getUint32(at, true);
      at += 4;
      need(next >= at && next <= end);
      return next;
    }
    while (at < data.length) {
      const end = limit(at, data.length);
      if (string(end) !== (rv ? "riscv" : "aeabi")) { at = end; continue; }
      while (at < end) {
        const start = at, scope = number(end), next = limit(start, end);
        if (scope !== 1) { at = next; continue; }
        while (at < next) {
          const tag = number(next);
          if (rv ? tag % 2 : tag === 4 || tag === 5 || (tag > 32 && tag % 2)) {
            tags.set(tag, string(next));
          } else {
            tags.set(tag, number(next));
            if (!rv && tag === 32) string(next); // Tag_compatibility has two values.
          }
        }
      }
    }
    return tags;
  }

  function describe(header, sections) {
    const rv = header.machine === 243;
    const name = rv ? ".riscv.attributes" : ".ARM.attributes";
    const sec = sections.find(s => s.name === name) ?? sections.find(s => s.type === 0x70000003);
    const tags = attributes(sec?.data, rv);
    if (rv) {
      const arch = tags.get(5)?.toLowerCase() || "";
      if (arch) requireValid(/^rv32[ieg][a-z0-9_]*$/.test(arch), "需要 RV32 指令集属性");
      const [base, ...extensions] = arch.replace(/\d+p\d+/g, "").split("_");
      const parts = [...base.slice(4), ...extensions];
      const letters = "iemafdqcvbg".split("").filter(c => parts.includes(c)).join("").toUpperCase();
      const extras = parts.filter(p => /^zb[abcs]$/.test(p));
      if (parts.some(p => /^(xandes|xcodense)/.test(p))) extras.push("XAndes");
      return {
        isa: arch ? ["RV32" + letters, ...extras].join(" + ") : pxText("RV32 · 未声明子集"),
        attributes: { arch, extensions: parts, flags: header.flags }
      };
    }
    const cpu = tags.get(6), profile = tags.get(7), thumb = tags.get(9);
    const version = cpu === 10 && profile !== 77 ? "Armv7" : armArch[cpu];
    return {
      isa: [version || pxText("Arm · ELF 未声明版本"), thumb === 1 ? "Thumb" : thumb === 2 ? "Thumb-2" : ""].filter(Boolean).join(" · "),
      attributes: { cpu, cpuName: tags.get(5), profile, thumb, arm: tags.get(8), fp: tags.get(10), flags: header.flags }
    };
  }

  function parse(bytes, filename) {
    validate(bytes);
    const parser = typeof module !== "undefined" ? require("./decoder.js") : InsightElf;
    return describeImage(parser.parseElfBinary(bytes, filename), filename, bytes.byteLength);
  }

  function describeImage(elf, filename, fileSize) {
    const { header } = elf;
    const normalize = address => header.machine === 40 ? (address & ~1) >>> 0 : address;
    const lines = new Map((elf.dwarfAddressLines || []).map(([pc,file,line]) => [pc,{file,line}]));
    const instructions = elf.instructions.map(({ address, bytesHex, mnemonic, operands, size,
      symbolLabel, branchTarget, isaExt }) => ({
      address, bytesHex, mnemonic, operands, size, symbolLabel, branchTarget,
      // The 32-bit Thumb BL encoding is also available on Armv6-M.
      isaExt: header.machine === 40 && mnemonic === "bl" ? "Thumb" : isaExt,
      ...lines.get(address)
    })).sort((a,b) => a.address - b.address);
    requireValid(instructions.length, "未找到可反汇编的指令");
    const symbols = elf.symbols.filter(s => s.sectionIndex && !s.name.startsWith("$") &&
      ["FUNC", "OBJECT", "NOTYPE"].includes(s.type)).map(({ name, value, size, type }) =>
      ({ name, address: type === "FUNC" ? normalize(value) : value, size, type })
    ).sort((a,b) => a.address - b.address);
    const subsets = new Map();
    for (const row of instructions) {
      const key = row.mnemonic.startsWith(".") ? pxText("原始数据") : row.isaExt || pxText("未分类");
      if (!subsets.has(key)) subsets.set(key, { first: row.address, count: 0 });
      subsets.get(key).count++;
    }
    return {
      name: filename, machine: header.machine, arch: header.architecture,
      entry: header.entryPoint, codeEntry: normalize(header.entryPoint),
      ...describe(header, elf.sections), instructions, symbols, subsets,
      files: elf.dwarfStats?.files || [], mapped: lines.size, size: fileSize
    };
  }

  function check(image, target, {includeDisclaimer=true}={}) {
    const fail = (key,...values) => {
      const diagnostic=pxText.message(key,...values);
      return {ok:false,error:pxText.render(diagnostic),diagnostic,warning:""};
    };
    if (!image || !target) return fail("请先选择目标和 ELF");
    if (image.machine !== (target.rv ? 243 : 40))
      return fail(target.rv ? "目标为 RV32，请选择 RISC-V ELF" : "目标为 Cortex-M，请选择 Arm ELF");
    const a = image.attributes;
    const warnings = [];
    if (target.rv) {
      const double = target.isa?.includes("D");
      const chip = target.core ?? target.id?.toUpperCase() ?? pxText.message("目标");
      const ext = a.extensions;
      if (!a.arch) warnings.push(pxText.message("缺少 Tag_RISCV_arch，无法确认全部扩展"));
      if (ext.includes("q") || (a.flags & 6) === 6) return fail("{0} 不支持四精度浮点",chip);
      if (!double && (ext.some(x => ["d","g","zcd"].includes(x)) || (a.flags & 6) >= 4))
        return fail("{0} 仅支持单精度，ELF 要求双精度或更高浮点能力",chip);
      if (ext.includes("v") || ext.some(x => x.startsWith("zve")))
        return fail("{0} 不支持 ELF 要求的向量扩展",chip);
      if (ext.includes("e") || (a.flags & 8)) return fail("RV32E 与目标的 RV32I ABI 不同");
      const known = /^(?:[imafcb]|zba|zbb|zbc|zbs|zicsr|zifencei|zca|zcf|zaamo|zalrsc|zmmul|xandes\w*|xcodense)$/;
      if (ext.some(x => !known.test(x))) warnings.push(pxText.message("部分 RISC-V 扩展未覆盖，需核对目标 ISA"));
    } else {
      if (a.arm || a.profile && a.profile !== 77) return fail("该 ELF 要求非 Cortex-M 指令模式");
      const accepted=armTargets.get(target.isa);
      if (a.cpu === undefined) warnings.push(pxText.message("缺少 Tag_CPU_arch，无法确认具体内核"));
      else if (!armArch[a.cpu] || (accepted && !accepted.includes(a.cpu)))
        return fail("{0} 不支持 ELF 声明的 {1}",target.core??pxText.message("目标"),armArch[a.cpu]??pxText.message("Arm 架构 {0}",a.cpu));
      const floating=a.fp || (a.flags & 0x400);
      if (target.isa==="Armv6-M" && a.thumb===2)return fail("Armv6-M 不支持 Thumb-2");
      if (accepted && !accepted.includes(13) && floating)return fail("{0} 不支持浮点指令或硬浮点 ABI",target.isa);
      if (accepted && accepted.includes(10) && [11,12].includes(a.cpu))
        warnings.push(pxText.message("ELF 声明的是 {0}，所选内核兼容该指令子集",armArch[a.cpu]));
      if (floating) warnings.push(pxText.message("ELF 使用浮点指令或硬浮点 ABI，请核对芯片的 FPU 配置"));
    }
    // Code sections may contain literal pools. Warn on a decoded mismatch
    // instead of treating every word as a guaranteed executable instruction.
    const incompatible = target.rv ? (target.isa?.includes("D")?[]:["D", "C+D"]) : target.isa === "Armv6-M" ? ["Thumb-2"] : [];
    for (const ext of incompatible) {
      const hit = image.subsets.get(ext);
      if (hit) warnings.push(pxText.message("0x{0} 起有 {1} 条疑似 {2} 指令，请核对代码与常量池",hit.first.toString(16),hit.count,ext));
    }
    if(includeDisclaimer)warnings.push(pxText.message("仅核对架构属性，未验证板上镜像"));
    return { ok: true, error: "", warning: pxText.sentences(warnings),warnings };
  }

  return { parse, describeImage, check, validate };
})();

if (typeof module !== "undefined") module.exports = ElfTools;
