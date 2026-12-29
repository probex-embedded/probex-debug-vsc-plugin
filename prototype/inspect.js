// Local, deterministic snapshots for the review prototype. No device access.
(() => {
  'use strict';
  // A snapshot belongs to a particular attach generation and core, even when
  // two cores run the same example and share parts of the memory map.
  let base, low, end, snapshotKey;
  const fields = [
    [0, 'raw_peak', 'u16'], [4, 'i_peak', 'float'], [8, 'i_limit', 'float'],
    [12, 'fault', 'u32'], [16, 'pwm_on', 'u32'], [20, 'PWM_CTRL', 'u32'],
    [64, 'i_meas', 'float'], [68, 'i_ref', 'float']
  ];
  const h = (v, n = 8) => (v >>> 0).toString(16).toUpperCase().padStart(n, '0');
  const hx = v => '0x' + h(v);
  const esc = s => String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const command = (id, title, content, active = null) =>
    `<button type="button" data-pxi="${id}" title="${title}" aria-label="${title}"${active === null ? '' : ` aria-pressed="${active}"`}>${content}</button>`;
  const group = (id, name, options, value) => `<div class="pxi-segments" role="group" aria-label="${name}">${options.map(([key, label]) =>
    command(id + ':' + key, label, label, key === value)).join('')}</div>`;
  const attach = text => {
    const embedded = document.body?.classList.contains("native-tools");
    const label = embedded ? pxText("加入调试记录") : pxText("添加到 AI 上下文");
    return `<button type="button" class="pxi-attach" title="${label}" aria-label="${label}" data-pxi-evidence="${esc(text)}">${icon(embedded?"Pin":"Sparkles", 14)}<span>${embedded?pxText("记录"):pxText("发给 AI")}</span></button>`;
  };
  const search = (label, value) => `<label class="pxi-search">${icon('Search', 13)}<input type="search" data-pxi-filter placeholder="${label}" aria-label="${label}" value="${esc(value)}"></label>`;
  const empty = label => `<div class="pxi-empty">${label}</div>`;
  let channels, activeChannel;
  let tab, panel, current, prior;
  const reg = { group: 'core', filter: '', decimal: false, compare: true, expanded: new Set() };
  const mem = { start: 0, address: 0, width: 4, changes: true };
  const rtt = { entries: [], channel: -1, tx: 0, filter: '', time: true, draft: '', stamp: 0 };

  function log(ch, tag, message) {
    const time = new Date(rtt.stamp).toISOString().slice(11, 23);
    rtt.stamp += 4;
    rtt.entries.push({ ch, time, tag, message });
  }

  function resetSession() {
    const { rv, id, ram } = activeTarget;
    base = ram;
    // HPM5151 ILM or the simulated PSoC 6 shared SRAM window, end-exclusive.
    [low, end] = rv ? [0, 0x00040000] : [0x08000000, 0x08100000];
    current = prior = null;
    Object.assign(reg, { group: 'core', filter: '', decimal: false, compare: true });
    reg.expanded.clear();
    Object.assign(mem, { start: base, address: base + 4, width: 4, changes: true });

    channels = rv ? ['RV32'] : ['M4', 'M0+'];
    activeChannel = id === 'cm0plus' ? 1 : 0;
    const monitor = rv ? 0 : 1 - activeChannel;
    Object.assign(rtt, { entries: [], stamp: 48_216_000, draft: '', filter: '',
      tx: activeChannel, channel: rv ? 0 : -1, time: true });
    log(monitor, 'BOOT', 'motor-control · ' + (rv ? 'Hart 0' : channels[monitor]) + ' ready');
    log(monitor, 'INFO', 'supply = 24.0 V   temp = 36.5 °C');
    log(activeChannel, 'INIT', 'PWM 20 kHz   ADC gain 1.25 mA/LSB');
    log(activeChannel, 'INFO', 'i_limit = 3.20 A   protection armed');
    log(monitor, 'INFO', 'watchdog healthy');
    log(activeChannel, 'ADC', 'raw_peak = 2432   i_peak = 3.04 A');
    log(activeChannel, 'WARN', 'i_peak = 3.84 A > 3.20 A   raw_peak = 3072');
  }

  function snapshot(next) {
    const key = next.generation + '/' + activeTarget.id;
    if (snapshotKey !== key) {
      snapshotKey = key;
      resetSession();
    }
    if (next.phase !== 'paused' || current?.stop === next.stop) return;
    prior = current || { ...next, stop: null, pc: codeAddress(next, 0x122c), file: 'motor_control.c', line: 127,
      pwmOn: true, pwmFlag: true, fault: false, rawPeak: 2432, iPeak: 3.04, iLimit: 3.2 };
    current = { rawPeak: 3072, iPeak: 3.84, iLimit: 3.2, ...next };
    if (!prior.fault && current.fault) log(activeChannel, 'WARN', 'FAULT_OVERCURRENT = 1');
    if (prior.pwmOn !== current.pwmOn) log(activeChannel, 'PWM', 'PWM_CTRL.EN = ' + Number(current.pwmOn));
    if (prior.fault && !current.fault) log(activeChannel, 'ADC', 'new cycle   i_peak = 3.84 A');
  }

  // The three demo builds share offsets within distinct 64 KiB code windows.
  function codeAddress(s, offset) { return s.pc - (s.pc & 0xffff) + offset; }

  function floatBits(n) {
    const bits = new DataView(new ArrayBuffer(4));
    bits.setFloat32(0, n);
    return bits.getUint32(0);
  }

  // BL/JAL update the link register even when the caller has already saved it
  // on the stack. Use the return locations of the last calls in each fixture.
  function returnAddress(s) {
    let offset;
    if (s.file === 'main.c') offset = s.line === 76 ? 0x09c8 : s.line === 77 ? 0x09d0 : 0x09d4;
    else if (s.file === 'pwm.c' || s.line === 130) offset = 0x123e;
    else if (s.line === 137) offset = 0x09d0;
    else if (s.line === 138 || s.line === 120) offset = 0x1288;
    else if (s.line === 121) offset = activeTarget.rv ? 0x1288 : 0x1214;
    else offset = activeTarget.rv ? 0x121c : 0x121e;
    return codeAddress(s, offset) + (activeTarget.rv ? 0 : 1);
  }

  const abi = 'zero ra sp gp tp t0 t1 t2 s0 s1 a0 a1 a2 a3 a4 a5 a6 a7 s2 s3 s4 s5 s6 s7 s8 s9 s10 s11 t3 t4 t5 t6'.split(' ');
  function riscvRegisters(s, ra) {
    if (reg.group === 'csr') return [
      ['mhartid', 0, 'Hart ID', '0xF14'],
      ['misa', 0x40001125, 'RV32IMAFC', '0x301', '[31:30] MXL = 1 · I M A F C'],
      ['mstatus', 0x00001888, pxText("机器状态"), '0x300', '[12:11] MPP = 3 · [7] MPIE = 1 · [3] MIE = 1'],
      ['mtvec', codeAddress(s, 0x100), pxText("异常向量基址"), '0x305'],
      ['mepc', 0, pxText("异常返回地址"), '0x341'],
      ['mcause', 0, pxText("最近陷阱原因"), '0x342'],
      ['mtval', 0, pxText("陷阱附加信息"), '0x343'],
      ['dpc', s.pc, pxText("调试 PC"), '0x7B1']
    ];
    const values = {
      1: ra, 2: 0x0003ffe0, 3: base + 0x800, 8: base,
      10: s.line === 121 ? s.rawPeak : base,
      11: s.line === 121 ? s.rawPeak : floatBits(s.iPeak),
      12: floatBits(s.iLimit), 13: base, 14: Number(s.fault), 15: base + 20
    };
    const labels = { 1: pxText("返回地址"), 2: pxText("栈指针"), 3: pxText("全局指针"), 8: pxText("电流缓冲区"),
      10: s.line === 121 ? pxText("ADC 峰值") : pxText("电流缓冲区"),
      11: s.line === 121 ? pxText("ADC 峰值") : 'i_peak · float',
      12: 'i_limit · float', 13: pxText("电流缓冲区"), 14: pxText("过流标记"), 15: '&PWM_CTRL' };
    return [['PC', s.pc, s.file + ':' + s.line], ...abi.map((name, i) =>
      ['x' + i + ' · ' + name, values[i] ?? 0, labels[i] || ''])];
  }

  function registerValues(s) {
    if (reg.group === 'svd') {
      return motorRegisters(activeTarget,s).map(r=>[
        r.name,r.value,pxText(r.description),hx(r.address),
        "["+r.field.bits+"] "+r.field.name+" = "+r.field.value
      ]);
    }
    const link = returnAddress(s);
    if (activeTarget.rv) return riscvRegisters(s, link);
    const sp = activeTarget.id === 'cm4' ? 0x080fefe0 : 0x080fcfe0;
    return [
      ['PC', s.pc, s.file + ':' + s.line], ['LR', link, pxText("返回地址")], ['SP', sp, pxText("栈指针")],
      ['xPSR', 0x21000000, pxText("程序状态"), '', '[29] C = 1     [24] T = 1     [8:0] IPSR = 0'],
      ['R0', base, pxText("电流缓冲区")], ['R1', s.rawPeak, pxText("ADC 峰值")],
      ['R2', s.pwmOn ? floatBits(s.iLimit) : 1, s.pwmOn ? 'i_limit · float' : 'PWM_ENABLE'],
      ['R3', Number(s.pwmOn), pxText("PWM 使能")], ['R4', base, pxText("电流缓冲区")], ['R5', 0x40380000, '&PWM_CTRL'],
      ['R6', floatBits(s.iPeak), 'i_peak · float'], ['R7', sp],
      ['R8', 0], ['R9', 0], ['R10', 0], ['R11', 0], ['R12', codeAddress(s, 0x09d0)],
      ['MSP', sp, pxText("主栈指针")], ['PSP', 0, pxText("进程栈指针")],
      ['SPECIAL', 0, pxText("中断屏蔽与控制"), '', activeTarget.id === 'cm0plus'
        ? 'CONTROL = 0   PRIMASK = 0' : 'CONTROL = 0   FAULTMASK = 0   BASEPRI = 0   PRIMASK = 0']
    ];
  }

  function registerTable() {
    const prev = registerValues(prior);
    const fmt = reg.decimal ? String : hx;
    const rows = registerValues(current).map(([name, v, description = '', address = '', info = ''], i) => {
      if (![name, hx(v), String(v), description, address, info].join(' ').toLowerCase().includes(reg.filter.trim().toLowerCase())) return '';
      const changed = prev[i][1] !== v;
      const open = reg.expanded.has(name);
      const bits = v.toString(2).padStart(32, '0').match(/.{4}/g).join(' ');
      const text = `${channels[activeChannel]} #${current.stop} · ${name}${address ? ' @ ' + address : ''} = ${fmt(v)}${info ? ' · ' + info : ''}`;
      return `<div class="pxi-record">
        <button type="button" class="pxi-grid" data-pxi="detail:${name}" aria-expanded="${open}">
          <span>${icon(open ? 'ChevronDown' : 'ChevronRight', 13)}${name}</span>
          <b class="${reg.compare && changed ? 'pxi-delta' : ''}">${fmt(v)}</b>
          ${reg.compare ? `<span>${fmt(prev[i][1])}</span>` : ''}
          <span title="${esc(description)}">${esc(description)}</span>
        </button>${attach(text)}</div>
        ${open ? `<div class="pxi-bits"><span>${address || name} · ${reg.decimal ? hx(v) : v}</span> ${bits}${info ? '<strong>' + info + '</strong>' : ''}</div>` : ''}`;
    }).join('');
    if (!rows) return empty(pxText("没有匹配的寄存器"));
    return `<div class="pxi-regs ${reg.compare ? 'pxi-compare' : ''}">
      <div class="pxi-record pxi-sticky"><div class="pxi-grid"><span>${reg.group === 'svd' ? pxText("SVD · 模拟") : channels[activeChannel] + ' · ' + activeTarget.access}</span>
        <span>${pxText("当前 #{0}",current.stop)}</span>${reg.compare ? `<span>${prior.stop ? pxText("上次 #{0}",prior.stop) : pxText("正常基线")}</span>` : ''}<span>${pxText("说明")}</span>
      </div></div>${rows}</div>`;
  }

  function registers() {
    return `<div class="pxi-bar">
      ${tab==='peripherals'?`<span>${pxText("模拟外设")}</span>`:group('bank', pxText("寄存器组"), activeTarget.rv
        ? [['core', 'GPR'], ['csr', 'CSR'], ['svd', pxText("外设 SVD")]]
        : [['core', pxText("核心")], ['svd', pxText("外设 SVD")]], reg.group)}
      ${search(pxText("筛选寄存器"), reg.filter)}
      ${command('base', reg.decimal ? pxText("切换十六进制") : pxText("切换十进制"), reg.decimal ? 'DEC' : 'HEX')}
      ${command('compare', pxText("对比停机值"), icon('GitCompareArrows', 14) + `<span>${pxText("对比")}</span>`, reg.compare)}
      </div><div class="pxi-scroll">${registerTable()}</div>`;
  }

  // A small mapped sample inside the simulated, zero-initialized SRAM.
  function ram(s) {
    const view = new DataView(new ArrayBuffer(72));
    view.setUint16(0, s.rawPeak, true);
    view.setFloat32(4, s.iPeak, true);
    view.setFloat32(8, s.iLimit, true);
    view.setUint32(12, Number(s.fault), true);
    view.setUint32(16, Number(s.pwmFlag ?? s.pwmOn), true);
    if (activeTarget.rv) view.setUint32(20, Number(s.pwmOn), true);
    new Uint8Array(view.buffer, 32).set(new TextEncoder().encode('motor-control'));
    view.setFloat32(64, s.iPeak, true);
    view.setFloat32(68, 1.56 + 0.98 * Math.cos(0.55), true);
    return view;
  }

  function memoryGrid() {
    const w = mem.width;
    const read = (view, off) => off < 0 || off + w > view.byteLength ? 0 : view['getUint' + w * 8](off, true);
    const bytes = ram(current), prev = ram(prior);
    const count = 16 / w;
    let data = `<div class="pxi-hex-row pxi-sticky"><span>${pxText("地址 · LE")}</span>`;
    for (let x = 0; x < 16; x += w) data += `<span>+${h(x, 2)}</span>`;
    data += '<span>ASCII</span></div>';
    for (let address = mem.start; address < Math.min(mem.start + 512, end); address += 16) {
      data += `<div class="pxi-hex-row"><span>${hx(address)}</span>`;
      for (let x = 0; x < 16; x += w) {
        const addr = address + x;
        const v = read(bytes, addr - base), old = read(prev, addr - base);
        const changed = v !== old && mem.changes;
        const hint = `${hx(addr)} · ${changed ? h(old, w * 2) + ' → ' : ''}${h(v, w * 2)}`;
        data += `<button type="button" title="${hint}" data-pxi="cell:${addr}" class="${changed ? 'pxi-delta' : ''}" tabindex="${addr === mem.address ? 0 : -1}" aria-pressed="${addr === mem.address}">${h(v, w * 2)}</button>`;
      }
      let ascii = '';
      for (let x = 0; x < 16; x++) {
        const i = address + x - base;
        const b = i >= 0 && i < bytes.byteLength ? bytes.getUint8(i) : 0;
        ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : '·';
      }
      data += '<span>' + esc(ascii) + '</span></div>';
    }
    return `<div class="pxi-hex pxi-w${count}">${data}</div>`;
  }

  function memoryDetail() {
    const off = mem.address - base;
    const f = fields.find(([offset, , type]) => (offset !== 20 || activeTarget.rv) &&
      off >= offset && off < offset + (type === 'u16' ? 2 : 4));
    const view = ram(current);
    const raw = off >= 0 && off + mem.width <= view.byteLength ? view['getUint' + mem.width * 8](off, true) : 0;
    const value = '0x' + h(raw, mem.width * 2);
    let label = `u${mem.width * 8} = ${raw}`;
    if (f) {
      const [offset, name, type] = f;
      const val = type === 'float' ? view.getFloat32(offset, true).toFixed(2) + ' A' :
        type === 'u16' ? view.getUint16(offset, true) : view.getUint32(offset, true);
      label = `${name} = ${val} · ${type}`;
    }
    return `<span>${hx(mem.address)} · ${value}</span><strong>${label}</strong>${attach(`SRAM #${current.stop} · ${hx(mem.address)} ${value} · ${label}`)}`;
  }

  function memory() {
    return `<div class="pxi-bar">
      <form class="pxi-goto">${icon('Crosshair', 14)}
        <input aria-label="${pxText("跳转到 SRAM 地址或变量名")}" title="${pxText("输入 {0}–{1} 或变量名，如 i_peak",hx(low),hx(end - 1))}" value="${hx(mem.address)}" spellcheck="false">
        <button type="submit" title="${pxText("跳转")}" aria-label="${pxText("跳转")}">${icon('ArrowRight', 14)}</button></form>
      ${command('home', pxText("返回电流缓冲区"), icon('RotateCcw', 14))}
      ${group('width', pxText("内存显示位宽"), [[1, pxText("8 位")], [2, pxText("16 位")], [4, pxText("32 位")]], mem.width)}
      ${command('changes', prior.stop ? pxText("高亮相对 #{0} 的变化",prior.stop) : pxText("高亮相对正常基线的变化"), icon('GitCompareArrows', 14) + `<span>${pxText("变化")}</span>`, mem.changes)}
      </div><div class="pxi-scroll">${memoryGrid()}</div>
      <div class="pxi-bar pxi-details">${memoryDetail()}</div>`;
  }

  function logLines() {
    const rows = rtt.entries.map(({ ch, time, tag, message }) => {
      if (rtt.channel !== -1 && rtt.channel !== ch) return '';
      const text = `${time} ${channels[ch]} [${tag}] ${message}`;
      if (!text.toLowerCase().includes(rtt.filter.trim().toLowerCase())) return '';
      return `<div class="pxi-record pxi-log ${tag === 'WARN' ? 'pxi-warn' : ''}">
        ${rtt.time ? '<time>' + time + '</time>' : ''}<span class="pxi-ch${ch}">${channels[ch]}</span>
        <strong>[${tag}]</strong><span class="pxi-message">${esc(message)}</span>${attach('RTT · ' + text)}
      </div>`;
    }).join('');
    return rows || empty(rtt.entries.length ? pxText("没有匹配的日志") : pxText("本地日志已清空"));
  }

  function terminal() {
    return `<div class="pxi-bar">
      ${activeTarget.rv ? '<span>Hart 0 · CH0</span>' :
        group('channel', pxText("RTT 通道"), [[-1, pxText("全部")], [0, 'M4 · 0'], [1, 'M0+ · 1']], rtt.channel)}
      ${search(pxText("筛选 RTT"), rtt.filter)}
      ${command('time', pxText("显示时间戳"), icon('Clock', 14), rtt.time)}
      ${command('clear', pxText("清空本地日志"), icon('Trash2', 14))}
      </div><div class="pxi-scroll pxi-logs">${logLines()}</div>
      <form class="pxi-bar pxi-send">
        <select aria-label="${pxText("发送到 RTT 通道")}">${channels.map((name, i) =>
          `<option value="${i}" ${i === rtt.tx ? 'selected' : ''}>CH${i} · ${activeTarget.rv ? activeTarget.access : name + ' / AP' + (2 - i)}</option>`).join('')}</select>
        <input placeholder="${pxText("模拟发送 RTT 消息")}" aria-label="${pxText("RTT 消息")}" value="${esc(rtt.draft)}" maxlength="128" autocomplete="off">
        <button type="submit" title="${pxText("模拟发送")}" aria-label="${pxText("模拟发送")}">${icon('SendHorizontal', 14)}<span>${pxText("发送")}</span></button>
      </form>`;
  }

  function render(name, next) {
    tab = name;
    snapshot(next);
    if(name==='peripherals')reg.group='svd';
    let body;
    if (next.phase === 'offline' || activeTarget.custom) body = empty(pxText("离线查看 ELF 时没有探针数据"));
    else if (next.phase === 'detached') body = empty(pxText("已断开连接"));
    else if (name === 'rtt') body = terminal();
    else if (next.phase === 'running') body = empty(activeTarget.core + pxText(" 正在运行，暂停后可查看停机快照"));
    else body = name === 'memory' ? memory() : registers();
    return `<div class="pxi">${body}</div>`;
  }

  function redraw(reset = false) {
    const scroll = panel.querySelector('.pxi-scroll');
    const { scrollTop, scrollLeft } = scroll;
    panel.innerHTML = tab === 'memory' ? memory() : tab === 'rtt' ? terminal() : registers();
    const view = panel.querySelector('.pxi-scroll');
    if (tab === 'rtt') view.scrollTop = view.scrollHeight;
    else if (!reset) view.scrollTo(scrollLeft, scrollTop);
    if (tab === 'memory' && reset) reveal();
  }

  function reveal() {
    const selected = panel.querySelector('.pxi-hex [aria-pressed="true"]');
    selected?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function jump(addr) {
    if (!Number.isInteger(addr) || addr < low || addr >= end) {
      toast(pxText("请输入 {0} 地址 {1}–{2} 或变量名，如 i_peak",activeTarget.rv ? 'ILM' : 'SRAM',hx(low),hx(end - 1)));
      return;
    }
    if (addr % mem.width) mem.width = 1;
    mem.start = addr - addr % 16;
    mem.address = addr;
    redraw(true);
  }

  function click(e) {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.pxiEvidence) return window.attachEvidence(btn.dataset.pxiEvidence);
    if (!btn.dataset.pxi) return;
    const [id, key] = btn.dataset.pxi.split(':');
    switch (id) {
      case 'bank': reg.group = key; reg.filter = ''; break;
      case 'base': reg.decimal = !reg.decimal; break;
      case 'compare': reg.compare = !reg.compare; break;
      case 'detail':
        if (reg.expanded.has(key)) reg.expanded.delete(key);
        else reg.expanded.add(key);
        break;
      case 'width':
        mem.width = Number(key);
        mem.address -= mem.address % mem.width;
        break;
      case 'cell': {
        const active = panel.querySelector('.pxi-hex [aria-pressed="true"]');
        active.setAttribute('aria-pressed', 'false');
        active.tabIndex = -1;
        btn.tabIndex = 0;
        btn.setAttribute('aria-pressed', 'true');
        mem.address = Number(key);
        panel.querySelector('.pxi-goto input').value = hx(mem.address);
        panel.querySelector('.pxi-details').innerHTML = memoryDetail();
        return;
      }
      case 'home': return jump(base);
      case 'changes': mem.changes = !mem.changes; break;
      case 'channel':
        rtt.channel = Number(key);
        if (rtt.channel !== -1) rtt.tx = rtt.channel;
        break;
      case 'time': rtt.time = !rtt.time; break;
      case 'clear': rtt.entries.length = 0; break;
    }
    redraw(id === 'bank');
    if (id === 'width') reveal();
    if (e.detail === 0) panel.querySelector(`[data-pxi="${btn.dataset.pxi}"]`)?.focus();
  }

  function selectPwm() {
    Object.assign(reg, { group: 'svd', compare: true, filter: '' });
    reg.expanded.add('PWM_CTRL');
  }

  function moveCell(e) {
    if (!e.target.matches('.pxi-hex button')) return;
    const step = { ArrowLeft: -mem.width, ArrowRight: mem.width, ArrowUp: -16, ArrowDown: 16 }[e.key];
    if (!step) return;
    e.preventDefault();
    const address = mem.address + step;
    if (address < low || address >= end) return;
    const btn = panel.querySelector(`[data-pxi="cell:${address}"]`);
    if (!btn) jump(address);
    else btn.click();
    panel.querySelector('.pxi-hex [aria-pressed="true"]').focus();
  }

  const fieldByName = name => fields.find(([offset, key]) => (offset !== 20 || activeTarget.rv) &&
    key.toLowerCase() === name.toLowerCase().replace(/^motor\./, ''));
  function selectVariable(name) {
    const field = fieldByName(name);
    if (!field) return;
    mem.address = base + field[0];
    mem.start = base;
    mem.width = field[2] === 'u16' ? 2 : 4;
  }

  function submit(e) {
    e.preventDefault();
    const input = e.target.querySelector('input');
    const value = input.value.trim();
    if (tab === 'memory') {
      const match = fieldByName(value);
      return jump(match ? base + match[0] : /^(0x)?[\da-f]{1,8}$/i.test(value) ? parseInt(value, 16) : NaN);
    }
    if (!value) return;
    log(rtt.tx, 'TX', value);
    if (rtt.channel !== -1) rtt.channel = rtt.tx;
    rtt.filter = rtt.draft = '';
    redraw();
    panel.querySelector('.pxi-send input').focus();
    toast(pxText("已模拟发送至 CH{0} · {1}",rtt.tx,channels[rtt.tx]));
  }

  function mounted() {
    panel = document.querySelector('#panel-content .pxi');
    if (!panel) return;
    panel.onclick = click;
    panel.onsubmit = submit;
    panel.onkeydown = moveCell;
    panel.oninput = e => {
      if (e.target.hasAttribute('data-pxi-filter')) {
        (tab === 'rtt' ? rtt : reg).filter = e.target.value;
        const view = panel.querySelector('.pxi-scroll');
        view.innerHTML = tab === 'rtt' ? logLines() : registerTable();
        view.scrollTop = tab === 'rtt' ? view.scrollHeight : 0;
      } else if (e.target.matches('.pxi-send input')) rtt.draft = e.target.value;
      else if (e.target.matches('.pxi-send select')) rtt.tx = Number(e.target.value);
    };
    if (tab === 'memory') reveal();
    const logs = panel.querySelector('.pxi-logs');
    if (logs) logs.scrollTop = logs.scrollHeight;
  }
  window.inspectPanel = { render, mounted, selectVariable, selectPwm, observe: snapshot };
})();
