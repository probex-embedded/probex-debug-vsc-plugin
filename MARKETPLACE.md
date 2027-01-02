# ProbeX Debug for VS Code

**One probe, multiple cores. Watch a running system while the oscilloscope keeps sampling.**

Debug Cortex-M and RISC-V with native VS Code breakpoints, Call Stack and Watch. A single VSIX includes the ProbeX runtime, SWO receiver and Insight ELF/DWARF engine. Keep your toolchain. No GDB or separate debug server required.

## AI live diagnostics in VS Code Chat

**`#probeXLive What is wrong with this motor right now?`**

Start a ProbeX hardware session in a trusted workspace with a matching ELF. Keep the program running and the scope idle. Choose a model and mode that support extension tools in VS Code Chat. The model can use the existing connection to find variables, capture up to eight channels at once and collect more evidence.

If a phase reads zero, ProbeX can compare its command with current reconstructed from the other two phases in the same capture. Check **Output → ProbeX Live** for the verified report. Chat writes the final answer independently. Only reported checks are verified.

The tool is read-only. Check that you can share the data with the selected provider. Use `#probeX` for cached data. [Debug Notes also supports ACP](docs/acp.md).

## Highlights

- **Choose a panel theme.** Follow VS Code or preview Dusk, Pine, Paper and Mist with **ProbeX: Theme / 界面主题**.

- **Debug multiple RISC-V cores.** Launch the primary hart and attach to a secondary hart on the same probe. Switch between independent ELF files, registers, call stacks and Watch values.
- **Independent windows** — In a hardware session, choose **Open in New Window** on Oscilloscope or SEGGER RTT. Use both alongside the source editor. Choose **Dock** or close the tool window to return it to the ProbeX panel. Moving a tool reuses the session and leaves acquisition running.
- **Keep sampling while you inspect memory.** The ProbeX acceleration protocol schedules RTT, Live Watch and memory reads between sampling frames on supported probes. Probe timestamps keep waveform measurements independent of UI refresh.
- **Go from sample to F5.** Choose an example, board and build mode in HPM SDK Explorer. ProbeX builds, finds the ELF and starts debugging. After an edit, use **Build and Restart Debugging**.
- **Follow the RTOS live.** Open **ProbeX → Timeline** to see task switches, preemption and interrupts as they happen. Zoom in and measure a scheduling delay with two cursors.
- **Inspect the hardware.** Edit Cortex-M FPU registers, browse SVD bit fields with vendor descriptions and select interfaces and clocks supported by the probe and target.

**Target support** · 16,034 devices · 547 boards · CMSIS-Pack and SVD · Stack unwinding for FreeRTOS, RT-Thread, ThreadX and µC/OS-III

## From a breakpoint to the instruction

- Step through mixed source and disassembly. Inspect register changes, peripheral fields and memory side by side.
- Use automatic Flash breakpoints on supported targets. RISC-V breakpoints waiting for hardware are retried when a slot becomes free.
- Attach without an automatic halt, reset or download. Plot live variables, compare memory and capture SEGGER RTT or SWO/ITM.

![HPM5151 RV32IMAC: C source, mixed disassembly, register deltas, live memory, and SVD bitfields](docs/marketplace/breakpoint.png)

## Measure what happened between two events

- Compare task execution, ready time and interrupt activity. Record and replay SystemView traces or export events to CSV.
- Share a selected stop or timeline interval with a VS Code model or ACP agent. AI is optional. Local debugging works offline.

![SystemView RTOS timeline with A/B dual cursors and per-task execution, ready-wait, and preemption stats](docs/marketplace/timeline.png)

## Switch cores without switching tools

Use one probe for supported multicore Cortex-M and RISC-V targets. Select a stack frame to follow its source, registers and variables.

![Single-probe Cortex-M85 and Cortex-M33 sessions in Call Stack with synchronized Watch and disassembly](docs/marketplace/multicore.png)

## Trace Cortex-M faults back to source

Enable `catchFaults` to decode HFSR and CFSR flags and unwind the exception frame to the faulting instruction.

![Cortex-M85 HardFault decoded with HFSR/CFSR flags and automatic stack unwind to the faulting instruction](docs/marketplace/hardfault.png)

**0.1.5** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS arm64 & x64 · English / 简体中文 · [BSD-3-Clause](LICENSE)

[github.com/probex-embedded](https://github.com/probex-embedded) · [Extension Repo](https://github.com/probex-embedded/probex-debug-vsc-plugin) · [probex-host-tools](https://github.com/probex-embedded/probex-host-tools) · [User Guide](docs/USER_GUIDE.md) · [Target Matrix](docs/portability/README.md) · [ACP Spec](docs/acp.md) · [Changelog](CHANGELOG.md) · [Notices](THIRD_PARTY.md)

Acceleration depends on probe firmware and target support. APv2 hardware-timed sampling requires SWD. Live SystemView requires target events over RTT.

---

## 简体中文

**一支探针调试多个核。示波器持续采样时，也能查看变量、内存和 RTT 日志。**

在 VS Code 原生断点、调用栈和 Watch 中调试 Cortex-M 与 RISC-V。单个 VSIX 内置 ProbeX 运行时、SWO 接收器和 Insight ELF/DWARF 引擎。沿用现有工具链，无需 GDB 或独立调试服务器。

### 在 VS Code 主 Chat 里实时诊断

**`#probeXLive 这台电机现在有什么异常？`**

在受信任的工作区启动 ProbeX 硬件调试，加载匹配的 ELF，保持程序运行、示波器空闲。在 VS Code 主 Chat 中选择支持扩展工具的模型和模式。模型可以复用现有连接自主查找变量、选择通道、采集波形，证据不足时再补采。每次最多采集 8 路。

例如，某相电流读数为零时，在三线制且另两相可信的前提下，插件可以反推该相电流，与同窗指令比较，帮助区分通路缺相和反馈卡零。打开 **输出 → ProbeX Live** 查看核验稿。主 Chat 自行生成回答，只有核验稿中的判断经过校验。

工具只读。请先确认数据可发送给所选模型提供方。使用 `#probeX` 可只读缓存，[调试记录也支持 ACP](docs/acp.md)。

### 功能亮点

- **独立配色。** 默认跟随 VS Code，也可在调试配置页点击 **主题**，预览深海、松林、暖纸和云雾。

- **多核共用一支探针。** 启动 RISC-V 主核后附加副核。切换内核时，ELF、寄存器、调用栈和 Watch 跟随当前会话。
- **独立窗口**　在硬件调试时，从示波器和 SEGGER RTT 分别点 **独立窗口**，可同时查看源码、波形和日志。点 **重新停靠** 或关闭对应窗口即可回到底部面板。切换沿用当前调试连接，不重启采集。
- **查看内存时保持连续采样。** 在支持的探针上，ProbeX 自有加速协议在采样帧之间调度 RTT、Live Watch 和内存读取。波形测量使用探针时间戳，不受界面刷新速度影响。
- **选好示例，按 F5 调试。** 在 HPM SDK Explorer 中切换示例、开发板和构建模式，ProbeX 自动构建、定位 ELF 并下载调试。修改源码后可直接**构建并重启调试**。
- **实时观察 RTOS 调度。** 打开 **ProbeX → 时间线**，查看任务切换、抢占和中断。放大感兴趣的区间，用双游标测量调度延迟。
- **直接查看硬件细节。** 编辑 Cortex-M 浮点寄存器，查看 SVD 位域和厂商原文。调试接口和频率随探针与目标能力变化。

**目标支持** · 16,034 款器件 · 547 款开发板 · CMSIS-Pack 和 SVD · 支持 FreeRTOS、RT-Thread、ThreadX 和 µC/OS-III 栈回溯

### 从源码断点到运行现场

- **源码与汇编联动。** 在混合视图中逐条定位指令，对照寄存器变化、外设位域和内存。启用 `catchFaults` 可从 Cortex-M 异常现场追溯故障指令。
- **自动调度断点。** 在支持的目标上自动使用 Flash 软件断点。RISC-V 硬件槽位释放后，等待中的断点自动补位。
- **运行中附加。** 仅附加不自动停核、复位或下载。支持示波器、内存对比、SEGGER RTT 和 SWO/ITM。
- **分析调度延迟。** 对比任务执行、就绪等待和中断活动，支持 SystemView 录制、回放和 CSV 导出。
- **按需与 AI 协作。** 将选定的停机现场或时间线区间交给 VS Code 模型或 ACP 智能体分析。本地调试可完全离线使用。

**0.1.5** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS arm64 与 x64 · 中英文免重启切换 · [BSD-3-Clause](LICENSE)

[github.com/probex-embedded](https://github.com/probex-embedded) · [扩展仓库](https://github.com/probex-embedded/probex-debug-vsc-plugin) · [probex-host-tools](https://github.com/probex-embedded/probex-host-tools) · [使用指南](docs/USER_GUIDE.md) · [目标适配矩阵](docs/portability/README.md) · [ACP 规范](docs/acp.md) · [更新记录](CHANGELOG.md) · [第三方声明](THIRD_PARTY.md)

加速能力取决于探针固件和目标支持情况。APv2 硬件定时采样需要 SWD，SystemView 实时时间线需要目标固件通过 RTT 输出事件。
