# ProbeX Debug for VS Code

**Native Cortex-M & RISC-V debugging with probe-timed live analysis — zero GDB, zero server setup.**  
Built by [**ProbeX Embedded**](https://github.com/probex-embedded) on [`probex-host-tools`](https://github.com/probex-embedded/probex-host-tools) and the Insight ELF/DWARF engine.

- **No GDB / GDB Server** — Bundled native runtime, SWO receiver, and ELF/DWARF engine; keep your compiler and native VS Code debug controls.
- **ProbeX Acceleration Protocol** — Batched breakpoint ops cut host round trips; **probe hardware clock** timestamps every waveform sample with zero UI jitter.
- **Live Observability** — Passive attach (no halt, reset, or flash), edge-triggered oscilloscope (CSV/VCD), memory diff, **SEGGER RTT**, and **SWO/ITM**.
- **RTOS, Multi-Core & HardFaults** — Live **SystemView** over RTT with A/B interval metrics, **FreeRTOS / RT-Thread / ThreadX / µC/OS-III** stack unwinding, single-SWD heterogeneous multi-core (e.g., M85 + M33), and `catchFaults` (`HFSR`/`CFSR`) auto-unwind.
- **Scale & Controlled AI** — **16,034 devices · 547 boards**, CMSIS-Pack & SVD, automatic Flash SW breakpoints, and optional read-only AI context export (VS Code LM / **ACP v1**, 100% offline-capable).

![HPM5151 RV32IMAC: C source, mixed disassembly, register deltas, live memory, and SVD bitfields](docs/marketplace/breakpoint.png)

![SystemView RTOS timeline with A/B dual cursors and per-task execution, ready-wait, and preemption stats](docs/marketplace/timeline.png)

![Single-probe Cortex-M85 and Cortex-M33 sessions in Call Stack with synchronized Watch and disassembly](docs/marketplace/multicore.png)

![Cortex-M85 HardFault decoded with HFSR/CFSR flags and automatic stack unwind to the faulting instruction](docs/marketplace/hardfault.png)

**`0.1.1`** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS arm64 & x64 · English / 简体中文 · [BSD-3-Clause](LICENSE)<br>
[github.com/probex-embedded](https://github.com/probex-embedded) · [Extension Repo](https://github.com/probex-embedded/probex-debug-vsc-plugin) · [probex-host-tools](https://github.com/probex-embedded/probex-host-tools) · [User Guide](docs/USER_GUIDE.md) · [Target Matrix](docs/portability/README.md) · [ACP Spec](docs/acp.md) · [Changelog](CHANGELOG.md) · [Notices](THIRD_PARTY.md)

---

## 简体中文

**面向 Cortex-M 与 RISC-V 的原生硬件调试与实时分析环境——零 GDB，开箱即用。**  
由 [**ProbeX Embedded**](https://github.com/probex-embedded) 基于 [`probex-host-tools`](https://github.com/probex-embedded/probex-host-tools) 与 Insight ELF/DWARF 引擎构建。

- **零 GDB / GDB Server** — 单 VSIX 内置调试运行时、SWO 接收器与 ELF/DWARF 引擎，无缝沿用现有工具链与原生调用栈、断点、Watch。
- **ProbeX 加速协议** — 批量下发断点压缩往返延迟；**探针硬件时钟**打标波形采样时刻，彻底消除主机刷新抖动。
- **非侵入实时观测** — 被动附加（不停核、不复位、不擦 Flash），内置边沿触发示波器（CSV/VCD 导出）、内存差异高亮、**SEGGER RTT** 与 **SWO/ITM**。
- **RTOS、多核与故障穿透** — **SystemView** 实时时间线与 A/B 双游标区间统计，**FreeRTOS / RT-Thread / ThreadX / µC/OS-III** 栈回溯，单探针异构多核（如 M85 + M33），以及 `catchFaults`（`HFSR`/`CFSR`）自动穿透定位源码。
- **开放生态与受控 AI** — 内置 **16,034 器件 · 547 开发板**，支持 CMSIS-Pack、SVD 与 Flash 软件断点；支持将停机现场/时间线区间以只读方式接入 VS Code 模型或 **ACP v1** 智能体（常规调试 100% 离线）。

**`0.1.1`** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS arm64 & x64 · 中/英免重启切换 · [BSD-3-Clause](LICENSE)<br>
[github.com/probex-embedded](https://github.com/probex-embedded) · [扩展仓库](https://github.com/probex-embedded/probex-debug-vsc-plugin) · [probex-host-tools](https://github.com/probex-embedded/probex-host-tools) · [使用指南](docs/USER_GUIDE.md) · [目标适配矩阵](docs/portability/README.md) · [ACP 规范](docs/acp.md) · [更新记录](CHANGELOG.md) · [第三方声明](THIRD_PARTY.md)

*Capabilities vary by target silicon, probe firmware, programming algorithm, and firmware instrumentation.*
