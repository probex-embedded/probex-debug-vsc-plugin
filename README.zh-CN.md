# ProbeX Debug · VS Code 原生调试插件

[English](README.md) | [简体中文](README.zh-CN.md)

**在 VS Code 中使用 ProbeX 原生调试嵌入式 C / C++ 固件。**  
从源码断点一路联动到反汇编指令，实时查看 CPU 寄存器、SVD 外设、内存与 RTOS 任务现场，并支持示波器波形采样、SEGGER RTT、SWO 和 SystemView 时间线。ProbeX 调试运行时与 Insight ELF / DWARF 引擎随扩展内置，无需额外安装 GDB 服务器。

**0.1.0 公开预览版** · **VS Code 1.85+** · **简体中文 / English** · **Linux / Windows / macOS**

> [使用手册](docs/USER_GUIDE.md) · [Marketplace 介绍页](MARKETPLACE.md) · [更新记录](CHANGELOG.md) · [目标适配与验证范围](docs/portability/README.md) · [ACP 协作适配器](docs/acp.md)

![HPM5151 停在 main.c 第 75 行，右侧同步显示反汇编指令与 RISC-V 寄存器](docs/marketplace/breakpoint.png)

---

## 核心特性

- **源码与反汇编双向联动**  
  按 **F9** 设置断点（支持硬件断点、条件断点、命中次数、日志点、函数断点、数据监视点，以及硬件槽满后自动切换 Flash 软件断点）。默认提供**混排（Mixed）**视图对照源码与指令，支持 **F10 / F11** 源码单步与逐条指令单步，Watch 和源码悬停直接解析 DWARF 类型与表达式。
- **多核 SWD 调试与硬件故障捕获**  
  可在同一支探针上同时附加多个 Cortex-M 内核，在 VS Code 原生**调用堆栈**中直接切换不同核的寄存器、变量与源码。在支持的 Cortex-M 目标上启用 `"catchFaults": true`，触发异常时自动捕获并定位出错指令。
- **无侵入「仅附加」与断线重连**  
  使用**仅附加到运行中的程序**时，不下载、不复位、不自动停核。支持按需加载 ELF 符号、运行中读取内存与 RTT；USB 意外断开后重新插回原探针即可一键**按上次配置重新附加**。
- **内置实时调试仪表**  
  - **CPU 寄存器与 SVD 外设**：对照两次停机变化、展开位域与枚举值，支持加载自定义 CMSIS-SVD 文件。
  - **多窗口内存查看器**：可同时打开多个独立内存编辑器，支持 8/16/32 位整数与 Float32、大小端切换、固定基准对比及二进制/十六进制导出。
  - **示波器与周期采样**：基于探针计时的多通道变量采样，支持冻结、参考波形叠加、边沿触发、双游标测量及 CSV / VCD 导出。
  - **SEGGER RTT、SWO 与 SystemView 时间线**：实时 RTT 收发、被动 SWO / ITM 录制，以及可交互的 `.svdat` 时间线与 A/B 区间统计。
  - **RTOS 感知**：查看任务/线程、保存的栈帧、同步对象与定时器（覆盖 FreeRTOS、RT-Thread、ThreadX、µC/OS-III）。
- **本地 CMSIS-Pack 与初始化脚本**  
  在 `launch.json` 中直接指定本地 `.pack` / `.pdsc` 文件即可解析内存映射、SVD 与 FLM 下载算法，并支持 `initScript` / `postResetScript` 初始化序列，无需安装 Keil 或脚本解释器。
- **可选的 AI 协作**  
  常规调试完全本地离线运行，无需任何模型账号。需要时可将停机现场、源码片段或时间线区间通过 `#probeX` 共享给 VS Code 模型，或通过 `probex.acpCommand` 接入外部 ACP 代理。

![固定混排视图，在 sample_tick 处查看 PC 与指令单步控制](docs/marketplace/toolbar.png)

---

## 快速开始

1. **安装扩展**  
   在 VS Code 扩展视图的「…」菜单中选择 **从 VSIX 安装…**，选择与当前主机平台对应的安装包。
   - **Windows**：需要为探针安装 WinUSB 驱动。
   - **Linux**：需要当前用户具备探针 USB 访问权限（如配置 `udev` 规则）。
   - **macOS**：直接通过系统 IOKit 访问 USB（无需额外安装 `libusb`）。
2. **连接探针并打开工程**  
   将 ProbeX 探针连接到已供电的目标板，在 VS Code 中打开固件工程并信任工作区。
3. **开始调试**  
   按 **F1** 打开命令面板，运行：
   - **ProbeX: 仅附加到运行中的程序** — 不停核、不下载；ELF 可先留空，稍后按需加载符号。
   - **ProbeX: 下载并调试** — 按 ELF 的 `PT_LOAD` 段与目标内存映射写入固件并启动调试。
4. **随时切换界面语言**  
   按 **F1** 运行 **ProbeX: Language / 界面语言**（或点击状态栏的 **中 / EN**），可在「跟随 VS Code」「简体中文」「English」之间实时切换，无需重启调试会话。

![Titan Mini 同时附加 Cortex-M85 与 Cortex-M33，在调用堆栈中自由切换核](docs/marketplace/multicore.png)

---

## `launch.json` 配置示例

### 仅附加到运行中的程序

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

### 下载并调试（自动发现 ELF + 异常捕获）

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

### 本地 CMSIS-Pack 与初始化脚本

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

### 多核 SWD（`secondaryCores`）

```json
"secondaryCores": [
  {
    "coreId": "<副核 ID>",
    "elf": "build/worker.elf",
    "cmsisPack": "packs/device.pack",
    "prepareScript": "debug/prepare.txt",
    "stopScript": "debug/stop.txt"
  }
]
```

---

## 从源码构建

需要 Python 3.12+、Node.js、Rust `1.87.0`，以及同级目录下的 [`probex-host-tools`](https://github.com/probex-embedded/probex-host-tools) 仓库。

`--platform` 支持：`linux-x64`、`linux-arm64`、`win32-x64`、`win32-arm64`、`darwin-arm64`、`darwin-x64`。

```bash
# 1. 在临时目录构建支持被动附加的 probex-mcp 运行时
python3 scripts/build-passive-runtime.py --test --platform linux-x64 ../probex-host-tools

# 2. 去符号、校验并打包运行时（替换上一步输出的临时目录）
python3 scripts/bundle-runtime.py --platform linux-x64 <work_dir>

# 3. 构建被动 SWO 接收器
python3 scripts/build-swo.py linux-x64

# 4. 打包并校验 VSIX
python3 scripts/package-preview.py --platform linux-x64
python3 scripts/check-vsix.py --platform linux-x64
```

---

## 开源许可与第三方声明

- 本项目采用 [BSD-3-Clause 许可协议](LICENSE)。
- 第三方组件与内置运行时许可声明见：[THIRD_PARTY.md](THIRD_PARTY.md)、[Insight](prototype/assets/Insight-LICENSE.txt)、[Lucide](prototype/assets/Lucide-LICENSE.txt)、[JetBrains Mono](prototype/assets/JetBrains-Mono-LICENSE.txt) 以及 `native/runtime/<平台>/NOTICES.txt`。
