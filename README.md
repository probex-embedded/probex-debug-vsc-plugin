# ProbeX Debug for VS Code

[English](README.md) | [简体中文](README.zh-CN.md)

**Debug embedded C and C++ firmware natively in VS Code with ProbeX.**  
Follow a breakpoint from source to disassembly, inspect CPU registers, SVD peripherals, memory, and RTOS state, and capture live oscilloscope waveforms, SEGGER RTT, SWO, and SystemView timelines. The ProbeX runtime and Insight ELF/DWARF engine ship with the extension—no external GDB server required.

**0.1.0 Public Preview** · **VS Code 1.85+** · **English & 简体中文** · **Linux / Windows / macOS**

> [User Guide](docs/USER_GUIDE.md) · [Marketplace Overview](MARKETPLACE.md) · [Changelog](CHANGELOG.md) · [Target Support & Portability](docs/portability/README.md) · [ACP Integration](docs/acp.md)

![HPM5151 stopped at main.c line 75 with linked disassembly and RISC-V registers](docs/marketplace/breakpoint.png)

---

## Highlights

- **Source-to-Instruction Debugging**  
  Press **F9** to set breakpoints (hardware, conditional, hit-count, logpoints, function, data watchpoints, and automatic Flash software breakpoints when hardware slots fill up). View side-by-side **Mixed** source and disassembly, step by line (**F10** / **F11**) or by single instruction, and evaluate DWARF expressions in Watch and hover popups.
- **Multi-Core SWD & Hardware Fault Catching**  
  Attach to multiple Cortex-M cores on the same probe and switch contexts directly from VS Code's **Call Stack**. Enable `"catchFaults": true` on supported Cortex-M targets to catch HardFaults, inspect exception status registers, and jump to the faulting instruction.
- **Non-Intrusive Attach & Reattach**  
  Use **Attach to Running Target** to connect without flashing, resetting, or halting the CPU. Load ELF symbols on demand, read memory and RTT live on supported targets, and recover from USB disconnects with **Reattach to Last Target**.
- **Built-In Live Instruments**  
  - **CPU Registers & SVD Peripherals**: Compare changes between stops, inspect bitfields and enums, and load custom CMSIS-SVD files.
  - **Multiple Memory Views**: Open independent memory editors with 8/16/32-bit integer and Float32 views, endianness toggle, baseline diffing, and binary/hex export.
  - **Oscilloscope & Periodic Sampling**: Probe-timed multi-channel variable sampling with freeze, reference overlay, edge trigger, cursors, and CSV/VCD export.
  - **SEGGER RTT, SWO & SystemView Timeline**: Live RTT consoles, passive SWO/ITM recording, and interactive `.svdat` timeline analysis with A/B interval measurements.
  - **RTOS Awareness**: Inspect tasks/threads, saved stack frames, sync objects, and timers (FreeRTOS, RT-Thread, ThreadX, µC/OS-III).
- **Local CMSIS-Pack & Init Scripts**  
  Point `launch.json` at a local `.pack` / `.pdsc` file for memory maps, SVD, and FLM flash loaders, with optional `initScript` and `postResetScript` sequences—no Keil or external script runtime required.
- **Optional AI Collaboration**  
  Standard debugging works completely offline without any AI account. Optionally share selected stops, source snippets, or timeline intervals with VS Code language models (`#probeX`) or an external ACP agent (`probex.acpCommand`).

![Pinned Mixed view at sample_tick with PC and Step controls](docs/marketplace/toolbar.png)

---

## Quick Start

1. **Install the Extension**  
   Install the VSIX matching your host platform via **Extensions → `...` → Install from VSIX…**.
   - **Windows**: Requires WinUSB driver for the probe.
   - **Linux**: Requires USB access permissions (e.g. `udev` rules) for the probe.
   - **macOS**: Uses native IOKit via `nusb` (no `libusb` required).
2. **Connect & Open Project**  
   Connect your ProbeX probe to a powered target board, open your firmware project in VS Code, and trust the workspace.
3. **Start Debugging**  
   Press **F1** and run:
   - **ProbeX: Attach to Running Target** — connect without halting or flashing; ELF is optional and can be loaded later.
   - **ProbeX: Program and Debug** — program the target according to the ELF `PT_LOAD` segments and target memory map, then start debugging.
4. **Switch UI Language Anytime**  
   Run **ProbeX: Language / 界面语言** (or click **中 / EN** in the status bar) to switch between **Follow VS Code**, **English**, and **简体中文** without restarting the session.

![Titan Mini with Cortex-M33 selected and both cores in Call Stack](docs/marketplace/multicore.png)

---

## `launch.json` Examples

### Attach to a Running Target

```json
{
  "type": "probex",
  "request": "attach",
  "name": "ProbeX · Attach",
  "hardware": true,
  "probe": "PXOB-XXXXXXXX",
  "board": "hpm6750evk2",
  "hart": 1,
  "elf": "${workspaceFolder}/build/output/demo.elf"
}
```

### Program and Debug with Auto ELF & Fault Catching

```json
{
  "type": "probex",
  "request": "launch",
  "name": "ProbeX · Launch",
  "hardware": true,
  "probe": "PXLITE-XXXXXXXX",
  "board": "stmicroelectronics:nucleo-f411re",
  "elf": "auto",
  "stopAt": "main",
  "catchFaults": true,
  "sourceFileMap": {
    "/build/project": "${workspaceFolder}"
  }
}
```

### Local CMSIS-Pack & Init Scripts

```json
{
  "type": "probex",
  "request": "launch",
  "name": "ProbeX · CMSIS-Pack",
  "hardware": true,
  "probe": "PXLITE-XXXXXXXX",
  "cmsisPack": "${workspaceFolder}/packs/Vendor.Device_DFP.pack",
  "device": "DeviceName",
  "elf": "${workspaceFolder}/build/app.elf",
  "initScript": "debug/before-download.txt",
  "postResetScript": "debug/after-reset.txt"
}
```

### Multi-Core SWD (`secondaryCores`)

```json
"secondaryCores": [
  {
    "coreId": "<secondary-core-id>",
    "elf": "build/worker.elf",
    "cmsisPack": "packs/device.pack",
    "prepareScript": "debug/prepare.txt",
    "stopScript": "debug/stop.txt"
  }
]
```

---

## Building from Source

Requires Python 3.12+, Node.js, Rust `1.87.0`, and a sibling checkout of [`probex-host-tools`](https://github.com/probex-embedded/probex-host-tools).

Supported `--platform` values: `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`, `darwin-arm64`, `darwin-x64`.

```bash
# 1. Build the passive-attach probex-mcp runtime in an isolated temp workspace
python3 scripts/build-passive-runtime.py --test --platform linux-x64 ../probex-host-tools

# 2. Strip, verify, and bundle the runtime (use the workspace path printed above)
python3 scripts/bundle-runtime.py --platform linux-x64 <work_dir>

# 3. Build the passive SWO receiver
python3 scripts/build-swo.py linux-x64

# 4. Package and verify the VSIX
python3 scripts/package-preview.py --platform linux-x64
python3 scripts/check-vsix.py --platform linux-x64
```

---

## License & Third-Party Notices

- Licensed under the [BSD-3-Clause License](LICENSE).
- Third-party notices and bundled runtime licenses: [THIRD_PARTY.md](THIRD_PARTY.md), [Insight](prototype/assets/Insight-LICENSE.txt), [Lucide](prototype/assets/Lucide-LICENSE.txt), [JetBrains Mono](prototype/assets/JetBrains-Mono-LICENSE.txt), and `native/runtime/<platform>/NOTICES.txt`.
