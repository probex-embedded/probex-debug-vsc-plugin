# 使用 ACP 代理

## 如何选择模型

在 **调试记录** 输入框下方点模型名。ACP 是连接代理的协议。可用模型取决于 VS Code 和已配置的代理。常规调试无需配置模型。

| 入口 | 谁选择模型 | 如何确认 |
| --- | --- | --- |
| VS Code · 自动 | 优先选择支持工具调用的原生模型，其次是能力未知的模型，最后是仅文本模型。同组按 VS Code 返回顺序选择。 | 菜单显示当前首选项，实际选择看该轮回答。与 VS Code Chat 的选择相互独立，不会自动切换到 ACP。 |
| VS Code 具体模型 | 用户按提供方和模型 ID 选择 | 列表失效时提示重新选择。 |
| ACP · stdio 的代理默认 | 用户设置指定的程序选择 | 若代理报告当前模型，回答显示其名称。否则标明未报告模型 ID。 |
| ACP · stdio 的具体模型 | 用户点击「查询 ACP 模型」后选择 | 每次新建会话都要确认模型 ID，未确认时不发送问题和快照。 |
| 其他 ACP 提供方 | 扩展注册模型列表，用户选择 | 插件把所选 ID 交给提供方，实际路由由提供方负责。 |
| 本地快照 | 无模型 | 使用内置规则解释已有快照。 |

回答上方显示本轮提供方和模型，悬停查看标识。名称和标识来自接口，无法独立证明云端最终执行的模型。low 和 high 表示推理档位。选择 ACP 后重新载入窗口需要再次选择。

## 直接使用 VS Code 主 Chat 选中的模型

在可信工作区启动 ProbeX 硬件调试，加载匹配的 ELF。在支持扩展工具的 VS Code Chat 中选择模型和工具，输入「#probeXLive 这台电机现在有什么异常？」。每题首次搜索生成独立标识，后续搜索、点读、采集和校验都要带回此标识。目标或停机状态改变后需重新搜索。点读最多 32 个变量，运行或仅附加时可采集最多 8 个通道。采集会更新空闲示波器，正在采集时不会抢占。工具不提供写入、暂停或复位操作。

每次成功采集后，插件自动核对该窗口各通道的范围及可推导事实。诊断问题还要求模型调用 `verify`，按窗口编号、信号和检验项逐条提交。插件从本题原始采样计算读数、周期和同窗比较，保留通过项，返回驳回原因和缺失的同窗证据。模型可以补采并只提交修正项，最多三次校验。首次通过后冻结本题波形，允许模型在三次限额内继续逐条核对同一批证据。达到上限或创建十分钟后标识失效。点读不能充当波形证据。

相电流误差只能在同一窗口与该相自己的指令比较。静止时各相幅值可以不同。仅凭这个差异不能判断缺相、偏置或接线问题。某相全程为零时，插件检查指令变化、另两相响应和三线制电流反推。验证静止工况时，还要在同一窗口核对转速与测速计数。

在 **输出 → ProbeX Live** 中查看工具调用、逐条计算和分隔线内的最终核验稿。校验结束后，工具按窗口生成文字，要求主 Chat 原样转述。不同窗口的事实分别列出。主 Chat 自行决定是否调用工具并撰写最终文字。只有报告内的条目经过校验，未出现校验记录、未解决的证据缺口和模型自行扩展的结论均不能视作验证通过。原有 `#probeX` 仅读取缓存。如果主 Chat 未提供扩展工具，请在 ProbeX 调试记录中选择支持工具调用的原生模型。

## 连接 stdio 代理

在 VS Code **用户设置**中将 `probex.acpCommand` 写为字符串数组，首项为本机代理的可执行文件路径，其余项逐个传入。将示例路径和参数替换为该代理实际支持的启动方式。

```json
{
  "probex.acpCommand": ["/absolute/path/to/agent", "--acp"]
}
```

配置立即生效，清空数组即可移除此入口。打开菜单不会启动代理。点击 **查询 ACP 模型** 会启动配置的程序，执行初始化和会话创建，传递工作目录及空的 MCP 服务器列表，不发送提示词、调试数据或历史。代理可能自行访问网络。只在信任的工作区使用可信命令。

支持 [ACP v1 会话配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options) 的代理可通过 model 选择器提供平铺或分组的候选项。模型切换使用 session/set_config_option。每次工具往返都重新建会话，优先确认模型，再协商推理档位。确认失败时停止，不改用其他模型。只提供默认入口的代理可通过自身配置选择模型。

提问时会发送当前调试摘要和选定的对话上下文。自动入口按解析到的提供方和模型隔离历史。stdio 无法确认模型时不自动携带往轮问答，本题的工具结果仍用于本题。取消问题会发送取消通知并关闭进程。

代理需预先完成自身认证。ProbeX 不向代理提供终端、文件操作或探针控制接口，权限请求返回取消。代理进程仍以本机用户身份运行，工作目录默认为本地工作区。请使用可信代理并了解其数据处理方式。

## 通过已有在线网关使用 DeepSeek V4.1 Flash

仅适用于已配置 Claude CLI 用户级网关、且网关接受 `deepseek-v4.1-flash` 的环境。将插件目录中的 `native/deepseek-acp.cjs` 复制到可信的固定位置，按本机实际路径配置 Node、脚本和 CLI。无需把密钥写入 VS Code 或工程。

```json
{
  "probex.acpCommand": ["/usr/bin/node", "/absolute/path/to/deepseek-acp.cjs", "/usr/bin/claude"]
}
```

在调试记录中打开模型菜单，点 **查询 ACP 模型**，选择 **DeepSeek V4.1 Flash**。查询只展示代理声明的模型，首次提问才访问网关。每次请求指定同一模型，CLI 回执 `modelUsage` 缺失或包含其他模型时拒绝该回答。CLI 内置工具已关闭，采集由 ProbeX 使用当前调试连接执行。普通提问的调试摘要、对话上下文和工具结果会经 CLI 发给已配置的在线服务。请先确认数据适合外发。

## 由其他扩展注册提供方

仍可通过同一扩展宿主注册其他 ACP 桥接对象，提供方自行管理认证和会话。

## 接口

```ts
import * as vscode from "vscode";

interface AcpAdapter {
  listModels(): PromiseLike<Array<{ id: string; name: string }>>;
  stream(request: {
    model: string;
    messages: Array<{role: "user" | "assistant"; text: string}>;
    token: vscode.CancellationToken;
  }): AsyncIterable<string> | PromiseLike<AsyncIterable<string>>;
}

interface ProbeX {
  registerAcpProvider(id: string, adapter: AcpAdapter): vscode.Disposable;
}

export async function registerBridge(
  context: vscode.ExtensionContext, adapter: AcpAdapter
) {
  const ext = vscode.extensions.getExtension<ProbeX>("ProbeXEmbedded.probex-debug");
  if (!ext) return;
  const probeX = await ext.activate();
  const registration = probeX.registerAcpProvider(context.extension.id, adapter);
  context.subscriptions.push(registration);
}
```

- 提供方 ID 由字母、数字、点、连字符和下划线组成，最多 96 个字符。同名注册需要先撤销。菜单显示 `ACP · 提供方 ID`，模型 ID 在各自提供方内唯一。
- 注册只保留对象引用。受限模式不会调用适配器。用户打开模型菜单时查询模型清单，不发送调试数据。请让 `listModels()` 返回本地已有清单，三秒未返回时该提供方会显示为暂时不可用。
- 用户明确选中提供方并提交问题后，`stream` 接收文本形式的快照摘要、用户选中的引用、同一模型最近三轮问答与当前问题。可包含源码、内存、RTT 文本和波形统计。请向用户说明由谁处理这些信息以及它们是否会离开本机。
- 接口使用文本。提供采样工具时，代理可单独返回一条 JSON 消息，例如 `{"tool":"probex_capture","rate":10000,"count":256}`。插件按本轮提供的工具列表执行请求，继续调用同一提供方的 `stream`，传入此前的观测结果或错误。每轮最多调用 8 次工具。代理可先请求 `{"tool":"probex_search","query":"speed"}`，再用 `names` 指定变量读取或采集。内置 stdio 适配器为每次请求新建代理会话。代理拿不到探针句柄。提供方自行处理流取消。取消提问、调试会话切换或撤销当前注册后，迟到的分片会被丢弃。重新注册后需要重新选择模型。

## 验证范围

仓库的 `scripts/lm-fixture` 是独立的桌面测试扩展，分别注册 VS Code 模型和本地桥接对象，回显同一份快照的窗口编号与通道名。它不随 VSIX 分发。这个测试只覆盖扩展之间的交接、模型选择和流式文本返回。实际对接 ACP 服务时还需要验证该提供方的协议实现和授权行为。


### 工具请求兼容

优先输出单独的 JSON 对象。插件也识别单独的 JSON 代码块，以及在明确说明即将检查后独占一行或一个代码块的单条请求。混合正文只接受查找变量、读变量、采波形和回看原始点。直接读取 RAM 或 RTT 需要独立请求。正文意图识别使用中英文规则，不能保证理解任意表述。检测到示例、引用、多个请求或未提供的工具时不执行混合请求。

参数可直接放在顶层，也可统一放在 args 或 arguments 中，不能混用。工具请求正文上限为 2048 个字符，插件最多暂存 16384 个字符判断上下文。成功识别后，插件把规范化的请求和真实执行结果交回同一模型，避免把执行前的猜测当作最终回答。每轮最多八次工具调用。

电机诊断对已验证项目做增量保留。初始八次工具调用之外，验证修正阶段有四次额外调用预算，最多两次修正。probex_read 一次可点读最多 32 个不同的 ELF 变量。点读不保证同步，多于八个变量时不返回该组合的波形频率。probex_capture 仍要求最多八个通道，不能将多组点读视作同一采样窗口。

### 在线电机诊断的推理档位

插件在每次提问开始时重置策略。启用 `probex.adaptiveReasoning` 时，电机诊断默认请求 low。若相邻两个有效采样窗口有同一未解决项，或逐项校验退回错误，下一次推理请求 high。每次提问最多升档两次，不切换模型。普通问答不带该选项。

- 注册式 ACP 适配器可从 `stream({model,messages,token,effort})` 读取可选的 low 或 high。
- 内置 stdio 客户端只对 session/new 明确提供 low 和 high 的推理选择项调用 session/set_config_option。识别 thought_level 类别或 reasoning_effort、reasoningEffort、thought_level 标识。没有兼容选项或设置被拒时，沿用提供方设置。确认 high 后等待首个非空正文最多 30 秒，超时取消当前请求，在同一代理中新建推理会话、携带原有证据请求一次 low。收到部分正文后不重放，不重启调试器，不重做已执行的工具调用。
- VS Code 原生工具模型使用提供方自定义的 modelOptions。仅在提供方支持字符串 low 和 high 时，把 `probex.vscodeReasoningOption` 设为对应键名 reasoning_effort、reasoningEffort 或 effort。默认留空。该设置作用于所选 VS Code 模型，切换到不兼容模型时请留空。超时和取消由提供方处理。

请求档位不能证明服务端实际推理量。关闭自适应后，插件不再指定档位。

启用提前收敛且提问属于电机概况时，模型观测省略重复的 edges、addresses、types、coverage 和 finalContract，保留各窗的 columns、统计、首尾样本、结构化证据和时序信息。availableChecks 表示插件已在本会话 ELF 中核实相关缺口所需变量可用于通道规划，不代表采样已经成功。进入结论阶段的请求不再提供工具，模型仍需提交 claims，插件继续用原始数据核对。

相邻窗口的待核实项减少时优先保持 low，避免正在缩小的缺口反复升档。当未解决项数量没有下降且有相同缺口时才触发此类升档。校验退回具体判断仍可独立触发升档。
