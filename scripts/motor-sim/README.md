# ProbeX Debug 电机信号演示

在 HPM6E00EVK 的 HPM6E80 Hart 0 上运行 RAM 固件。程序按台架 500 MHz 周期计数器以 50 µs 步长模拟速度 PI、电流滞后、负载、惯量与阻尼，按转速积分四对极电角度，生成 A–B–C 相电流。每次收到 0–5 的命令都会重新建立相同的 1500 rpm 初始稳态。负载阶跃以 120 ms 为周期切换，振荡由 12.5 Hz 扰动产生，A 相测量偏置为 +600 mA。模型不输出 PWM，母线和温度是简化估算。用于验证调试采集与诊断流程，不用于电机参数估算。

要复现 VS Code 主 Chat 的 `#probeXLive` 盲测，请按[真机报告与复现步骤](../../docs/validation/main-chat/README.md)操作。下文自动化脚本的 `--blind` 走 ACP，`--native-tools` 直接测试工具接口，两者均不检查主 Chat 最终显示的回答。

## 手动演示

1. 在仓库根目录执行 `sh scripts/motor-sim/build.sh`。需要 RISC-V GCC，可将 `CROSS_COMPILE` 设为包含目录和尾部连字符的工具链前缀。
2. 在 ProbeX Debug 中选择 HPM6E00EVK、实际探针和 `outputs/motor-sim/motor.elf`，确认仅下载到 RAM。下载替换当前运行现场，结束调试会复位运行板上程序。只在可中断的测试板上操作。
3. 继续运行，在 SEGGER RTT 下行输入数字并回车。收到 mode= 加对应数字后，在 ProbeX Chat 询问「这台电机现在有什么异常？」。选择支持工具调用的 VS Code 模型或 ACP 代理。
4. 输入 0 恢复正常。其他值依次为 1 负载阶跃、2 B 相缺相、3 转速振荡、4 堵转、5 A 相传感器偏置。

## 自动演示

本地台架需要 Linux 桌面、VS Code、Playwright、可用的 ProbeX Lite 和工作区的 scripts/hil-tool 测试辅助扩展。将 Playwright 安装目录加入 NODE_PATH，先构建固件，再执行以下命令。将序列号和输出目录替换为实际值。

```sh
python3 scripts/package-preview.py
node scripts/motor-sim/demo.cjs PXLITE-SERIAL
node scripts/motor-sim/report.cjs /tmp/probex-hil-motor-XXXXXX
```

演示在临时 VS Code 配置中运行。diagnostic.cjs 是本地 ACP 规则测试程序，只解析工具返回的实测数据，不调用在线模型。工况切换通过 GUI 的 RTT 下行实现，Chat 工具不具有写入能力。结果和离线截图回放保存在 outputs/motor-sim。

## 真实模型盲测

可在已配置并登录 Claude CLI 的本地台架执行以下命令。模型由本机 CLI 的用户设置决定，可能产生模型调用费用。仅在确认允许把仿真信号发给该提供方后运行。

```sh
node scripts/motor-sim/demo.cjs PXLITE-SERIAL --blind
node scripts/motor-sim/session-report.cjs /tmp/probex-hil-unguided-XXXXXX outputs/motor-session-retest
```

测试在同一个 VS Code 调试会话中随机排列六种工况，通过 RTT 注入。每轮使用相同的问题。测试专用的 blind.cjs 只向模型提供本轮的搜索、读取、波形、原始点工具说明和仿真观测，过滤掉模式编号、历史问答、控制台、源码和探针信息。模型选择工具、变量、采样率和长度。每轮最多八次工具调用。测试不向模型提供候选标签、分类阈值或参考答案。

在 outputs/motor-session-retest/demo.html 查看每轮截图、工具参数及模型原文。以注入的信号特征核对主要结论，单独记录有歧义的根因和误判。测试仅使用合成信号，不验证真实电机的机械或电气故障原因。

模型使用与插件一致的通用证据要求，存在其他解释时自主选择变量验证，不指定诊断步骤。没有变量白名单，不预设采样通道或建议参数。工具契约列出合法点数，读取结果包含设备支持的速率。模型可以只读快照，也可以自主采集。盲测桥记录原文和解析结果，在检查允许的工具后原样转发。插件把嵌套 args 或 arguments 展开到顶层。无效、空白或占位回答会在原会话重试，错误诊断不重测。不支持续跑或跨会话拼接。报告检查单次启动、工况回执、每轮问题及模型原文、窗口与原始采样数据。请保留原测试目录以便追溯。

## 离线回归

使用上一轮含有混排 state 请求和完整变量表的历史记录。通过真实控制器和变量搜索代码，使用离线适配器分片输入历史回答。将结果作为报告第三个参数可在独立区域查看回归记录。

```sh
node scripts/motor-sim/replay-call.cjs outputs/motor-session-retest/provider.jsonl > /tmp/probex-call.json
node scripts/motor-sim/session-report.cjs /tmp/probex-hil-unguided-XXXXXX outputs/motor-acp /tmp/probex-call.json
```

## 观测链路压力测试

在已有匹配 ELF 的运行中硬件上，从仓库根目录运行 `node scripts/hil-chat.cjs 探针序列号 ELF路径 板卡名 变量名片段 轮数`。脚本只附加一次，抽查四处代码后，用确定性模型替身重复执行搜索、读取、两次采样、原始点回看和 RAM 读取。每轮验证同一 MCP 客户端、窗口递增、历史范围及六次成功调用。此脚本不测试模型推理。

## 从归档复核

保留报告目录中的 JSON、JSONL 和截图，就可以在没有原台架临时目录的情况下重建报告。使用单独的输出目录。若原报告附有离线回归，传入同一份 replay.json，否则省略最后一个参数。

```sh
node scripts/motor-sim/session-report.cjs outputs/motor-acp outputs/motor-rebuilt outputs/motor-acp/replay.json
cmp outputs/motor-acp/demo.html outputs/motor-rebuilt/demo.html
```

重建只验证存档内部的一致性。报告中的 build 和 ELF 标识对应采集时的程序，当前版本的硬件验证需要重新运行台架测试。

## 使用 Codex CLI 指定盲测模型

在已登录 Codex CLI、允许发送仿真数据的台架上，可使用以下命令。模型名称需在本机账户可用，调用会消耗配额。省略 --model 时沿用 Claude CLI。

```sh
node scripts/motor-sim/demo.cjs PXLITE-SERIAL --blind --model="${MODEL_ID:?请先设置可用的 GPT 模型 ID}"
```

每次请求使用独立的临时空目录、只读沙箱和临时会话。桥接程序只接受单条模型消息，遇到额外工具事件会拒收该次响应。记录中的型号是传给 CLI 的请求型号。不同客户端附带的系统指令、耗时和额度可能不同。

比较时同时核对 RTT 回执和实际波形。旧固件从堵转直接切到 B 相缺相时，模拟转子可能保持静止。此时标记为混合工况，单列复核，不能只凭静止时 B 相读数为零确认缺相。

## 状态切换与复合工况对照

主盲测仍是随机排列 0–5 的六轮。专项会话单独运行，固定依次注入 4 单纯堵转、6 堵转叠加 B 相开路、7 堵转叠加 B 相采样卡零、8 速度和电角度遥测冻结。两组都每轮独立提问，不向模型提供模式号。专项对照不能作为六轮主盲测的补测数据。

```sh
node scripts/motor-sim/demo.cjs PXLITE-SERIAL --blind --compound
node scripts/motor-sim/session-report.cjs /tmp/probex-hil-unguided-XXXXXX outputs/motor-compound
node scripts/motor-sim/verify-evidence.cjs outputs/motor-compound
```

基础模式 0–5 重置速度、积分器、电流、相位、测速累计和计时，包括重复命令。motor_prior_rpm 为初始稳态的 1500 rpm。专项模式 6–8 保留运动历史，motor_prior_rpm 记录切换前的遥测转速。motor_transition_ms 表示切换后经过的时间。motor_tach_edges 模拟每机械转 60 个测速脉冲，和电角度源自同一仿真转速。模式 8 仅冻结上报的转速与电角度，速度环继续使用内部速度，并非真实编码器失效的完整模型。

所有零速状态都在仿真相电流中加入同样的 50 Hz、约 180 mA 峰值的小信号分量，与平均转矩解耦。没有 PWM、外设或真实电机注入。三相指令以 motor_i?_cmd_ma 导出。模式 6 中 B 相通路断开，A、C 相保持反向；模式 7 中只有 B 相的读数被置零，C 相仍按未失真的 B 相计算。因此两种情况的电流和不同。这是仿真假设，真实设备若用两相重构第三相，三相和不能作为独立证据。

同一窗口的 evidence.motion 和 evidence.phaseSums 来自模型实际选择的通道。未采集的量不补值，单个零点、所有相都不变或无有效激励时，不能据此确认断相。没有主动测试或写硬件的 Chat 工具。

速度环默认投入。speed_loop_enabled 控制 PI 分支，speed_loop_feedback_rpm 是计算速度误差使用的内部反馈，motor_iq_cmd_ma 是送到电流响应模型的限幅后指令。它们不编码注入工况。遥测冻结时内部反馈仍更新。三者与其他变量一样按需发现，测试脚本不指定采样通道。内部反馈与测速计数共享仿真速度源，不能等同于两个独立的物理传感器。

使用结构化回答的盲测里，provider.jsonl 保留每次模型候选与下一请求中携带的 repairs。回放生成器逐次使用当时已完成的本轮原始窗口重放核验，检查拒绝理由、被退回的原稿及最终显示文本。展开“查看模型候选、校验理由和补采过程”可区分模型选择和插件生成的解释。评分时分别核对主现象、根因和证据范围。仅通过格式或谓词校验不能直接记为工况识别成功。

逐项复核版本中，review.json 的 previous、accepted 和 rejected 分别记录沿用数量、累计去重的已核实判断和本次不合格项。每次重放只载入当时已返回的窗口。claims.csv 包含之前提交且沿用的判断，comparisons.csv 从原始行重新计算同窗误差与容差，列出模型明确比较的信号以及能配对的电流和指令。within 与 tracking 分别检查逐点上限和动态偏差，两项可得出不同结论。

定向补采版在每个有效窗口返回后向模型报告实际触发的证据缺口。测试端不提供工况提示、采样参数或预选通道。初次观测后插件会根据波形列出需要同窗核实的信号。这属于诊断反馈，区别于完全没有后续反馈的模型测评。回放中的“逐窗复核”和 evidence-review.json 保留每次状态变化。session-report.cjs 按每个窗口到达时已有的数据重放检查，并与发送给模型的内容比对。

### 在线模型推理档与稳定性

可为 demo.cjs 的盲测指定 --effort=adaptive、low、medium 或 high，默认 low。adaptive 在 session/new 发布推理档位选项，必须经插件配置后才会发起模型请求。策略见 [插件 ACP 文档](../../docs/acp.md)。固定档位测试不提供该选项。桥接程序负责向 CLI 传递档位，格式失败时给出语法反馈，同一桥接请求最多尝试三次，自适应模式下重试用 low。provider.jsonl 的 configured 为插件协商结果，effort 为本次 CLI 请求档位，两者均不能证明服务端计算预算。

使用 node scripts/motor-sim/session-metrics.cjs 目录1 目录2 输出各轮耗时、重试、失败调用、点读数量及窗口数。耗时从进入本轮 Chat 提问到界面核验完成，包含失败尝试及插件显示开销，不含调试启动。

### 三轮在线验证

依次执行三组 `--blind --effort=adaptive` 和 `--blind --effort=adaptive --compound`，独占同一探针，每次等待前一调试会话退出。分别运行 session-report.cjs 和 verify-evidence.cjs，按运行顺序输出到同一目录下的 run-1 至 run-6。再执行以下命令生成汇总，网页验证需要 Playwright 和本机 Chrome。

```sh
root=outputs/online-adaptive
node scripts/motor-sim/session-metrics.cjs "$root"/run-* > "$root"/metrics.csv
node scripts/motor-sim/series-report.cjs "$root"
CHROME=/usr/bin/google-chrome node scripts/motor-sim/verify-replay.cjs "$root"/run-*
```

series-report.cjs 只在采集结束后读取报告，按中文输出中的主症状、相互冲突的判断、未补齐的证据评分。打开 index.html 查看每题，点击工况跳转至原始回放。评分对本例固件和中文版输出有效，未衡量真实设备的根因诊断能力。模型请求时间来自 CLI，包含进程开销、网络、重试和响应等待。其余耗时包括工具调用与界面核对。


## 工况隔离回归

在仓库根目录执行以下命令。主机测试编译同一份固件循环，替代计时器和 RTT 输入。每轮运行 24000 个仿真步，对比六种前序模式下六种目标模式的逐点输出，并检查缺相时的转速、测速脉冲和 B 相电流。

```sh
cc -O2 -Wall -Wextra -Werror scripts/motor-sim/isolation-test.c -o /tmp/probex-isolation
/tmp/probex-isolation
node scripts/motor-sim/demo.cjs PXLITE-SERIAL --blind --isolation --model="${MODEL_ID:?请先设置可用的 GPT 模型 ID}"
```

--isolation 固定按堵转、B 相缺相、负载阶跃、转速振荡、A 相偏置、正常运行的顺序执行。所有模型使用相同顺序，桥接程序不向模型发送顺序或前轮问答。普通 --blind 仍随机排列。复核时应检查第二轮转速恢复、B 相持续为零且 A/C 相有变化，并保留缺少相应波形的记录。
