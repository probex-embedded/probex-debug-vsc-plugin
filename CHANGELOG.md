# ProbeX Debug 0.1.5

## English

- **PX ETH experiment (Linux x64)** — With the matching firmware, sample eight adjacent HPM5151 RAM words at 5 kHz per group while polling core status and sending RTT messages up to 63 bytes. Connection diagnostics now show the maximum interval across windows and the number outside tolerance.

- **Independent windows** — In a hardware session, choose **Open in New Window** on Oscilloscope or SEGGER RTT. Use both alongside the source editor. Choose **Dock** or close the tool window to return it to the ProbeX panel. Moving a tool reuses the session and leaves acquisition running.
- Preserve the frozen frame, reference trace, cursors, zoom, RTT draft and filters. A host without the window command keeps a separate editor tab.

## 简体中文

- **PX ETH 实验功能（Linux x64）**　配套固件支持 HPM5151 八通道连续采样（相邻变量、每秒 5,000 组），同时读取内核状态和发送最多 63 字节的 RTT 指令。连接诊断显示跨窗最大间隔和超差次数。

- **独立窗口**　在硬件调试时，从示波器和 SEGGER RTT 分别点 **独立窗口**，可同时查看源码、波形和日志。点 **重新停靠** 或关闭对应窗口即可回到底部面板。切换沿用当前调试连接，不重启采集。
- 重新停靠时保留冻结帧、参考波形、游标、缩放、RTT 草稿和筛选条件。宿主不支持移入新窗口时保留独立编辑器标签页。

# ProbeX Debug 0.1.4

## English

- Follow the VS Code theme by default or preview four independent ProbeX palettes with **ProbeX: Theme / 界面主题**. High contrast takes priority.
- Ask the model selected in VS Code Chat to measure a running target with `#probeXLive`. It can reuse the active connection, find ELF variables, capture up to eight channels per window and request more evidence. `#probeX` still reads cached data.
- Inspect verified claims in **Output → ProbeX Live**. Motor diagnostics compare commands and feedback in the same window and check speed against tachometer counts. Chat composes its own answer, so check any additional claims against the report.
- Choose a VS Code model or an ACP agent in Debug Notes. Review the provider before sharing measurements.
- Select HPM XPI Flash acceleration by bank geometry and ILM mapping.
- Open Run and Debug by default in the motor demo.
- Show HPMicro first in the device vendor picker. Other vendors keep their alphabetical order.

## 简体中文

- 默认跟随 VS Code 主题，支持独立预览及选择深海、松林、暖纸、云雾四套配色。高对比度模式优先。
- 在 VS Code 主 Chat 中使用 `#probeXLive`，让所选模型复用当前调试连接，查找 ELF 变量、自选通道、采集波形，必要时补采。每窗最多 8 路。`#probeX` 仍只读缓存。
- 在 **输出 → ProbeX Live** 查看逐条核验稿。电机诊断会对比同窗指令与反馈，并结合转速和测速计数判断停转。主 Chat 自行撰写回答，额外结论需另行核对。
- 在调试记录中选择 VS Code 模型或 ACP 代理。分享测量数据前请确认提供方。
- 根据 Flash 存储区布局和 ILM 映射选择 HPM XPI 编程加速方式。
- 电机演示工程默认打开「运行和调试」侧栏。
- 设备厂商列表将 HPMicro 置顶，其余厂商保持原有排序。

---

# ProbeX Debug 0.1.3

## English

- Follow Flash comparison, programming, verification and reset in VS Code. Unchanged sectors are skipped.
- Speed up HPM6E Flash programming and software breakpoints. The temporary loader restores the RAM it uses and verifies each rewritten sector.
- Add HPM6E8Y, GD32F503 and GD32VW553 targets. GD32VW553 support has been tested offline only.
- Fix stale stack frame queries during rapid stepping and restore attempted RAM writes if download verification fails.

## 简体中文

- 在 VS Code 中查看 Flash 比对、擦写、校验和复位进度，自动跳过内容相同的扇区。
- 加快 HPM6E 烧写和 Flash 软件断点操作。临时加载器用完后恢复 RAM，逐扇区完整校验回写内容。
- 增加 HPM6E8Y、GD32F503 和 GD32VW553 支持。GD32VW553 目前仅通过离线验证。
- 修复快速继续和单步时旧栈帧查询报错的问题。RAM 下载校验失败时，恢复已尝试写入的区域。

---

# ProbeX Debug 0.1.2

**Marketplace packaging fix** · All four platform packages now declare public visibility. The release checks verify the visibility and platform of each VSIX before upload. Debugging features and the UI are unchanged from 0.1.1.

**Marketplace 发布修复** · 四个平台的安装包均已声明公开可见。上传前逐包检查公开属性和目标平台。调试功能及界面与 0.1.1 保持一致。

---

# ProbeX Debug 0.1.1

[English](#english) · [简体中文](#简体中文)

## English

**Debug multiple cores with one probe. Keep sampling while you inspect a running system. Go from an SDK example to a debug session with F5.**

### Real-time monitoring and acceleration

- Run continuous sampling alongside SEGGER RTT, Live Watch and memory refresh on supported Cortex-M APv2 SWD and RISC-V JTAG probes. Read other RAM addresses without restarting the stream on every refresh.
- Use Memory Live Watch to follow a symbol or an address. ProbeX schedules reads between sampling frames when the firmware supports it.
- Transfer APv2 SRAM blocks and RTT data on the probe. ProbeX Ethernet offers sampling rates based on SWD clock speed and bytes per sample group.
- Measure waveforms using probe timestamps. Capture gaps stay visible, even when a segment contains only one sample.

### Multicore debugging

- Launch the primary RISC-V hart, then attach to secondary harts once the firmware starts them. Each session has its own ELF, registers, call stack, Watch context and hardware breakpoints.
- Resolve core-local memory through each hart’s system bus aliases. Watch and Memory now recognize the additional 240 KiB of AXI SRAM used by secondary-core SDK images on HPM6700 and HPM6E00 targets.

### Live SystemView timeline

- Select **ProbeX → Timeline → Live Capture** to follow task switches, interrupts and preemption without starting a recording. Capture pauses at breakpoints and resumes when the target continues.
- Navigate the overview, zoom in and place two cursors to compare task execution and ready time. Share a selected interval with an AI assistant or export the retained events as CSV.
- The live window holds up to 65,536 events. Choose **Record** from the start for full replay. The target firmware must emit SystemView events over RTT.

### Project integration

- Select a sample, board, memory mode and build type in HPM SDK Explorer. Press **F5** to build, locate the generated ELF through CMake, program and debug. Existing custom launch configurations take precedence.
- Use **Build and Restart Debugging** after editing code. Symbols and source mappings refresh automatically. Breakpoints outside the current image stay in VS Code without using hardware slots.
- Search by vendor and select a standalone chip or a board. ProbeX lists SWD, JTAG or cJTAG and clock rates supported by the probe and target.

### Cortex-M and peripherals

- Inspect and edit S0–S31 and FPSCR on cores with an accessible FPU.
- Improved APv2 and JTAG access, CMSIS-Pack initialization sequences, first connection and reset handling.
- Expand **Run and Debug → Peripherals** for bit ranges and original vendor descriptions. Browse the SVD offline and revisit the last core register snapshot after disconnecting.

### Breakpoints and recovery

- Continue with F5 when RISC-V hardware slots fill up. Locations that require hardware wait for a free slot and are retried automatically across source files.
- Recover reassigned Cortex-M FPB and DWT comparators and RISC-V triggers after an interrupted session. Keep the original ELF to restore Flash instructions outside a replacement image on the next launch. Passive attach leaves Flash untouched.
- Fixed controller-based Flash readback during partial programming and breakpoint recovery. Improved programming progress and reset ordering for RAM launches.

**Compatibility** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS Apple Silicon and Intel. ProbeX negotiates acceleration with the firmware and retains legacy capture modes. APv2 hardware-timed sampling requires SWD. The bundled runtime works with an existing ELF without HPM SDK Explorer, GDB or a separate debug server.

## 简体中文

**一支探针调试多个核。查看变量和内存时，示波器持续采样。在 SDK 中选好示例，按 F5 即可开始调试。**

### 实时观测与采集加速

- 在支持的 Cortex-M APv2 SWD 和 RISC-V JTAG 探针上，连续采样、SEGGER RTT、Live Watch 和内存刷新可同时工作。查看其他 RAM 地址时，无需每次刷新都重启采样。
- Memory Live Watch 支持按变量名或地址监视内存。固件支持时，ProbeX 会在采样帧之间调度读取。
- APv2 支持探针端批量访问 SRAM 和收发 RTT 数据。ProbeX Ethernet 根据 SWD 时钟和每组采样字节数筛选可用采样率。
- 示波器按探针时间戳测量，保留真实的采样间隙。即使间隙前只剩一个采样点，也会保留该点。

### 多核调试

- 多个 RISC-V 核共享一支探针。先启动主核调试，等固件启动副核后再附加。每个会话独立使用对应的 ELF、寄存器、调用栈、Watch 求值上下文和硬件断点。
- 按核解析本地内存的系统总线别名。补全 HPM6700 和 HPM6E00 系列 SDK 为副核分配的 240 KiB AXI SRAM，修复 Watch 和内存窗口无法读取这段地址内变量的问题。

### SystemView 实时时间线

- 打开 **ProbeX → 时间线 → 实时采集**，无需先录制，即可观察任务切换、中断和抢占。命中断点时暂停取数，继续运行后接续采集。
- 通过全局概览和缩放定位事件，用双游标比较任务执行时间与就绪等待时间。可将选定区间交给 AI 分析，或将当前保留的事件导出为 CSV。
- 实时窗口最多保留 65,536 个事件。需要完整回放时，请从一开始选择**录制**。目标固件需通过 RTT 输出 SystemView 事件。

### 工程与调试工作流

- 在 HPM SDK Explorer 中选择示例、开发板、运行模式和构建类型，按 **F5** 自动构建、通过 CMake 定位实际生成的 ELF、下载并启动调试。已有自定义启动配置时优先沿用。
- 修改源码后选择**构建并重启调试**，自动刷新符号和源码映射。当前 ELF 不包含的源文件断点仍保留在 VS Code 中，不占用硬件槽位。
- 按厂商搜索芯片或开发板，自研板可直接选芯片。根据探针和目标能力列出可用的 SWD、JTAG、cJTAG 及调试频率。

### Cortex-M 与外设调试

- 在可访问 FPU 的内核上查看和编辑 S0–S31 与 FPSCR。
- 改进 APv2、JTAG 和 CMSIS-Pack 初始化序列支持，修复部分目标首次连接和复位时的启动问题。
- 在**运行和调试 → 外设**中展开寄存器，查看位域范围和厂商原始说明。支持离线浏览 SVD，断开后可回看最后一次核寄存器快照。

### 断点调度与异常恢复

- RISC-V 硬件断点用完后仍可按 F5 继续。必须使用硬件断点的位置会等待空闲槽位，释放资源后自动跨源文件补位。
- 异常退出后可恢复重新分配的 Cortex-M FPB、DWT 和 RISC-V Trigger。切换 ELF 后，请保留原 ELF，以便下次启动时恢复新镜像未覆盖的 Flash 断点原始指令。仅附加不会改写 Flash。
- 修复局部编程和断点恢复时通过 Flash 控制器读回数据的问题，改进下载进度反馈及 RAM 调试复位顺序。

**兼容性** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS Apple Silicon 和 Intel。插件根据探针固件能力选择加速方式，旧固件沿用原有采集模式。APv2 硬件定时采样需要 SWD。已有 ELF 可直接用内置运行时调试，无需 HPM SDK Explorer、GDB 或独立调试服务器。

---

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
