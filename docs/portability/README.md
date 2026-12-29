# 目标适配与验证范围

## 增加芯片或开发板

先在调试配置里选择“搜索全部目标…”。可以查找具体开发板，或在目录中选择独立芯片。一个型号有多块板时，选择与实物一致的板型。只有芯片资料时，不能假定板上还有外接 RAM 或 Flash。

外设说明来自 CMSIS-SVD。内置目录和项目文件共用 Insight 解析器，插件保留寄存器、位域和枚举的原文。支持 `derivedFrom`、簇和数组，枚举按读写用途展示。新增芯片无需维护说明翻译表。仅有 SVD 时可以解析外设元数据，芯片的连接、访问宽度和下载能力仍取决于目标驱动。

在源码目录运行 `node scripts/check-svd-content.cjs`，逐项对照内置目录和视图收到的字段。也可以在命令后列出自己的 `.svd` 或 `.xml` 文件。该检查不连接探针。

| 变化 | 维护位置 | 对调试的影响 |
| --- | --- | --- |
| 增加同一处理器的开发板 | 在 ProbeX 后端或 Insight 目录中增加板型、器件、板载内存和可用下载算法，重新生成扩展的目录 | 用同一 ELF 检查地址范围。不同容量的板使用各自的映射。无需在配置页、Watch 和源码联动里判断板名。 |
| 增加已支持架构下的芯片 | 由 `native/providers/` 中的目录读取器提供器件、内核、可访问内存和接口描述 | 保留内核身份。RISC-V 的 Hart 编号与 Cortex-M 的 AP 选择独立。外设由内置或用户选择的 CMSIS-SVD 描述。 |
| 增加一种指令集或 ABI | 在 `native/architectures.cjs` 和 `native/cpu-registers.js` 定义代码地址规则、寄存器名称和调用约定，对接 Insight 解码器和回溯引擎 | 用对应工具链的程序检查函数地址、调用与返回、选帧和表达式求值。 |
| 增加一种真机连接或下载方式 | 在 `native/drivers.cjs` 接入内置 ProbeX 运行时的相应实现，按内核声明支持的操作 | 真机附加、下载和运行控制逐项验证。内存映射中出现 Flash 不能证明该接口能够烧写。 |

配置页和下载器共用 `native/plan.cjs` 的装载计划。每个 `PT_LOAD` 用物理装载地址和文件长度决定写入介质，用虚拟运行地址解析源码和变量。无文件数据的地址不会生成写入请求。入口和函数指针单独处理 Thumb 位，数据地址保持原值。ELF 映射符号和有长度的对象用于划分可执行节里的指令与数据。

## 适配 RTOS

- 在 `native/rtos-kernels.cjs` 声明内核符号、线程或任务的称呼、当前执行单元的查找方法和上下文所需的类型。遇到候选内核冲突或同名符号歧义时，不猜测当前线程。
- `native/rtos.cjs` 复用 ProbeX Insight 的内存布局、对象和保存现场解析。`native/step-context.cjs` 在单步时使用同一内核定义。板名、示例中的任务名称和固定地址都不参与判断。
- `native/thread-layout.cjs` 从当次 ELF 的 DWARF 定位线程控制块成员，按字段宽度、类型和嵌套关系解析。RT-Thread 支持单核线程全局指针或 CPU 结构中的指针。ThreadX 的线程链表可独立于定时器线程存在。已知 RV32 SDK 的旧表仅供缺少类型信息的兼容移植使用。
- `native/rtos-objects.cjs` 按内核对象类型遍历列表，用控制块地址连接持有者、等待者和线程。ThreadX 的剩余 Tick 还取决于定时器队列的当前位置。内核移植声明保存栈的顺序，Insight 解码器统一处理异常帧、浮点寄存器和对齐。
- `native/rtos-tools.js` 按本次读取提供的内容显示线程或任务、内核对象和定时器。在底部选择保存的帧只定位源码和汇编。原生调用堆栈通过 DAP 线程选择保存的任务现场。局部变量与监视使用该任务的寄存器和栈，CPU 调试控制仍针对实际停机的处理器。
- 用[桌面复测步骤](../../scripts/DESKTOP.md)分别核对内核当前指针、停机时的 SP、返回 PC 和切换线程后的对象关系。离线解析、模拟调试和真机验证分开记录。

## Cortex-M 目录与验证范围

当前目录来自 ProbeX 后端随附的设备资料，包含 43 家厂商的 16,034 个器件条目和 547 款开发板。展开同一块板的不同芯片配置后有 587 个板级选项。统计仅表示可搜索的设备资料，完整来源和许可见 `native/providers/catalog-NOTICE.txt`。

- `scripts/resolve-boards.rs` 在构建时调用 ProbeX 现有的设备和板卡匹配、Flash 区域筛选及编程核选择逻辑。`scripts/bundle-catalog.cjs` 去重内存表并压缩，扩展运行时从本地按需加载。
- 同一套源码用 Arm GCC 分别链接为 10 份带 DWARF 的 ELF，覆盖 8 块板及 Cortex-M0、M0+、M3、M4、M7、M33。包括零地址 Flash、同一块板的 RAM 与 Flash 布局、同板两个不同内核。与 GNU objdump 逐条核对了 9,196 条指令的地址、长度、助记符、操作数和跳转目标。这些样本没有启动代码，只用于离线验证。
- 直连 ADIv5 SWD 由 `native/cortex-swd.cjs` 处理。核寄存器、断点、单步、内存、RTT 和周期采样共用一个 ProbeX 会话。访问端口取自所选核。依赖特殊连接流程的目标只开放离线分析。Cortex-M 的 JTAG 和 APv2 未纳入此次验证。
- `native/cortex-load.cjs` 仅在下载时选取编程算法。复用 ProbeX 的设备匹配、编程核、内部存储窗口和 FLM 扇区表。选择 RAM 启动时必须能从本地 ELF 确定初始 SP 和复位向量。附加与离线解析没有此要求。
- Linux x64 实机覆盖 ProbeX Lite、Titan Mini、R7KA8P1KF 的 CPU0（Cortex-M85、AP0）。在可见的 VS Code 窗口验证了 SRAM、Code MRAM 启动与恢复，FPB、DWT、F10、F11、跳出、调用栈、参数和监视，内存查看、RTT、双通道采样、示波器、外部 SVD 和只读调试快照。测试固件从 SRAM 启动 CPU1（M33、AP2）后，同时附加两个核，核对切换前后的寄存器、调用栈、Watch、源码与单步。两个附加会话共享一条 SWD 连接，操作按 AP 串行下发。副核的上电和镜像启动由目标程序负责。
- HSLink Pro 连接 STM32F103ZET6（Cortex-M3），按芯片目录和 ELF 段表直接下载到内部 Flash。验证了 2 KiB 扇区增量更新、硬件断点和单步、DWT 读、写和读写监视点、RTT 收发、实时采样、SVD 及 FreeRTOS、RT-Thread 和 ThreadX 上下文。此连线上系统复位请求未观察到复位标志，实测使用 nRESET 成功。ThreadX 的后台线程执行 WFI 时，这块板的 SRAM 经调试总线读不到有效数据。实测复位下连接可以重新下载，普通运行时可手动读取线程。其余目录项的状态以各自的实机记录为准。
- 核寄存器名称来自 `native/cpu-registers.js`，依据 [Arm AAPCS32](https://github.com/ARM-software/abi-aa/blob/main/aapcs32/aapcs32.rst#core-registers) 和 [RISC-V psABI](https://github.com/riscv-non-isa/riscv-elf-psabi-doc/blob/master/riscv-cc.adoc#integer-register-convention)。调试快照用 `register_abi` 说明约定，`register_aliases` 将别名指向唯一寄存器键。C 变量留在 `variables` 中。

## HPM 多板 ELF 离线验证

**12 种开发板、10 个芯片型号，共 70 份 SDK ELF 通过离线检查。** 基础组有 24 份，扩展组有 46 份。 逐项检查了 `planImage` 的下载规划与 `hardwareImage` 的符号、反汇编和源码映射。测试未连接探针，结果不涵盖实物下载、Flash 擦写、运行控制或采集。

## 基础组

使用 HPM SDK 1.13.0（`62c710bffccf2d34b78a803eb5235b73a6231c05`）的 `samples/segger_sysview/freertos`，通过 Andes GCC 14.2.0 和 Ninja 为每块板独立构建 `debug` 的 `ram` 与 `flash_xip` 两个版本。板名和链接模式来自 CMake 缓存，芯片、封装与 Flash 容量对照 SDK 板级 YAML。

两种链接模式均识别正确，RAM 入口为 `0x00000000`，XIP 入口为 `0x80003000`。所有镜像的 `main` 都映射至 `main.c:142`，可从符号表找到 `_SEGGER_RTT`、`xTickCount` 和 `xNextTaskUnblockTime`。表中两列字节数是规划写入的有效载荷，最后一列是这次构建中两个模式共有的 RTT 控制块地址。

| SDK 开发板 | 芯片 | RAM 字节 | Flash XIP 字节 | RTT 地址 |
|---|---|---:|---:|---|
| hpm5100evk | HPM5151 | 86584 | 91048 | 0x00204D98 |
| hpm5301evklite | HPM5301 | 86328 | 90560 | 0x00085098 |
| hpm5300evk | HPM5361 | 86576 | 90792 | 0x00085098 |
| hpm5e00evk | HPM5E31 | 88664 | 91720 | 0x01230000 |
| hpm6200evk | HPM6280 | 88728 | 91808 | 0x01080000 |
| hpm6300evk | HPM6360 | 88424 | 91496 | 0x010C0000 |
| hpm6750evk | HPM6750 | 90440 | 93704 | 0x01100000 |
| hpm6750evk2 | HPM6750 | 90504 | 93776 | 0x01100000 |
| hpm6750evkmini | HPM6750 | 90688 | 93952 | 0x01100000 |
| hpm6800evk | HPM6880 | 89176 | 91352 | 0x01240000 |
| hpm6e00evk | HPM6E80 | 90792 | 93872 | 0x01280000 |
| hpm6p00evk | HPM6P81 | 88976 | 92048 | 0x01200000 |

这些镜像还通过了 `buildHardwareTarget` 的 60 项离线配置检查。每个 ELF 各构造一份 Hart 0 的启动和附加配置，6 种双核板型另构造 Hart 1 的附加配置，共计 24 项启动、36 项附加。测试以 `PXOB-OFFLINE` 代替探针序列号，只创建目标描述，核对 Hart、入口、停机符号、RTT 和采样变量地址。

清单范围取自本次导入的 Insight 板级数据库。SDK 中另有 `hpm536fevk`、`hpm6754evk2` 和 `hpm6p00evk2` 的独立板级 YAML，未纳入本次矩阵。

另行读取了两组已有 ELF，均通过两个入口。它们不计入上述 24 个结果。

- SDK 示例目录中已有的 HPM6880 RAM 与 XIP 工程分别识别出 `0x01240000` 和 `0x01240410` 的 RTT 地址。相同板卡换 ELF 后，地址可以变化。
- Insight 的 `src-tauri/tests/fixtures/freertos6750` 中，`O2-dwarf5.elf`、`O3-dwarf5.elf` 和 `Os-dwarf4.elf` 以 `hpm6750evk` 解析，均识别为 RAM 且无 RTT 控制块。

## 其他链接布局

扩展组从各自的 SDK 链接目录选取可用的工程配置。DFU 和 UF2 各 12 份。7 种配有 SDRAM 的板型分别编译 XIP、DFU 和 UF2，另有 1 份 HPM5E31 的 XPI Hybrid 工程。共 46 份文件、119 组目标配置，覆盖 73 组附加和 46 组启动。每个文件都按段表核对装载字节，包含运行于其他地址的初值、段间空洞和无文件数据的内存区。工程配置名只用于编译测试输入。

| SDK 样本 | 由地址决定的行为 |
| --- | --- |
| HPM5100EVK DFU、UF2 | 入口均为 `0x80020004`。不向预留的引导区填充数据。板上是否存在可启动该程序的引导器需要实板验证。 |
| HPM5E00EVK Hybrid | 入口为 `0xB0003000`，92,632 字节写入 `xpi0_hybrid` 窗口。 |
| HPM6750EVK2、HPM6750EVKMini 的 SDRAM XIP | 板载容量分别为 32、16 MiB。`_SEGGER_RTT` 分别位于 `0x41C00000`、`0x40C00000`，位于没有文件载荷的段。运行时的 `xTickCount` 在可缓存区，按暂停读取处理。 |
| HPM6800EVK 的 SDRAM XIP | 板载 256 MiB，`_SEGGER_RTT` 位于 `0x4C000000`。 |

## 调试与装载回归

在真实 ELF 和 SDK 源码上运行扩展的调试适配器、板级驱动、仪表和共享快照代码，使用内存模拟的 ProbeX 通信端点。所有案例都独立建立和结束会话。

| 路径 | 通过数 | 核对内容 |
| --- | --- | --- |
| 仅附加与用户主动调试 | 36/36 | 先核对附加与反汇编无目标访问，再验证内存、RTT、采样、AI 快照。模拟手动暂停后验证断点、变量、单步和分离。 |
| RAM 和 Flash XIP 启动 | 24/24 | 逐字节核对 ELF 载荷、空洞与保留区，检查入口、停机、断点、运行控制与退出。 |
| 注入写入失败 | 24/24 | 在第二次写入时破坏数据，检查是否报告失败并还原受到影响的区域。 |

硬件行为仍要在各板上验证。真实探针回归只在 HPM5100EVK 的 HPM5151 上进行。

扩展组的调试适配器通过 73/73，装载成功与写入失败后的恢复通过 46/46。两组使用相同的内存模型，均不模拟板上引导程序、SDRAM 控制器时序或 CPU 取指。

## 复验

在本仓库根目录运行。构建样本时需预先配置本地 HPM SDK 的 `HPM_SDK_BASE`、`GNURISCV_TOOLCHAIN_PATH`、CMake、Ninja 和 Python 环境。这些工具只用于构建测试样本。脚本在临时目录完成构建和验证，结束时清理该目录。

```sh
node scripts/sdk-layouts.cjs
node scripts/check-board-images.cjs --build --with-adapter
node scripts/check-board-images.cjs --build --additional --with-adapter
node scripts/check-board-images.cjs --build --layout=flash_sdram_xip hpm6750evk2 hpm6750evkmini
```

已有构建时，可将 `--build` 换为构建根目录。脚本只读检查其下 `<板名>-ram` 与 `<板名>-flash_xip` 目录中的 `CMakeCache.txt`、对应 SDK 板级 YAML 和 `output/demo.elf`。
