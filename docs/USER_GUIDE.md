# ProbeX Debug 0.1.5 · 使用指南 / User guide

**AI 实时诊断 / AI live diagnostics**　启动硬件调试并加载匹配的 ELF，保持程序运行、示波器空闲，在主 Chat 中用支持工具的模型提问 `#probeXLive 这台电机现在有什么异常？`。在 **输出 → ProbeX Live** 查看核验稿。使用前确认数据可发送给模型提供方。

With the matching ELF loaded and firmware running, leave the scope idle and ask a tool-capable VS Code Chat model `#probeXLive What is wrong with this motor right now?` See **Output → ProbeX Live** for verified claims. Review data sharing before using the [model and tool options](acp.md).

## 选择 ProbeX 主题

默认跟随 VS Code。点击调试配置页的 **主题**，或按 F1 运行 **ProbeX: Theme / 界面主题**。深色有蓝灰的「深海」和偏绿的「松林」，浅色有米色的「暖纸」和冷灰的「云雾」。用上下键预览，回车保存，Esc 取消。

`probex.theme` 只改变 ProbeX 自有视图的配色。代码编辑器、原生变量树和主 Chat 沿用 VS Code 主题。高对比度模式优先。

## Choose a ProbeX theme

ProbeX follows VS Code by default. Select **Theme** in the debug setup window or run **ProbeX: Theme / 界面主题** from the Command Palette. Preview **Dusk** or **Pine** for dark backgrounds, **Paper** or **Mist** for light backgrounds. Use the arrow keys to preview, Enter to save or Esc to cancel.

The `probex.theme` setting applies to ProbeX views. The editor, native Variables tree and main Chat keep the VS Code theme. High contrast takes priority.

**找回左侧调试栏 / Show the debug sidebar**　打开「运行和调试」(Ctrl+Shift+D / ⇧⌘D)。停在断点后查看变量。识别目标后，可按 F1 运行「ProbeX: 查看外设寄存器（SVD）」。若希望每次启动都自动打开调试栏，将工作区设置 `debug.openDebug` 设为 `openOnSessionStart`。

Open Run and Debug to inspect Variables at a breakpoint. With a target selected, run **ProbeX: Show Peripheral Registers (SVD)**. Set `debug.openDebug` to `openOnSessionStart` to show the sidebar each time.

## 安装 / Installation

使用桌面版 VS Code 1.85 或更新版本。按运行扩展的主机选择安装包，与目标芯片的架构无关。

| 主机 / Host | VSIX | 选择与准备 / Requirements |
| --- | --- | --- |
| Windows x64 | `probex-debug-0.1.5-win32-x64.vsix` | WinUSB |
| Linux x64 | `probex-debug-0.1.5-linux-x64.vsix` | 当前用户需有探针访问权限 / USB device permissions |
| macOS Apple Silicon | `probex-debug-0.1.5-darwin-arm64.vsix` | VS Code arm64 |
| macOS Intel | `probex-debug-0.1.5-darwin-x64.vsix` | VS Code x64 |

在 Mac 上运行 `code --version` 查看最后一行架构。若 Apple Silicon 上运行的是 Rosetta 下的 Intel 版 VS Code，请选择 x64。没有安装 code 命令时，可在“关于 Visual Studio Code”中查看架构，直接用菜单安装。

On Mac, check the last line of `code --version` or open **About Visual Studio Code**. Choose x64 for Intel VS Code running under Rosetta, even on Apple Silicon.

1. 先结束已有调试会话。如果已安装旧 ID 的版本，请先按下方升级说明停用它。按 Ctrl+Shift+X（macOS 使用 ⇧⌘X），在扩展视图的「…」菜单选择「从 VSIX 安装…」，打开对应文件。按 VS Code 提示重新加载窗口。
2. 如果已经装过同版本体验包，在安装包目录运行下方对应命令覆盖安装。若未配置 code 命令，可使用上面的菜单。
3. 在扩展视图搜索 `@id:ProbeXEmbedded.probex-debug`，确认已启用且版本为 0.1.5。打开工程，按 F1 搜索 ProbeX。只想浏览源码时可以离线打开 ELF，无需连接开发板。

Use VS Code desktop 1.85 or newer. End active debug sessions, then open **Extensions → … → Install from VSIX…**. Select the file for your host and reload if prompted. To replace a build with the same version, run the matching command from the download folder.

**Windows x64**

```powershell
code --install-extension .\probex-debug-0.1.5-win32-x64.vsix --force
```

**Linux x64**

```sh
code --install-extension ./probex-debug-0.1.5-linux-x64.vsix --force
```

**macOS Apple Silicon (arm64)**

```sh
code --install-extension ./probex-debug-0.1.5-darwin-arm64.vsix --force
```

**macOS Intel (x64)**

```sh
code --install-extension ./probex-debug-0.1.5-darwin-x64.vsix --force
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

Flash 下载时，VS Code 通知显示比对、擦写校验和复位进度。相同扇区会跳过。100% 表示 Flash 下载和复位已完成，调试器随后运行到选定的停机位置。

**HPM6E00EVK** 使用 QSPI NOR 启动时，请将 SW2 第 1、2 位均拨到 OFF。若烧写成功但未停在 `main`，可先将「启动后停在」改为「ELF 入口」，检查是否进入应用。未安装 SDRAM 扩展板时，请选择支持片内 RAM 的构建，避免使用 `flash_sdram_xip`。

### 目标型号与 Flash 容量

- HPM6E8Y、HPM6E8YxGNx 和 HPM6E8YxVMx 使用同一套 4 MiB SiP 配置。Hart 0 可下载，Hart 1 可附加。
- GD32F503 请按完整料号选择。1 MiB 型号的前 512 KiB 每扇区 2 KiB，后 512 KiB 每扇区 4 KiB。
- GD32VW553 支持按具体料号或 H-EVAL、K-START 板型选择，可用 JTAG 或 cJTAG。I 型为 2 MiB，M 型为 4 MiB，探针读出的 ID 无法区分容量。此系列目前仅通过离线验证，请确认固件分区避开引导、校准和 NVDS 数据。顶部 32 KiB SRAM 可能由无线子系统使用。调试时请使用硬件断点。

## HPM SDK Explorer

直接打开 SDK 根目录，在 Explorer 中选示例、开发板、运行模式和 Debug / Release。首次在「运行和调试」下拉菜单选择 **ProbeX · 嵌入式调试… → ProbeX · HPM SDK Explorer**。以后切换示例后按 F5 即可。无需新建工作区或编辑启动文件。已有的调试配置仍然可用。

F5 和「构建并重启调试」使用同一套工程选择和工具链。ProbeX 复用 Explorer 已配置且匹配的 CMake 目录，其他构建在 VS Code 工作区存储目录中进行。编译出错时查看「问题」面板。构建途中切换示例会取消 ProbeX 发起的构建。

调试期间切换示例只影响下次启动。结束当前会话后按 F5 调试新示例。普通重启重新加载当前 ELF。ProbeX 按示例、板卡和内核记住实时变量、采样通道、示波器设置和 RTT 通道。仅附加不触发构建或下载。

Open the SDK folder directly. Choose an example, board, memory mode and build type in Explorer. Select **ProbeX · Embedded Debug… → ProbeX · HPM SDK Explorer** once in Run and Debug, then press F5 after switching examples. F5 and Build and Restart Debugging use the same selection and toolchain. ProbeX reuses Explorer’s matching CMake tree or builds in workspace storage. Switching projects cancels the ProbeX build. Check Problems for compiler diagnostics. Stop the current session and press F5 to launch a different example. A plain restart reloads the current ELF. Attach does not build or program the device.

### 其他厂商 SDK / Other SDKs

不使用 Explorer 时，原有 ELF、CMake 和手动调试配置保持独立。其他 SDK 扩展可以通过 ProbeX 的扩展 API 注册工程。使用 `searchTargets(query).rows` 中的目标 ID。开发板与芯片可分别选择，不要从名称猜测型号。

SDK extensions can register a provider on activation. Return a synchronous snapshot for the owning workspace folder and `undefined` for unrelated folders. Use a stable provider name and a target ID from `searchTargets(query).rows`. Fire `onDidChange` after selection changes. Reject failed builds and return only the active configuration's absolute executable paths.

```js
const px = await vscode.extensions.getExtension("ProbeXEmbedded.probex-debug")?.activate();
if (px) context.subscriptions.push(px.registerProjectProvider({
  id: context.extension.id,
  name: context.extension.packageJSON.displayName,
  onDidChange: sdk.onDidChangeSelection,
  getProject: folder => sdk.snapshot(folder), // {source, board, coreId?, label?, memory?, buildType?}
  async build(project, signal) { await sdk.build(project, {signal}); },
  getArtifacts: project => sdk.executables(project)
}));
```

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
- **独立窗口**　在硬件调试时，从示波器和 SEGGER RTT 分别点 **独立窗口**，可同时查看源码、波形和日志。点 **重新停靠** 或关闭对应窗口即可回到底部面板。切换沿用当前调试连接，不重启采集。
- **Independent windows** — In a hardware session, choose **Open in New Window** on Oscilloscope or SEGGER RTT. Use both alongside the source editor. Choose **Dock** or close the tool window to return it to the ProbeX panel. Moving a tool reuses the session and leaves acquisition running.
- **RTOS**　固件通过 RTT 输出 SystemView 事件时，打开时间线 → 实时采集，默认滚动显示最近 1 秒，无需保存文件。冻结视窗后可拖动 A/B 游标分析任务和中断。需要回放时选择录制。With SystemView over RTT, select Timeline → Live capture for a rolling one-second view without saving a file. Freeze the view to measure an interval with A/B cursors. Choose Record for replay.
- **AI**　可选用 VS Code 模型或 ACP 智能体分析选定的停机现场或时间区间。Review the selected stop or interval before sharing with a VS Code model or ACP agent. Offline debugging needs no AI account.

**多屏调试 / Multiple displays**

1. 先在示波器开始连续采集，再点 **独立窗口**，将窗口拖到副屏。底部面板可以继续查看 RTT、内存或连接诊断。RTT 也可以单独拆出。若 VS Code 不支持自动移入新窗口，工具会留在独立编辑器标签页中。
2. 在原面板点 **定位窗口** 回到副窗。在副窗或原面板点 **重新停靠**。仅冻结显示时，点击 **回到最新** 即可看到后台采集的新窗。保留的内容包括同一通道配置下的参考波形、冻结帧、游标、缩放和 RTT 筛选、草稿与换行符。
3. 结束会话时副窗关闭。切换窗口不会发送采集控制指令。硬件采样窗之间的间隔取决于探针固件、通道和总线调度。发送 RTT 指令可能占用调试链路。

Move either tool to a second display and use **Focus Window** in the original panel to find it. Hosts without automatic window movement keep an editor tab. Docking preserves the reference trace, frozen frame, cursors, zoom and RTT filter, draft and line ending. Ending the session closes its tool windows. Probe timing and RTT traffic can cause gaps between acquisition windows independently of display changes.

**PX ETH 连续采样实验 / Timed sampling on PX ETH**

Linux x64 上，配套实验固件通过同一条 USB 调试连接，在探针定时器的采样点之间处理状态查询和 RTT。验证配置为 HPM5100EVK（HPM5151）、JTAG 20 MHz、DLM 内最多八个相邻且按字对齐的 32 位变量、每秒 5,000 组、RTT 上下行各一条通道且终端已启动。5 kHz 和 4 kHz 下通道需合并为一个连续内存段。2 kHz 下可使用最多三个内存段。关闭其它实时内存、跟踪和监视任务。进入连接诊断查看 **跨窗间隔**，GPTMR 表示启用此模式。5 kHz 时相邻窗口的首末点应相隔 200 µs，偏差超过 10% 计为超差。计时点为探针发起一组读取的时刻，同一组内各通道依次读取。变量更新快时，不能假设各通道是同一个目标控制周期的原子快照。

实验固件 w075edf 一次下行最多提交 63 字节（按 UTF-8 计，含换行），还受目标通道容量减一的限制。64 字节通道发送满长消息时选 **不换行**。上版 w0a71df 保留单通道、16 字节上限。插件收到探针确认写指针已提交才记为发送，指令执行结果需核对目标回显。更长的发送、旧固件和其他配置仍可能停采再启动。接收带宽有限，探针队列满或采样超时会报错。插件不会自动更新固件。

On Linux x64 the experimental PX ETH firmware w075edf interleaves RTT and status queries with an eight-channel HPM5151 watch over USB at 5,000 groups per second. Use 20 MHz JTAG, up to eight adjacent aligned DLM words and a running RTT terminal with one up and one down channel. At 4 or 5 kHz use a single memory span. At 2 kHz use up to three spans. Disable other live readers. **Window boundaries** shows GPTMR and counts deviations beyond ±10% of the nominal interval. The probe timestamps each group before reading its channels in sequence. Writes up to 63 UTF-8 bytes including line endings can stay in the stream, limited to ring capacity minus one. Firmware w0a71df supports one word and 16 bytes. Check the target echo for command execution. Longer writes and other configurations may interrupt sampling. No automatic firmware update.

点调试记录输入框下方的模型名选择提供方。**VS Code · 自动** 优先使用支持工具调用的原生模型。也可在 VS Code 主 Chat 中用 `#probeXLive` 让当前模型测量并逐条校验波形结论，在 **输出 → ProbeX Live** 核对报告。用 `#probeX` 读取缓存。使用 stdio 代理时，点 **查询 ACP 模型** 可选择代理报告的具体模型。回答上方显示本轮模型，悬停查看 ID。详见[模型选择](acp.md)。

在受信任的工作区，连接硬件并加载匹配的 ELF，在 ProbeX Chat 选择支持工具调用的 VS Code 模型或 ACP 代理。例如「查找电流反馈与给定值，读取并采样比较，必要时调整采样率再测」。无需预选通道。模型可搜索 RAM 变量、读取变量或最多 128 字节 RAM、只读预览 RTT、选择最多 8 个通道、采集并按窗口编号分段查看原始读数。每轮最多调用 8 次。数据会发给所选模型，请留意敏感信息。仅附加时不会自动验证 ELF 是否匹配。

遇到时序超限时，Chat 会保留通道及点数，按支持的频率逐档降低采样率，含首次最多尝试四档，每窗不超过一秒。取消、调试状态变化或通信中断会停止重试。工具结果中的 attempts 列出重试过程。模型可根据证据自主更换变量复测，实际操作取决于模型。

Chat 会把同一波形窗口的核对数据放在工具结果的 evidence 中。频率来自相邻上升沿间隔，observedIntervals 表示实际覆盖的完整间隔数。两电平信号还会列出完整平台的持续时间范围。若窗口中只有一个可用的 RPM 候选量，且转速没有过零，则按其均值的绝对值除以 60 得到候选机械转频。cyclesPerRevolution 表示每转的信号周期数，revolutionsPerCycle 表示每个信号周期的转数。核对时先确认该变量代表实际轴速。短窗、变化的转速或不规则波形会影响估计，倍数关系本身不能定位故障原因。

同一窗口中若存在同前缀、同单位的三相电流变量（如 ia_ma、ib_ma、ic_ma），phaseSums 给出逐行电流和的范围、均值、标准差及恒定通道。读数可能存在采集时差或来自同一计算链，不能据此断言传感器或绕组损坏。

展开回答上方的工具记录，可核对调用参数、实测摘要和失败原因。点击“窗口 #”可回看对应波形。换过通道后，原通道波形会单独打开。最近 32 个窗口以外的原始数据可能已过期，工具摘要仍保留在当前会话。

采样会更新空闲示波器的通道。已有采集期间可以搜索变量和查看历史数据，其他观测需等待采集结束。暂停时可以读取变量，不能发起波形采样。Chat 不会恢复目标、写内存或移动 RTT 读指针。本地快照模式不调用工具。

With a matching ELF in a trusted hardware session, ask a tool-capable VS Code model or ACP agent in ProbeX Chat to find and measure variables. Up to eight calls per turn can search symbols, read variables or RAM, preview RTT, configure the idle scope, capture and revisit sample rows. Expand a tool entry to inspect its arguments and results. Select a window number to revisit the waveform while retained. Results go to the selected provider. Chat never resumes a paused target.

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

## 工程与实时观测 / Projects and live observation

- **HPM SDK Explorer**　用原版 Explorer 打开 SDK 根目录，选择示例、板卡、运行模式和构建类型，按 F5。切换示例前结束旧调试。自定义启动配置优先。其他工程直接选择 ELF，无需安装 Explorer。
- **连接**　先选择探针和芯片或开发板，再从双方支持的接口、频率中选择。Cortex-M 可用 SWD/JTAG，RISC-V 可用 JTAG/cJTAG，实际取决于硬件和接线。
- **外设**　在“运行和调试”展开寄存器可查看位域与厂商原文。浏览说明不会读取硬件。
- **时间线**　实时采集只保留最近约 65,536 个事件，CSV 导出当前保留的数据。普通断点暂停期间停止取数，继续运行后接续。需要全程数据请从开始就选择录制。

- **HPM SDK Explorer** — Open the SDK root, select a sample, board, memory mode and build type, then press F5. End the previous session before switching examples. Custom launch configurations take precedence. Other projects can use an ELF directly without Explorer.
- **Connection** — Choose a probe and a device or board. Select a supported clock and interface that match the wiring. Cortex-M supports SWD/JTAG and RISC-V supports JTAG/cJTAG where available.
- **Peripherals** — Expand a register in Run and Debug for original SVD text and bitfields. Browsing descriptions does not read hardware.
- **Timeline** — Live capture keeps up to 65,536 recent events. CSV exports retained events. Reading pauses at breakpoints and resumes on Continue. Choose Record from the start for a full session.

### 切换工况后的诊断

在 Chat 的波形工具结果中，evidence.motion 列出转速是否全窗为零。若同窗存在同前缀的 prior_rpm、transition_ms、tach_edges，还会分别显示切换前转速、距切换的时间范围和脉冲计数是否变化。计数未变化也可能是窗口太短，不能单独确认停转。

三相电流的 phaseSums 会区分始终为零、恒定非零和有变化的通道。匹配到同窗电流指令时，还会计算指令峰峰值和指令与反馈的均方根差。核查静止时的单相异常，应先确认存在足以观察响应的指令变化，再结合其他相和电流和判断，注意传感器卡零、通道不同步和第三相由另两相计算等情况。插件不向电机施加激励。

### 基尔霍夫电流反推与电角度核对

对同一窗口、同一设备前缀和单位的三相电流，插件逐行计算每一相的预期值。例如 B 相预期值为 −(A+C)。工具结果 evidence.phaseSums[].kcl 列出反推范围、均值、实测均值及与指令的均方根差。反号统计只比较两侧均非零的读数，分母为零时不能判断方向是否一致。零附近的噪声、跨通道时差、极性约定和共模电流都会影响结果。只有三线制且另外两路测量可信时，反推才有物理意义。

evidence.angles 统计同一窗口内电角度（毫度）按整圈取模后的变化次数，并核对递增测速计数。若电角度恒定而测速计数至少两次递增，则提示疑似遥测停更或同步采样混叠。计数回退或复位的窗口不作此判断。没有同窗角度样本时，零转速和脉冲变化只能提示速度与位置的一致性尚未验证。相同频率的采样可能总落在相同角度，应结合其他时间基准或另一采样率验证。

### Chat 诊断的证据范围

每次提问独立记录成功采集的窗口编号和通道。工具结果中的 coverage 只覆盖本次提问的有效波形，单点读取、失败调用和历史窗口均不计入。回答应注明窗口编号，不能把一次读数扩展为全程状态。模型仍可能误引窗口，复核时请打开对应波形。

电机示例的 evidence.causal 在同一窗口内区分负载未采、恒定、变化及伴随响应变化。要区分阶跃与连续扰动，还应查看平台、跳变时刻和响应先后。速度环使能与实际输入输出分开记录，仅有零误差、恒流或饱和不能判定控制模式。使能和输入输出同时存在也不能证明环路动态性能正常。该检查识别示例的遥测字段，其他命名的工程需要按项目语义核对。

### 电机实时诊断的最终校验

在提供波形采集工具的调试会话中，以“电机”或英文单词 motor 提出实时分析或故障类问题，或实际采到 motor_rpm、motor_ia_ma 时，支持工具的 VS Code 模型和 ACP 路径启用结构化回答。模型选择窗口、信号与判断类型。插件根据本次提问成功采集的原始行核对恒定、全零、变化、周期、两级阶跃、同单位逐点比较或范围。单点读数和旧会话不能证明整窗行为。数值、时长、单位和有限的诊断说明由插件填入，模型自由文本不能作为这条路径的最终证据。

每个有效窗口返回后重新检查周期性转速波动与扰动输入、静止下的控制使能及输入输出、全零相与变化指令等证据缺口。插件会把失败原因送回模型，最多两次修正，允许在原有八次调用外追加最多四次工具调用。若仍缺少因果证据，修正稿可以保留通过校验的观察并标记证据不足。插件按条保留已核实的观察，后续候选仅需追加或修正有问题的项目。重试耗尽时排除错误项目，修正请求中断时保留此前已核实的结果。如果没有一条通过，显示证据不足。校验不保证模型选择了全部重要信号，也不能证明某个物理部件损坏。

电机专用说明使用示例固件的信号语义。电流通路和偏置判断假设三线制、另外两相可靠。KCL 定位沿用相对误差启发式，反推相对指令的 RMS 误差小于实测偏离指令的五分之一才支持跟踪，偏置还要求三相和标准差小于均值偏差的五分之一。这些比例不代表器件规格。其他工程的变量仍可自由搜索、读取和采集，无法识别的物理语义不会自动推断。


### 同窗比较与容差

被比较的两个信号须来自本轮同一窗口且单位相同，第二个信号为参考。对同一行做差，不平移、不插值。采样时间偏差可能影响结果。阈值是插件诊断参考值，不能代替电机或传感器规格。

|判断|条件|
|---|---|
|equal / different|所有点完全相等 / 至少有一个点不同|
|rms|只报告误差均方根、最大绝对误差及容差状态|
|within|最大绝对误差不超过参考绝对峰值的 5%|
|tracking|参考有变化，误差 RMS 不超过参考去均值后 RMS 的 5%，且最大绝对误差不超过该交流 RMS 的 10%|

阈值按原始精度比较，再对显示结果取舍。恒定参考可以比较容差，不能证明动态跟踪。模型不能指定或放宽阈值。电机电流指令和实测同窗时还会自动核对差异。


### 定向补采与复核

每轮重新建立证据记录。采集结果中的 evidenceReview 记录触发窗口 opened、需要同窗核实的通道 requiredTogether、最新窗口缺失的通道 absentInLatest 或提供有效证据的窗口 resolved。缺失列表为空也可能仍有缺口，例如指令没有变化。只有成功采集的有效波形可消除缺口。点读、搜索、失败请求和不同窗口的通道并集都不能替代同窗核验。模型根据实际缺口自行选择后续采样，不执行主动硬件试验。

在电机示例中发现任一相全零时，核对同窗三相实测和三相变化指令。若有静止迹象，还要求该窗同时具有零速和不变的测速计数。电流通路缺相需要 KCL 反推接近零，且另两相中至少一相偏离自身指令。反馈卡零需要反推值和另两相均能跟随指令。两种结果互相矛盾、指令不变、观测不足时不确定归因。检查假设三线制且观测独立，基于另两相重构的第三相不满足独立性。控制使能、内部速度反馈和电流指令需在同一窗口核对，不能单凭使能标志判断动态性能。

即使短窗内还算不出周期，只要转速峰峰值大于本窗绝对峰值的 5%，也会触发负载与转速同窗核对。这是补采条件，不是故障阈值。负载和转速同时变化时，分别核对完整周期间隔，不能凭单次跳变推断频率。

### Chat 采样参数和推理档位

Chat 的 rate 表示期望频率（正整数 Hz）。采集前按当前通道和时钟筛选可在一秒内保留全部点数的频率，再按与期望值的绝对差选择最近一档，等距时取较高档。省略时优先接近 10 kHz。示例中请求 1024 Hz、1024 点，若设备只有 1000 Hz 和 2000 Hz 可选，就会用 2000 Hz 采集 1024 点。窗口变短可能影响低频诊断，应检查实际时间跨度。原始请求、adjustment 调整和实测结果在 Chat 中可展开查看。手动示波器设置仍按精确频率校验。找不到合规档位时返回错误，不拆分通道或删点。

在用户设置中使用 `probex.adaptiveReasoning` 控制电机诊断自适应推理。兼容的 ACP 提供方可自动协商，VS Code 模型按提供方配置 `probex.vscodeReasoningOption`。详见 [ACP 与推理档位](acp.md)。

### 电机概况诊断的提前收敛

`probex.earlyMotorConclusion` 在用户设置中默认启用。对于简短的电机概况提问，插件会在每个有效窗口后判断是否足以停止采样。已触发的交叉验证必须完成，必须有转速及同窗三相电流记录，每个参与窗口至少 64 点且覆盖 100 ms。停转、速度冲突、显著波动和电流残差需要相应证据。该时间门槛只用于是否关闭工具，不能证明低频故障不存在。不同运行状态、矛盾证据或短窗口会保留继续采集的机会。

满足条件后，插件关闭本题采集工具，让同一个模型选取一至三条关键判断。候选仍逐条复核。查验失败时只修正判断，不重复采集已经完备的数据。主动要求复测、指定变量或附带引用时保留普通工具流程。可关闭此设置恢复完整观测摘要。Chat 详情始终保留原始调用、边沿摘要和实际参数。插件不会复用上一题的窗口。
