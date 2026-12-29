# ProbeX Debug 0.1.0 · 使用指南 / User guide

## 安装 / Installation

使用桌面版 VS Code 1.85 或更新版本。按运行扩展的主机选择安装包，与目标芯片的架构无关。

| 主机 / Host | VSIX | 选择与准备 / Requirements |
| --- | --- | --- |
| Windows x64 | `probex-debug-0.1.0-win32-x64.vsix` | WinUSB |
| Linux x64 | `probex-debug-0.1.0-linux-x64.vsix` | 当前用户需有探针访问权限 / USB device permissions |
| macOS Apple Silicon | `probex-debug-0.1.0-darwin-arm64.vsix` | VS Code arm64 |
| macOS Intel | `probex-debug-0.1.0-darwin-x64.vsix` | VS Code x64 |

在 Mac 上运行 `code --version` 查看最后一行架构。若 Apple Silicon 上运行的是 Rosetta 下的 Intel 版 VS Code，请选择 x64。没有安装 code 命令时，可在“关于 Visual Studio Code”中查看架构，直接用菜单安装。

On Mac, check the last line of `code --version` or open **About Visual Studio Code**. Choose x64 for Intel VS Code running under Rosetta, even on Apple Silicon.

1. 先结束已有调试会话。如果已安装旧 ID 的版本，请先按下方升级说明停用它。按 Ctrl+Shift+X（macOS 使用 ⇧⌘X），在扩展视图的「…」菜单选择「从 VSIX 安装…」，打开对应文件。按 VS Code 提示重新加载窗口。
2. 如果已经装过同版本体验包，在安装包目录运行下方对应命令覆盖安装。若未配置 code 命令，可使用上面的菜单。
3. 在扩展视图搜索 `@id:ProbeXEmbedded.probex-debug`，确认已启用且版本为 0.1.0。打开工程，按 F1 搜索 ProbeX。只想浏览源码时可以离线打开 ELF，无需连接开发板。

Use VS Code desktop 1.85 or newer. End active debug sessions, then open **Extensions → … → Install from VSIX…**. Select the file for your host and reload if prompted. To replace a build with the same version, run the matching command from the download folder.

**Windows x64**

```powershell
code --install-extension .\probex-debug-0.1.0-win32-x64.vsix --force
```

**Linux x64**

```sh
code --install-extension ./probex-debug-0.1.0-linux-x64.vsix --force
```

**macOS Apple Silicon (arm64)**

```sh
code --install-extension ./probex-debug-0.1.0-darwin-arm64.vsix --force
```

**macOS Intel (x64)**

```sh
code --install-extension ./probex-debug-0.1.0-darwin-x64.vsix --force
```

安装包已包含 ProbeX 调试运行时、SWO 接收程序和 Insight ELF/DWARF 引擎。无需另装 GDB、GDB Server、ProbeX Insight 或 Node.js。编译工程仍需工程自己的工具链。

The debug runtime, SWO receiver and Insight symbol engine are bundled. Open your project and run **ProbeX: Configure Probe, Device and ELF**. Attach leaves a running target undisturbed on connection. Launch can overwrite target memory and Flash. Build your firmware separately with its project toolchain.

## 从体验版升级 / Upgrading

扩展 ID 为 `ProbeXEmbedded.probex-debug`。VS Code 将旧包 `probex-embedded.probex-debug` 和正式包视为两个扩展。安装前请停用旧包及早期的 probex-preview 或 probex-debug-preview，避免两个调试器同时注册。保留项目里的 .vscode/launch.json、type 为 probex 的真机配置和 probex.* 设置。旧扩展的私有工作区记录不会自动迁移。若使用记住的连接，请重新选择一次探针和 ELF。旧模拟工程的 profile 不适用于正式包。

VS Code treats `ProbeXEmbedded.probex-debug` as a new extension. Disable `probex-embedded.probex-debug` and any earlier preview before installing. Project launch configurations and settings remain usable. Select the probe and ELF again if they were stored only in the previous extension.

## 第一次调试

1. 按上表安装对应的 VSIX。打开工程目录，连接探针并给目标板供电。
2. 按 F1，选择 **ProbeX: 配置探针、设备与 ELF**。按探针标识选择设备，再选芯片或开发板、内核和时钟。首次按 F5 时如需选择调试器，选 ProbeX。
3. **仅附加**保留正在运行的程序，不自动停核或下载。可以稍后加载对应 ELF。**下载并调试**会改写目标。选择带调试信息的 ELF，由加载段和目标内存映射决定 RAM 或 Flash 写入。**离线浏览**无需连接探针。
4. F9 切换断点，F5 继续，F10 单步跳过，F11 单步进入。停下后在原生调用堆栈中选择栈帧，Watch 跟随该帧。Mixed 默认混排源码与指令。固定视图后点击 PC 返回当前指令。
5. 保留连接选择后，可在同一工程再次按 F5。重新编译到原路径后重启调试即可使用新符号。多构建目录可在 launch.json 指定 elf 路径，或使用 "elf": "auto" 配合 buildConfiguration。编译工具链由工程提供。

## 多核与 CMSIS-Pack

- 由当前启动配置自动启动并附加的副核直接启用硬件断点，受每核可用比较器数量限制。手动仅附加时断点暂存，首次主动暂停后启用。
- 主核启动后，再用同一探针、设备和时钟附加已运行的副核。分别选择每个核的 ELF。在调用堆栈中选中对应会话和栈帧，核对寄存器、Watch 和 Mixed。暂停或继续前先看活动会话。
- 需要主核启动副核时，在主核 launch 配置加入下列片段，替换占位符。副核需有独立的 SWD 访问端口、可用的 RAM、启动序列和匹配的 ELF。避免两份程序占用相同内存。attach 为 false 时仍启动副核，只省略自动附加。常驻 Flash 的副核程序先单独烧录，再附加。

```json
"secondaryCores": [{
  "coreId": "<secondary-core-id>",
  "elf": "build/worker.elf",
  "startScript": "debug/start.txt",
  "attach": true
}]
```

- 使用本地设备包时，配置 cmsisPack 为 .pack 路径，device 为包中的 Dname 或 Dvariant，多核包用 coreId 指定处理器。包提供可用的副核启动序列时可省略 startScript。否则使用设备文档提供的启动步骤，脚本中的 $vector 代表副核向量表地址。
- initScript 在停核后、下载前执行。脚本每行一条指令，支持 read32、write32、setbits32、clearbits32、delay、halt、reset。副核脚本不能暂停或复位主核。只运行来源可信且匹配目标的脚本。

## 观测与协作 / Live tools and collaboration

- **探针加速 / Probe acceleration**　兼容固件可批量处理断点。示波器使用探针时钟记录采样时间。Compatible firmware batches breakpoint operations and timestamps waveform samples on the probe.
- **实时观测 / Live observation**　从底部 ProbeX 面板选择示波器、周期采样、内存或 RTT。Open Oscilloscope, Periodic Sampling, Memory or SEGGER RTT in the ProbeX panel.
- **RTOS**　打开时间线，采集或导入 SystemView 录制，拖动 A/B 游标分析任务和中断。Open Timeline, capture or import SystemView events and select an interval with the A/B cursors.
- **AI**　可选用 VS Code 模型或 ACP 智能体分析选定的停机现场或时间区间。Review the selected stop or interval before sharing with a VS Code model or ACP agent. Offline debugging needs no AI account.

## 排查与限制

| 现象 | 检查事项 |
| --- | --- |
| 找不到探针 | 检查 USB 数据线、驱动或权限，以及其他调试会话是否占用它。 |
| 断点空心或找不到源文件 | 检查当前核的 ELF 是否对应正在运行的程序、是否带 DWARF，以及 sourceFileMap 是否覆盖构建机路径。优化可能消除变量或合并源码行。 |
| Flash 无法写入 | 核对芯片、板级外部存储器映射和编程算法。中断下载后重新下载完整程序。 |
| 没有实时数据 | 运行中访问需要探针和芯片支持。RTT 需要有效控制块，时间线需要固件输出 SystemView 事件，任务查看需要匹配的 RTOS 符号。 |
| 故障没有定位到源码 | 在支持的 Cortex-M 启动配置启用 catchFaults。损坏的异常栈或缺少调试信息会限制定位。 |

断线后可尝试重新附加。不要将断线前的快照当作实时数据。双核物理拔插后的自动恢复尚未验证。界面语言用 probex.language 切换，SVD 说明保留厂商原文。AI 共享为可选功能，发送前检查所选数据及模型提供方。

## English quick start

Open your project and run **ProbeX: Configure Probe, Device and ELF**. Select the probe, device and core. **Attach to Running Target** leaves the CPU running and accepts symbols later. **Program and Debug** loads the ELF according to the target memory map. Use F9 for breakpoints, F5 to continue and F10/F11 to step. Select a frame in Call Stack to inspect Watch and Mixed. Rebuild to the same ELF path and restart debugging to refresh symbols.

Automatically launched peers arm hardware breakpoints while running. Manual attach defers breakpoint installation until you pause. For two running cores, attach to the second core on the same probe at the same clock. Switch sessions in Call Stack. To launch a RAM worker, adapt the secondaryCores fragment above. Use distinct access ports and non-overlapping memory. Supply a startScript or a supported pack sequence. Program persistent images separately. Set cmsisPack to a local pack, device to Dname or Dvariant and coreId to the processor. Use trusted initialization scripts only.

If discovery fails, check the probe connection, WinUSB on Windows or device permissions on Linux. Close competing sessions. Check DWARF and sourceFileMap for unresolved sources. Flash operations depend on the memory map and programming algorithm. Live reads require target support. SystemView requires firmware instrumentation. Reattach after a disconnect and reload interrupted downloads. Dual-core recovery after physical unplug remains unverified. AI sharing is optional. Check the selected context before sending it to your provider.
