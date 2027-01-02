# ProbeX Debug · VS Code 原生调试插件

[English](README.md) | [简体中文](README.zh-CN.md)

**断点告诉你程序停在哪，ProbeX 还能让你看到两次停机之间发生了什么。** 在 VS Code 中，ProbeX 探针、固件与 Insight 调试引擎协同工作，支持 Cortex-M 和 RISC-V。

- **ProbeX 自有加速协议**　批量下发断点，减少主机与探针之间的往返。探针定时采样，波形时间轴依据实际采样时刻绘制。
- **无需 GDB 或 GDB Server**　内置调试运行时和 ELF/DWARF 引擎。沿用现有编译工具链，以及 VS Code 原生断点、调用栈和 Watch。
- **实时观测**　仅附加不自动停核或复位。运行中查看内存、周期采样、示波器波形和 RTT 日志。
- **独立窗口**　在硬件调试时，从示波器和 SEGGER RTT 分别点 **独立窗口**，可同时查看源码、波形和日志。点 **重新停靠** 或关闭对应窗口即可回到底部面板。切换沿用当前调试连接，不重启采集。
- **工程联动**　在 HPM SDK Explorer 选择示例、开发板和构建类型，按 F5 自动构建并调试实际生成的 ELF。独立工程继续使用自己的启动配置。
- **外设**　展开寄存器即可查看 SVD 原文、位范围和位域说明。
- **RTOS 分析**　通过 RTT 实时跟随 SystemView，也可录制或回放，用双游标选取区间，分清任务执行、就绪等待与中断抢占。停机后可沿任务栈回到源码。
- **AI 实时诊断**　在 VS Code 主 Chat 中提问，让当前模型复用调试连接，查找变量、采集波形、核对判断。ProbeX 调试记录也支持 ACP 代理。

**0.1.5** · VS Code 1.85+ · Windows x64 · Linux x64 · macOS Apple Silicon & Intel · English / 简体中文

> [使用手册](docs/USER_GUIDE.md) · [Marketplace 介绍页](MARKETPLACE.md) · [更新记录](CHANGELOG.md) · [目标适配与验证范围](docs/portability/README.md) · [ACP 协作适配器](docs/acp.md) · [主 Chat 真机验证与复现](docs/validation/main-chat/README.md)

## 在 VS Code 主 Chat 里让 AI 实测

1. 在受信任的工作区启动 ProbeX 硬件调试，加载与板上程序匹配的 ELF。保持程序运行，示波器空闲。
2. 在 VS Code 主 Chat 选择支持扩展工具的模型和模式，启用 **ProbeX · 实时测量**，输入 **`#probeXLive 这台电机现在有什么异常？`**
3. 模型可以自行搜索变量、选择通道，每次最多采集 8 路。证据不足时可以补采。打开 **输出 → ProbeX Live**，对照工具调用、逐条核验稿和最终回答。

例如，B 相电流一直为零，是电流没有通过，还是反馈卡在零？在三线制且另两相测量可信时，插件可用同一窗口的 A、C 两相反推 B 相，再与指令比较。[开发板电机仿真盲测](docs/validation/main-chat/README.md)中，两种工况的均方根误差分别约为 **3698 mA** 和 **2.23 mA**。这两个数只代表本次测量，不能当作通用诊断阈值。

工具只读，不会写入、暂停或复位目标。每次采集只覆盖一段时间。主 Chat 自行决定是否调用工具并生成最终回答，只有核验稿内的判断经过校验。提问前请确认调试数据可以发送给所选模型提供方。只看缓存可用 `#probeX`，也可在调试记录中[配置 ACP 代理](docs/acp.md)。

![源码、汇编、寄存器与内存联动](docs/marketplace/breakpoint.png)

## 从波形追到代码

- **捕获信号**　设置边沿触发，叠加参考波形，用游标测量后导出 CSV 或 VCD。支持 SEGGER RTT 收发及 SWO/ITM 录制。
- **分析调度**　筛选 SystemView 任务和中断，选取区间查看执行时间、就绪等待和抢占统计。支持识别 FreeRTOS、RT-Thread、ThreadX 和 µC/OS-III 的任务。
- **定位指令**　设置数据监视点查找变量的写入者。支持的目标在硬件断点用尽后可自动使用 Flash 软件断点。
- **切换现场**　在原生调用堆栈中选择内核和栈帧，联动 Watch、寄存器与源码汇编混排视图。用 SVD 查看外设位域。

![SystemView 任务与中断时间线及区间统计](docs/marketplace/timeline.png)

实际能力取决于目标、探针固件和下载算法。实时 SystemView 采集要求目标程序输出相应事件。分享前请核对数据和模型提供方。

## 选择 ProbeX 主题

默认跟随 VS Code。点击调试配置页的 **主题**，或按 F1 运行 **ProbeX: Theme / 界面主题**。深色有蓝灰的「深海」和偏绿的「松林」，浅色有米色的「暖纸」和冷灰的「云雾」。用上下键预览，回车保存，Esc 取消。

`probex.theme` 只改变 ProbeX 自有视图的配色。代码编辑器、原生变量树和主 Chat 沿用 VS Code 主题。高对比度模式优先。

## 快速开始

1. **安装扩展**  
   在 VS Code 扩展视图的「…」菜单中选择 **从 VSIX 安装…**，选择与当前主机平台对应的安装包。
   - **Windows**：需要为探针安装 WinUSB 驱动。
   - **Linux**：需要当前用户具备探针 USB 访问权限（如配置 `udev` 规则）。
   - **macOS**　根据 VS Code 的运行架构选择 Apple Silicon（arm64）或 Intel（x64）安装包。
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

CI 使用 `f586379` 及其递归子模块。每次 Push 和 PR 都运行 `npm test`，并在隔离的 VS Code 配置中安装本次编译的各平台 VSIX。整个过程无需探针，也不会发布。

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
