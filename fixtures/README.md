# 离线反汇编样本

这些 ELF 只供原型检查指令、函数符号及 DWARF 行号映射。手写汇编通过 `.loc` 对应 `prototype/session.js` 的源码片段，保留示例轨迹中各个停点的地址。辅助函数使用模拟实现，缺少启动代码，请勿烧录或运行。

| 文件 | 示例绑定 | 指令集 | motor_control.c 第 128 行 | pwm.c 第 54 行 |
| --- | --- | --- | --- | --- |
| cm4.elf | PSoC 6 · AP2 | Cortex-M4 · Thumb-2 | 0x10001234 | 0x10000A10 |
| cm0plus.elf | PSoC 6 · AP1 | Cortex-M0+ · Thumb | 0x10011234 | 0x10010A10 |
| hpm5151.elf | HPM5100EVK · Hart 0 | RV32IMAC | 0x80001234 | 0x80000A10 |

三个样本均为小端 ELF32、ET_EXEC、DWARF 4。可以用与目标架构不同的文件检查冲突提示。`.text.mock` 的辅助函数有符号但无源码映射，适合检查仅显示反汇编的回退行为。

在仓库根目录执行 `python3 scripts/build-fixtures.py` 可重新生成三个文件和 `prototype/fixtures.js`。需要 GNU Arm 和 RISC-V 的汇编器及链接器，默认前缀为 `arm-none-eabi-` 和 `riscv-none-elf-`。可通过 `ARM_PREFIX`、`RISCV_PREFIX` 指定含路径的工具前缀。
