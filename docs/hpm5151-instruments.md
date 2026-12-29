# ProbeX 0.4.0 · HPM5151 真机仪表验证

**通过。** 在独立配置中安装 VSIX，从探针选择、RAM 下载、断点和单步进入同一个真机会话。使用 VS Code 调试接口和 `vscode.lm.invokeTool` 核对数据。最终运行共 7 次停机、36 窗、17,664 组双通道样本，ProbeX 返回的迟到帧累计为 0。退出后恢复了原程序。

![HPM5151 双通道实采、下降沿触发、双游标](hpm5151-instruments/scope.png)

## 数据来源

[选择页](hpm5151-instruments/probe.png)绑定 ProbeX OB `PXOB-8B645F04` 与 HPM5100EVK，JTAG 10 MHz，Hart 0，ProbeX 隧道协议 1.31。按 HPM SDK 板型定义选择 HPM5151xPEx，在线核对 JTAG IDCODE `0x1000563D`、ROM API 版本 `0x56010400` 和系列标识 `0x11000230`。

[板端程序](../hpm5151-demo/main.c)的 ELF SHA-256 为 `aee46e26de8ffbc2d5d722fecab4054abe6ac03919396ea9e62bc92d2535e992`。ILM 从 `0x00030000` 起 360 B，DLM 从 `0x00210000` 起 832 B，分段下载和回读校验。程序按 CPU 周期计数生成 `triangle` 和 `square`，写入 `0x00210008` 与 `0x0021000C`。示波器显示这两路 RAM 变量，数值范围 0–4095，无外部模拟电压测量。

| 功能 | 实际验证 |
|---|---|
| [寄存器](hpm5151-instruments/registers.png) | 每次停机通过一次寄存器组读取获得 PC、x0–x31 和 8 个 CSR。调试控制台、原生变量视图及 Chat 共用同次停机数据。运行时显示上一次停机编号。 |
| [内存](hpm5151-instruments/ram.png) | 通过 SBA 成块读取 ILM、DLM。使用 128 B 窗口跳转到 `0x00210020`，解出 `SEGGER RTT`，运行中再次刷新校验。 |
| [SEGGER RTT](hpm5151-instruments/rtt.png) | 限定在 ELF 符号 `_SEGGER_RTT` 指向的控制块查找终端，避免选中原固件的其他终端。通道 0 上行 512 B、下行 128 B。采样同时发出 `ProbeX 回显 04` 加换行，确认写入 17 B，收到相同 UTF-8 内容和板端计数器日志。 |
| [周期采样](hpm5151-instruments/sampling.png) | 调用 `probex_periodic_dump` 的 RISC-V 0x2D 路径，严格定时，单次读连续两个小端 u32，按探针 360 MHz 计数器计算相对时间。 |
| [示波器](hpm5151-instruments/stream.png) | 双通道逐窗刷新。停止采集后对方波使用阈值 2048 的下降沿定位，检查游标、缩放与 CSV。第 36 窗三角波与方波估算频率均为 381.36 Hz。 |
| [协议加速](hpm5151-instruments/protocol.png) | 会话报告了寄存器批处理、SBA、RTT 上下行和周期区域采样等能力。面板统计成功的操作次数和数据量，未将其换算成 USB 包数或加速倍数。 |
| [AI 共享](hpm5151-instruments/ai-live.png) | 测试扩展调用实际的 `probex_debugSnapshot` 工具。运行中 `last_stop` 保存历史寄存器，`instruments` 提供内存、RTT、实测样本与统计。最新窗口到 #16 时 `cited` 仍指向 #10。#36 的 CSV、面板快照和 Chat 工具均返回相同的 512 行。 |

## 采样证据

| 窗口 | 实测频率 | 双通道样本组数 | 首末点时间差 | 迟到帧 |
|---|---:|---:|---:|---:|
| [#1](hpm5151-instruments/window-5000.json) | 5 kHz | 256 | 51.00 ms | 0 |
| [#3](hpm5151-instruments/window-20000.json) | 20 kHz | 256 | 12.75 ms | 0 |
| [#36](hpm5151-instruments/window-10000.json) | 10 kHz | 512 | 51.10 ms | 0 |

前 3 窗各 256 组，随后连续刷新 33 窗，每窗 512 组。各窗时间轴独立，窗口之间存在数据传输和轮询间隔。触发在采集完成的窗口内定位。右侧双游标测量的是选中采样点的间隔，频率估值使用多次同向过阈值的间隔。

[原始 CSV](hpm5151-instruments/scope.csv) · [VS Code 工具与调试记录](hpm5151-instruments/test-log.jsonl) · [调试适配器](../native/hardware-adapter.cjs) · [采集实现](../native/instruments.cjs)

## 复现

需要本地 probex-mcp、Linux VS Code、Playwright 和 xvfb-run。运行目录为仓库根目录，`VSCODE_HOME` 默认为 Snap 安装目录。确保对应 OB 已释放。脚本在独立的 VS Code 用户目录内安装 VSIX，截图与原始记录保存在它打印的目录。

```bash
npm test
npm run vsix
export PROBEX_MCP_PATH="$(realpath ../probex-host-tools/target/debug/probex-mcp)"
export PROBEX_HIL_PROBE=PXOB-8B645F04
xvfb-run -a -s "-screen 0 1760x1080x24" node scripts/hil-vscode.cjs
```

[测试脚本](../scripts/hil-vscode.cjs)使用 [VS Code 工具观察器](../scripts/hil-tool/extension.cjs)读取测量结果。原程序运行于 Flash，测试只覆盖上述两段 RAM。正常结束后回写并校验这两段 RAM、PC、x10–x15 和 mstatus，读取 Hart 0 状态为 running。外设时钟未回滚。测试没有连接云端模型，面板文字答复由本地规则生成。
