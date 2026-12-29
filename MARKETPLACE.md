# ProbeX Debug

Debug Cortex-M and RISC-V firmware in VS Code. Set a breakpoint in C or C++, follow the matching instruction, and inspect the registers and memory behind it. The ProbeX runtime and Insight ELF/DWARF engine ship with the extension. No external GDB server is required.

**0.1.0 Public Preview** · Windows x64 and Linux x64 · VS Code 1.85+ · English and 简体中文

## From a source line to a register

Press **F9** to set a breakpoint and **F5** to continue. When the processor stops, compare the highlighted line with its disassembly. Select a frame in Call Stack to inspect locals and Watch expressions. Use **F10** to step over a call or **F11** to enter it.

![HPM5151 stopped at main.c line 75 with the matching instruction and RISC-V registers](docs/marketplace/breakpoint.png)

**Mixed** shows source lines alongside their instructions by default. Click **Follow** to pin the view while inspecting a function. Click **Pinned** to follow the program counter again. **Step** advances one instruction, even when the source line stays the same.

![Pinned Mixed view at sample_tick with PC and Step controls](docs/marketplace/toolbar.png)

## Switch cores and locate faults

Select a session in **Call Stack** to inspect its registers, Watch expressions and source. Here the M85 and M33 are stopped on the same board, with the M33 selected.

![Titan Mini with the Cortex-M33 selected and both cores in Call Stack](docs/marketplace/multicore.png)

Set `"catchFaults": true` in a supported Cortex-M launch configuration to inspect the exception and locate the faulting instruction when the saved frame and symbols are available.

![Cortex-M85 fault details and the instruction at controller.c](docs/marketplace/hardfault.png)

## Inspect a running board

Choose **Attach to Running Target** to connect without downloading firmware or automatically halting the processor. On targets that support live reads, request a memory range or inspect an RTT stream. If the connection drops, reconnect the same probe and choose **Reattach to Last Target**.

![Reading 128 bytes of SRAM while the STM32F103ZET6 continues running](docs/marketplace/reattach.png)

## Find out what happened between stops

- Plot sampled variables in the oscilloscope and compare signals over time.
- Open **Timeline** in the ProbeX panel to capture or replay SystemView events. Measure an interval with two cursors and inspect task switches and interrupts.
- Inspect CPU registers and SVD peripheral fields separately. Open multiple memory views for independent comparisons.
- Optionally share a selected interval or debug context with a configured VS Code language model. Review what you share with your model provider. Debugging works without an AI account.

## Upgrading from a local preview

Disable the older preview extension before installing `probex-embedded.probex-debug`. Keep your project configuration. If you relied on remembered connections, select the probe and ELF once in the new extension.

## First session

1. Connect a supported ProbeX probe to a powered target. Open your project in VS Code.
2. Open the Command Palette and search for **ProbeX**. Select your probe, device and core.
3. Choose **Attach to Running Target** to observe existing firmware, or **Program and Debug** to program the board. Select the matching ELF with debug information for source-level debugging.

Windows requires WinUSB. Linux requires USB permissions. Your project supplies its own build toolchain. Flash programming, software breakpoints and live access depend on the device, firmware and available algorithms. RTOS inspection requires matching symbols. SystemView capture requires an instrumented application.

## 中文快速入门

连接探针和已供电的目标板，打开工程，按 **F1** 搜索 **ProbeX**，选择探针、设备和内核。

- **仅附加到运行中的程序**不会自动停核或下载。可先连接，随后加载与固件一致的 ELF 查看符号。
- **下载并调试**会写入目标。插件按 ELF 加载段和目标内存映射选择写入方式。按 **F9** 设置断点，**F5** 继续，**F10** 单步跳过，**F11** 单步进入。
- 在左侧查看外设，在右侧对照核寄存器。从底部 ProbeX 面板打开内存、示波器、RTT 或时间线。界面语言可随时切换。

[User guide / 使用手册](docs/USER_GUIDE.md) · [Release notes](CHANGELOG.md) · [BSD-3-Clause](LICENSE) · [Third-party notices](THIRD_PARTY.md)
