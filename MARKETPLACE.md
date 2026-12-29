# ProbeX Debug

**See what happens between breakpoints.** ProbeX probes and the Insight debug engine bring live signals, RTOS scheduling and source-level debugging to VS Code for **Cortex-M and RISC-V**.

- **ProbeX acceleration protocol** — Batch breakpoint operations and let the probe time each sample. Fewer host round trips, with waveform timestamps independent of editor refreshes.
- **No GDB or GDB server** — The ProbeX runtime and Insight ELF/DWARF engine are built in. Keep your compiler, build system and native VS Code debug controls.
- **Live observation** — Attach without automatically halting or resetting the target. Plot variables, compare memory and follow RTT logs while firmware runs.
- **RTOS analysis** — See when tasks ran, how long they waited and where interrupts took over. Follow a stopped task into its call stack and source.
- **AI collaboration** — Share a selected stop or timeline interval with a VS Code language model or an ACP agent. The model gets structured data alongside the summary you can read.

![VS Code showing synchronized C source, RISC-V instructions, core registers and memory](docs/marketplace/breakpoint.png)

## From a signal to the code behind it

- **Capture** — Trigger the oscilloscope on an edge, compare a reference trace or export CSV/VCD. Record SEGGER RTT and SWO/ITM output on supported hardware.
- **Measure** — Record or replay SystemView events. Filter by task or interrupt and use two cursors to compare execution time, ready waits and preemptions.
- **Investigate** — Ask “Which task waited longest in this interval?” or inspect the evidence yourself. AI is optional. Local debugging works offline.

![SystemView timeline with task and interrupt tracks, two cursors and interval statistics](docs/marketplace/timeline.png)

## Stay in your VS Code workflow

- **Program or attach** — ELF load segments and the device memory map guide RAM and Flash downloads. Add board support with CMSIS-Pack, SVD files and initialization scripts.
- **Break and step** — Use data watchpoints, task-aware stepping and automatic Flash software breakpoints when hardware slots fill up on supported targets.
- **Switch cores** — Select a session in Call Stack. Follow its Watch values, registers and mixed source/disassembly view.

![Two Cortex-M cores in Call Stack with Watch and disassembly following the selected core](docs/marketplace/multicore.png)

## 中文速览

**断点告诉你程序停在哪，ProbeX 还能让你看到两次停机之间发生了什么。** 在 VS Code 中，ProbeX 探针、固件与 Insight 调试引擎协同工作，支持 Cortex-M 和 RISC-V。

- **ProbeX 自有加速协议**　批量下发断点，减少主机与探针之间的往返。探针定时采样，波形时间轴依据实际采样时刻绘制。
- **无需 GDB 或 GDB Server**　内置调试运行时和 ELF/DWARF 引擎。沿用现有编译工具链，以及 VS Code 原生断点、调用栈和 Watch。
- **实时观测**　仅附加不自动停核或复位。运行中查看内存、周期采样、示波器波形和 RTT 日志。
- **RTOS 分析**　录制或回放 SystemView，用双游标选取区间，分清任务执行、就绪等待与中断抢占。停机后可沿任务栈回到源码。
- **AI 协作**　选中停机现场或时间区间，把可读摘要和结构化数据交给 VS Code 模型或 ACP 智能体。离线调试无需 AI 账号。

## Compatibility

**0.1.0** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS Apple Silicon & Intel · English / 简体中文

Features vary by target, probe firmware and programming algorithm. Live SystemView capture requires instrumented firmware. Review selected data before sharing it with a model provider.

[User guide / 使用手册](docs/USER_GUIDE.md) · [Release notes](CHANGELOG.md) · [BSD-3-Clause](LICENSE) · [Third-party notices](THIRD_PARTY.md)
