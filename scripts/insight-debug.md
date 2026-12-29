# 随扩展构建 Insight 调试引擎

`native/insight-debug.wasm` 随 VSIX 分发。安装扩展后无需 Rust、SDK、GDB 或单独运行的调试服务。调试器使用 Node 的 WebAssembly，单个会话拥有独立的 ELF 索引、寄存器和暂停栈。扩展只复用已编译的模块，不复用实例。

本次构建使用 `probex-insight` 的 `9b6ca7edf7534dc75fdc90e361b6ab145192ab5f`，按该仓库的 Rust 工具链配置安装 `wasm32-unknown-unknown`，并预先缓存 `web-debug/Cargo.lock` 的依赖。开发机还需 Node.js、Python 3 和 GNU patch。

```sh
python3 scripts/bundle-debug.py ../probex-insight
python3 scripts/package-preview.py
```

- `native/architectures.cjs` 按 ELF 机器类型确定寄存器顺序。RISC-V 使用 `x2` 作为 SP，Cortex-M 使用 `r13`，并向 Insight 的 ARM 上下文传递架构信息。两者共用 DWARF 索引、帧选择和表达式求值入口。
- 使用 Insight 的 `debug_image.rs`、`debug_image/`、`arm_context.rs` 和 `debug_eval.rs`。构建期间仅在临时目录中应用[类型和栈边界修正](insight-dwarf.patch)、[DWARF 声明与定义关联](insight-declarations.patch)、[DWARF 2 帧基址位置列表支持](insight-frame-base.patch)、[Arm 调用者寄存器恢复](insight-arm-frames.patch)和[任务指针识别](insight-task-roots.patch)，不会改动 Insight 工作区。更新上游时检查补丁是否仍有必要。
- 在 32 位和 16 位指令混排的代码中，返回地址向前 4 字节可能落在前一条指令中间。引擎首次加载 ELF 时同步反汇编索引中的所有合法指令起点。回溯时同时检查起点、指令长度和链接寄存器，避免误认半条指令。
- 构建脚本从 `native/cpu-registers.js` 生成 Arm 参数和变量寄存器的别名表。更新别名时重新运行脚本，确保复杂表达式与寄存器面板使用同一组名称。
- Cortex-M 的调用者按 CFI 还原帧基址。只传递可还原的非易失寄存器和 SP，避免把最内层的参数用于外层局部变量。异常帧与缺少 CFI 的调用边界不沿用当前寄存器。
- 构建时从 `native/rtos-kernels.cjs` 读取直接任务指针及配套内核符号。遇到多个候选内核时不猜测当前任务。使用间接结构的内核继续沿用 Insight 的类型与偏移量。
- [栈帧选择](insight-frame.rs) 将局部对象关联到其 DWARF 类型条目，并给求值器提供当前选中的帧。[WebAssembly 接口](insight-debug.rs) 负责数据传递，没有设备接口。
- [调试适配器](../native/debug-info.cjs) 保管当前停机的帧编号和变量引用。栈按选中内核的 RAM 地址读取，表达式只在缺少指定内存时请求补读。缓存随暂停切换。外层调用者不会把处理器当前寄存器冒充为历史寄存器。
- [桌面测试步骤](step-rtos/README.md) 覆盖真机回溯、展开变量、原生调试控制台、递归返回和 FreeRTOS、RT-Thread、ThreadX 的调度切换。
