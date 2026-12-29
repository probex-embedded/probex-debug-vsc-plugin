# HPM5100EVK · HPM5151 双目标调试工程

同一份 [main.c](main.c) 分别按 HPM SDK 的 `ram.ld` 和 `flash_xip.ld` 链接。两个 ELF 都保留 DWARF 4、函数和变量符号。程序只操作内存和周期计数器，沿用启动时的时钟，无需连接串口。

| 预构建文件 | 入口 | 采样符号 | RTT 控制块 |
| --- | --- | --- | --- |
| [ram.elf](ram.elf) | `0x00000000` | `ram_count`、`ram_triangle`、`ram_gate` | `0x0020030c` |
| [flash_xip.elf](flash_xip.elf) | `0x80003000` | `xip_count`、`xip_triangle`、`xip_gate` | `0x0020028c` |

在 VS Code 中选择 HPM5100EVK / HPM5151 与其中一个 ELF，展开段表核对装载和运行范围。默认“仅附加”不会下载。要运行样例，请选择“下载并调试”。Flash XIP 下载会更新板上的 NOR 启动镜像。RAM 版本只需写入 ILM。两者的 `.data` 初值都随程序按 ELF 的物理地址加载，启动代码在进入 `main` 前将初值复制到 DLM。

1. 在 `sample_tick` 的 `COUNT = COUNT + 1u;` 设断点，从入口运行至断点。单步查看计数器和汇编。切换 ELF 后可复用同一源码断点。
2. 继续运行。在示波器里点“选择通道”，选取当前 ELF 的 `*_triangle` 和 `*_gate`，两者的值域为 0 至 4095，每 2²⁰ 个 CPU 周期重复一次。
3. 打开 RTT 通道 0。上行应显示对应的 `RAM HPM5151 ram_count=…` 或 `XIP HPM5151 xip_count=…`，下行输入会原样回显。切换 ELF 后重新核对共享快照中的变量名和 RTT 内容。

## 重新构建

设置 `HPM_SDK_BASE` 为 HPM SDK 根目录，执行 `./build.sh`。如需指定编译器，可设置 `CROSS_COMPILE=/path/to/bin/riscv-none-elf-`。脚本只编译两个 ELF 并列出加载段与符号，不访问探针。预构建版本采用 HPM SDK `62c710bff` 和 xPack RISC-V GCC 15.2.0。

Flash 容量与 NOR 参数来自 SDK 的 `boards/hpm5100evk`，ROM 启动头和两套链接脚本来自 `soc/HPM5100/HPM5151`。上述 SDK 组件版权归 HPMicro 所有（2026），详见 [BSD-3-Clause 许可](HPM-SDK-LICENSE)。
