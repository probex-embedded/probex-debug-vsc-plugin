# ProbeX Debug

## 0.1.0 · Public Preview

Extension ID `probex-embedded.probex-debug`. Disable the previous local preview before installation. See the user guide for migration.

First preview for Windows x64 and Linux x64. The extension includes the ProbeX runtime and Insight ELF/DWARF engine.

- Automatically launched secondary cores use per-core hardware breakpoints. Source stepping retains separate stores and control-flow boundaries on the same line.
- Launch or attach from VS Code. Navigate between source and disassembly, use native breakpoints, inspect stack frames and evaluate Watch expressions.
- Switch between supported Cortex-M cores in Call Stack and inspect faults with optional exception capture. Mixed is the default disassembly view.
- Inspect CPU registers, SVD peripherals and independent memory windows. Record RTT, periodic samples and SystemView events on supported targets.
- Inspect scheduling intervals and share selected context with a configured VS Code language model.

## 使用范围

调试器支持目录中有对应访问路径的 Cortex-M 和 RISC-V 目标。下载、Flash 断点、运行中采样和多核调试取决于目标、探针固件和编程算法。RTOS 识别依赖符号和内核布局。实时事件需要目标固件输出 SystemView 数据。旧版 VS Code 缺少活动栈帧事件时，侧栏跟随能力受限。
