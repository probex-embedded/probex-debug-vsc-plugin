# ProbeX Debug

## 0.1.0

**首发平台**　Windows x64、Linux x64，桌面版 VS Code 1.85 及以上。

### 调试与观测

- 使用 VS Code 原生断点、调用堆栈和 Watch。Mixed 默认混排源码与指令，重新编译后重启调试即可刷新同一路径的 ELF。
- 根据 ELF 加载段与设备内存映射选择 RAM 或 Flash。支持的目标在硬件断点耗尽后可使用 Flash 软件断点。
- 支持多核调试、RTOS 任务查看、核寄存器、SVD 外设、内存、RTT、周期采样、示波器以及 SystemView 时间线。
- 异常退出后，下一次下载调试可根据 ELF 恢复可确认的 Flash 断点。支持按会话归属恢复 Cortex-M FPB、DWT 和 RISC-V 触发器。支持安装回执的固件可直接报告 DWT 槽位，减少读取命中标志。
- 保留被动附加模式。仅附加不会自动下载或执行 Flash 修复。

### 升级与限制

同版本体验包可用安装指南中的覆盖安装命令更新。异常退出后如需恢复 Flash 断点，请保留原 ELF。文件已替换且新镜像不覆盖旧断点时，无法保证恢复该处指令。本次只提供上述两个 x64 平台的安装包。

### Release notes

Extension ID `probex-embedded.probex-debug`. Disable the previous local preview before installation. See the user guide for migration.

First release for Windows x64 and Linux x64. The extension includes the ProbeX runtime and Insight ELF/DWARF engine.

- Automatically launched secondary cores use per-core hardware breakpoints. Source stepping retains separate stores and control-flow boundaries on the same line.
- Launch or attach from VS Code. Navigate between source and disassembly, use native breakpoints, inspect stack frames and evaluate Watch expressions.
- Switch between supported Cortex-M cores in Call Stack and inspect faults with optional exception capture. Mixed is the default disassembly view.
- Inspect CPU registers, SVD peripherals and independent memory windows. Record RTT, periodic samples and SystemView events on supported targets.
- Inspect scheduling intervals and share selected context with a configured VS Code language model.

- On a subsequent launch, the debugger uses matching ELF bytes to restore identifiable Flash traps. Keep the original ELF if the new image omits those addresses. Passive attach does not perform Flash repair.
- Recovery tracks owned Cortex-M FPB and DWT comparators and RISC-V triggers. Compatible firmware returns DWT installation receipts.

### 使用范围

调试器支持目录中有对应访问路径的 Cortex-M 和 RISC-V 目标。下载、Flash 断点、运行中采样和多核调试取决于目标、探针固件和编程算法。RTOS 识别依赖符号和内核布局。实时事件需要目标固件输出 SystemView 数据。旧版 VS Code 缺少活动栈帧事件时，侧栏跟随能力受限。
