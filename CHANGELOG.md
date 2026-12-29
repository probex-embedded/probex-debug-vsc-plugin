# ProbeX Debug 0.1.1 · Release Notes / 发行说明

- **Projects · 工程** — F5 follows the selected HPM SDK Explorer sample, board and build. 切换工程后自动定位构建产物，保留自定义启动配置。
- **Connections · 连接** — Interface and clock choices follow probe and target capabilities. 按探针与目标能力选择接口和频率，扩展 ARM JTAG、APv2 及初始化脚本支持。
- **SystemView** — Live RTT capture uses a rolling memory window and follows pause/continue. 实时采集无需保存文件，停机后继续运行可接续采集。完整历史请使用录制。
- **Peripherals · 外设** — Browse vendor SVD descriptions and bitfields in Run and Debug. 展开寄存器查看原文和位域，无需读取硬件。

## ProbeX Debug 0.1.0 · Release Notes / 发行说明

**VS Code 1.85+** · Windows x64 · Linux x64 · macOS Apple Silicon (arm64) & Intel (x64) · English / 简体中文

## English

- **ProbeX acceleration** — Compatible firmware handles grouped breakpoint operations and timestamps waveform samples on the probe.
- **Native debugging without GDB** — The bundled runtime and Insight ELF/DWARF engine support Cortex-M and RISC-V. Keep native Call Stack, Watch and breakpoints alongside mixed source and disassembly.
- **Live observation** — Attach without automatic halt, reset or download. Inspect memory, plot variables, use SEGGER RTT and record SWO/ITM on supported targets.
- **RTOS analysis** — Follow task-aware steps, capture or replay SystemView events and compare task execution, ready waits and interrupts between cursors.
- **Optional AI collaboration** — Share selected stops or intervals with a VS Code model or ACP agent. Local debugging works offline.

### Installation and recovery

- Choose the VSIX matching the VS Code host architecture. Use **Install from VSIX…** or the installation guide’s `--force` command for a same-version build. Disable older preview extensions with a different ID.
- Automatic Flash breakpoints require a supported programming algorithm. After an interrupted session, keep the original ELF for recovery on the next launch. Passive attach does not repair Flash.
- ProbeX tracks owned Cortex-M FPB/DWT comparators and RISC-V triggers for recovery. Live SystemView capture requires target instrumentation. Task inspection needs matching symbols and a supported kernel layout.

## 简体中文

- **ProbeX 自有加速协议**　兼容固件批量处理断点，示波器按探针时钟记录采样时刻。
- **无需 GDB**　内置 ProbeX 运行时和 Insight ELF/DWARF 引擎，支持 Cortex-M 和 RISC-V。沿用原生调用栈、Watch 和断点，联动源码与汇编。
- **实时观测**　仅附加不自动停核、复位或下载。在支持的目标上查看内存、采样变量、使用 SEGGER RTT 和录制 SWO/ITM。
- **RTOS 分析**　支持任务感知单步、SystemView 录制与回放、双游标区间统计，区分任务执行、就绪等待和中断抢占。
- **可选 AI 协作**　把选定的停机现场或区间交给 VS Code 模型或 ACP 智能体分析。离线调试无需 AI 账号。

### 安装与恢复

- 按 VS Code 的运行架构选择 VSIX。同版本可通过“从 VSIX 安装…”或安装指南中的 `--force` 命令覆盖安装。停用使用其他扩展 ID 的旧体验版。
- Flash 软件断点依赖目标下载算法。异常退出后请保留原 ELF，供下一次下载调试恢复可确认的断点。仅附加不会修复 Flash。
- 支持按会话归属恢复 Cortex-M FPB、DWT 和 RISC-V 触发器。实时 SystemView 采集要求固件输出事件，任务查看依赖匹配的符号和内核布局。
