# ProbeX Debug for VS Code

[English](README.md) | [简体中文](README.zh-CN.md)

**See what happens between breakpoints.** ProbeX probes and the Insight debug engine bring live signals, RTOS scheduling and source-level debugging to VS Code for **Cortex-M and RISC-V**.

- **ProbeX acceleration protocol** — Batch breakpoint operations and let the probe time each sample. Fewer host round trips, with waveform timestamps independent of editor refreshes.
- **No GDB or GDB server** — The ProbeX runtime and Insight ELF/DWARF engine are built in. Keep your compiler, build system and native VS Code debug controls.
- **Live observation** — Attach without automatically halting or resetting the target. Plot variables, compare memory and follow RTT logs while firmware runs.
- **Project integration** — With HPM SDK Explorer, select a sample, board and build type, then press F5. ProbeX finds the built ELF. Standalone projects keep their own launch configuration.
- **RTOS analysis** — Follow live SystemView over RTT without saving a recording. See when tasks ran, how long they waited and where interrupts took over. Follow a stopped task into its call stack and source.
- **AI collaboration** — Share a selected stop or timeline interval with a VS Code language model or an ACP agent. The model gets structured data alongside the summary you can read.

**0.1.3** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS Apple Silicon & Intel · English / 简体中文

> [User Guide](docs/USER_GUIDE.md) · [Marketplace Overview](MARKETPLACE.md) · [Changelog](CHANGELOG.md) · [Target Support & Portability](docs/portability/README.md) · [ACP Integration](docs/acp.md) · [Main Chat hardware validation (中文)](docs/validation/main-chat/README.md)

![Source, disassembly, registers and memory at one stop](docs/marketplace/breakpoint.png)

## From a signal to the code behind it

- **Capture** — Trigger on an edge, overlay a reference waveform, measure with cursors and export CSV or VCD. Use SEGGER RTT or record SWO/ITM traffic.
- **Analyze** — Filter SystemView tasks and interrupts. Compare execution time, ready waits and preemptions within an interval. Task inspection supports FreeRTOS, RT-Thread, ThreadX and µC/OS-III.
- **Locate** — Set a data watchpoint to find a writer. On supported targets, Flash software breakpoints take over when hardware slots fill up.
- **Switch contexts** — Select a core and stack frame in Call Stack to follow Watch, registers and mixed source/disassembly. Expand peripheral registers to read SVD descriptions and bitfields in the vendor’s original language.

![SystemView task and interrupt tracks with interval statistics](docs/marketplace/timeline.png)

Capabilities depend on the target, probe firmware and programming algorithm. Live SystemView capture requires instrumentation. Review data and provider before sharing.

## Quick Start

1. **Install the Extension**  
   Install the VSIX matching your host platform via **Extensions → `...` → Install from VSIX…**.
   - **Windows**: Requires WinUSB driver for the probe.
   - **Linux**: Requires USB access permissions (e.g. `udev` rules) for the probe.
   - **macOS** — Match the VS Code process architecture, Apple Silicon (arm64) or Intel (x64).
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

CI uses commit `f586379` with its recursive submodules. Push and PR checks run `npm test` and install each newly built VSIX in an isolated VS Code profile. They require no probe and publish nothing.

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
