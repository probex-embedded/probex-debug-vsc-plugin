# ProbeX Debug 0.1.1 · Release Notes / 发行说明

[English](#english) · [简体中文](#简体中文)

## English

### From project selection to F5

- **Choose a chip or a board.** Search by vendor, then pick a chip for a custom design or a board for its preset configuration. ProbeX lists compatible interfaces and clock rates for the selected probe and target.
- **Follow HPM SDK Explorer.** Select a sample, board, memory mode and build type, then press **F5**. ProbeX builds the project and finds the executable through CMake. No fixed ELF filename is required. Custom launch configurations take precedence.
- **Rebuild in place.** After editing source, choose **ProbeX → Build and Restart Debugging** to load the new ELF and refresh symbols and source mappings. Breakpoints from files outside the active image stay in VS Code without taking hardware slots on the target.

### Multicore debugging and breakpoint recovery

- **Share one probe across RISC-V cores.** Launch the primary hart, then attach to a second hart once the firmware starts it. Each session keeps its own registers, call stack, watches and hardware breakpoints. RAM launches now reset the target before loading the image so reset cannot erase newly loaded code.
- **Watch variables on secondary cores.** ProbeX now recognizes the additional 240 KiB of AXI SRAM used by secondary-core SDK images on HPM6700 and HPM6E00 targets. Attaching with the matching ELF resolves variables in that range in both Watch and Memory.
- **Keep running when hardware slots fill up.** If a RISC-V instruction requires a hardware breakpoint and no slot is free, VS Code marks it as waiting. F5 continues with the installed breakpoints. ProbeX retries waiting locations when a slot becomes available, including locations in other source files.
- **Recover after an interrupted session.** ProbeX saves breakpoint and watchpoint assignments atomically, including reassigned RISC-V triggers and Cortex-M FPB slots. On the next launch, ProbeX can restore confirmed Flash traps even when the new ELF omits those addresses. Keep the previous ELF available for this case. Attach leaves Flash untouched.

### Inspect running firmware

- **Flash readback.** On targets with a vendor Flash read API, ProbeX reads actual page contents when merging a partial download and restoring software breakpoints. This fixes programmed data appearing as `FF` and preserves neighboring data in the same sector.
- **Probe-side transfers.** On compatible probes, APv2 uses block SRAM transfers and direct RTT reads and writes over SWD or JTAG. SWD targets using APSEL can receive live RTT and SystemView data in bursts and plot samples using probe timestamps. ProbeX selects these paths from the capabilities reported by the firmware.
- **Live SystemView.** Open **ProbeX → Timeline → Live capture** to follow tasks and interrupts over RTT without choosing a file. Capture pauses at breakpoints and resumes on Continue. The rolling window holds up to 65,536 events. CSV exports the retained events. Choose **Record** before starting if you need the full session.
- **Peripheral descriptions.** Expand a register in **Run and Debug → Peripherals** to see bit ranges and vendor descriptions in their original language. Browsing the SVD works offline and does not read the device.
- **Keep your place.** Use **Alt+Left / Alt+Right** in disassembly to revisit addresses. After disconnecting, review the last CPU register snapshot. RTT can follow a uniquely named channel when its index changes.

### Continuous sampling and live reads

- On supported Cortex-M APv2 SWD and RISC-V JTAG probes, continuous sampling can share the debug port with RTT, Live Watch and memory refresh. Watching a different RAM address no longer requires restarting capture on every refresh.
- On supported APv2 probes, RTT reads and halt checks can run between sampling frames, reducing restarts at low rates. ProbeX Ethernet filters available rates by SWD clock and bytes per sample group.
- Multi-channel traces keep each memory region separate. The oscilloscope uses probe timestamps and preserves even a single sample before a gap. For a one-sample window, the panel and AI summary show **—** for the measured rate.
- Stopping or restarting a debug session now drains pending RTT data before changing channels or symbols. RISC-V sampling handles a 32-bit counter rollover and starts a fresh capture window when older firmware reaches its count limit.
- ProbeX uses the capabilities advertised by the probe. Older firmware retains its existing capture modes.

### Compatibility

- Cortex-M supports SWD and JTAG, including APv2 and CMSIS-Pack initialization sequences where supported. RISC-V supports JTAG and cJTAG. Availability depends on the probe firmware, target and wiring. APv2 hardware-timed sampling in this version requires SWD.
- Live scheduling requires firmware that emits SystemView events over RTT. HPM SDK Explorer is optional. Debugging an existing ELF uses the bundled runtime without GDB or a separate server.

## 简体中文

### 从选工程到按 F5

- **芯片和开发板分开选。** 按厂商搜索型号。自研板可以直接选芯片，使用评估板时可选对应的板级配置。调试接口和时钟列表随探针和目标能力变化。
- **跟随 HPM SDK Explorer。** 选择示例、开发板、运行模式和构建类型后按 **F5**。ProbeX 自动构建，通过 CMake 定位实际生成的 ELF，无需写死文件名。已有自定义启动配置时，优先沿用原配置。
- **修改源码后直接重启。** 选择 **ProbeX → 构建并重启调试**，加载新 ELF 并更新符号和源码映射。当前 ELF 不包含的源文件断点仍保留在 VS Code 中，不占用目标的硬件断点。

### 多核调试与断点恢复

- **多个 RISC-V 核共享一支探针。** 先启动主核调试，等固件启动副核后再附加。每个会话独立显示寄存器、调用栈和 Watch，硬件断点按核管理。RAM 调试先复位再装载，避免复位清掉刚写入的代码。
- **查看副核变量。** 补全 HPM6700 和 HPM6E00 系列 SDK 为副核分配的 240 KiB AXI SRAM。附加副核并选择对应 ELF 后，Watch 和内存窗口都能正确读取这段地址内的变量。
- **硬件断点用完后仍可按 F5 继续。** 如果某条 RISC-V 指令只能使用硬件断点，VS Code 会标明它正在等待空闲槽位，其余已安装的断点照常生效。释放槽位后，ProbeX 会自动尝试补位，包括其他源文件中等待的断点。
- **异常退出后恢复断点。** ProbeX 原子保存硬件断点和数据断点的分配记录，跟踪 RISC-V 触发器补位和 Cortex-M FPB 换槽。即使新 ELF 没有覆盖旧断点地址，下次启动调试时也能恢复可确认的 Flash 原始指令。请为这种情况保留旧 ELF。仅附加不会改写 Flash。

### 在运行中观察程序

- **Flash 读回修复。** 对提供厂商 Flash 读取接口的目标，局部下载和恢复软件断点时按页读取实际内容，修复已编程数据误显示为 `FF` 的问题，保留同一扇区内的其他数据。
- **探针端加速。** 在支持的探针上，APv2 可通过 SWD 或 JTAG 批量读写 SRAM，由探针直接收发 RTT 数据。使用 APSEL 的 SWD 目标还可分批接收探针推送的 RTT 和 SystemView 数据，示波器按探针时间戳绘图。插件根据固件上报的能力自动选择传输方式。
- **SystemView 实时时间线。** 打开 **ProbeX → 时间线 → 实时采集**，无需先选保存文件，即可通过 RTT 观察任务切换和中断。命中断点时暂停取数，继续运行后接续。滚动窗口最多保留 65,536 个事件，CSV 导出当前保留的数据。需要完整回放时，请从一开始选择**录制**。
- **外设寄存器与位域。** 在**运行和调试 → 外设**中展开寄存器，直接查看位范围和厂商原文，过滤无意义的空说明。支持离线浏览 SVD，查看说明不会触发硬件读取。
- **保留调试上下文。** 在反汇编中用 **Alt+左方向键 / Alt+右方向键** 前后跳转。断开后可回看最后一次核寄存器快照。RTT 通道编号变化时，可按唯一通道名恢复选择。

### 连续采样与实时读取

- 在支持该能力的 Cortex-M APv2 SWD 和 RISC-V JTAG 探针上，连续采样可与 RTT、实时变量和内存刷新共享调试接口。查看其他 RAM 地址时，无需在每次刷新时重启采样。
- 支持该能力的 APv2 探针可在采样帧之间读取 RTT、检查停机状态，减少低采样率下的采集重启。ProbeX Ethernet 根据 SWD 时钟和每组采样的字节数筛选可用采样率。
- 多通道波形按各自的内存区域解码。示波器按探针时间戳测量，采样间隙前即使只剩一个采样点也会保留。单点无法计算实测速率，面板和 AI 摘要均显示 **—**。
- 停止或重启调试、切换通道或符号前，插件会先接收已读出的 RTT 数据。RISC-V 连续采样支持跨越 32 位计数边界，旧固件达到计数上限时会开启新的采样窗口。
- 插件根据探针报告的能力选择采集方式，旧固件沿用原有采集模式。

### 兼容性说明

- Cortex-M 支持 SWD 和 JTAG，在兼容目标上可使用 APv2 和 CMSIS-Pack 初始化序列。RISC-V 支持 JTAG 和 cJTAG。实际可用功能取决于探针固件、芯片和接线。本版 APv2 硬件定时采样需要 SWD。
- 实时任务时间线需要目标固件通过 RTT 输出 SystemView 事件。HPM SDK Explorer 为可选联动，已有 ELF 可直接使用插件内置运行时调试，无需 GDB 或独立服务器。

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
