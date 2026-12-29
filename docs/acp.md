# 使用 ACP 代理

默认模型仍由 VS Code 提供。内置的 ACP 客户端可直接连接支持 ACP v1 标准输入输出的代理。代理及其模型服务按需配置，常规调试不依赖它们。

在 VS Code **用户设置**中将 `probex.acpCommand` 写为字符串数组，首项为本机代理的可执行文件路径，其余项逐个传入。将示例路径和参数替换为该代理实际支持的启动方式。

```json
{
  "probex.acpCommand": ["/absolute/path/to/agent", "--acp"]
}
```

配置立即生效。仅在模型菜单选择 **ACP · stdio** 后主动提问才会启动进程。每次提问建立独立会话，发送当前调试摘要和选定的对话上下文，流式展示文本。取消问题会发送取消通知并关闭进程。清空数组即可移除此入口。

代理需预先完成自身认证。ProbeX 不向代理提供终端、文件操作或探针控制接口，权限请求返回取消。代理进程仍以本机用户身份运行，工作目录默认为本地工作区。请使用可信代理并了解其数据处理方式。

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
  const ext = vscode.extensions.getExtension<ProbeX>("probex-embedded.probex-debug");
  if (!ext) return;
  const probeX = await ext.activate();
  const registration = probeX.registerAcpProvider(context.extension.id, adapter);
  context.subscriptions.push(registration);
}
```

- 提供方 ID 由字母、数字、点、连字符和下划线组成，最多 96 个字符。同名注册需要先撤销。菜单显示 `ACP · 提供方 ID`，模型 ID 在各自提供方内唯一。
- 注册只保留对象引用。受限模式不会调用适配器。用户打开模型菜单时查询模型清单，不发送调试数据。请让 `listModels()` 返回本地已有清单，三秒未返回时该提供方会显示为暂时不可用。
- 用户明确选中提供方并提交问题后，`stream` 接收文本形式的快照摘要、用户选中的引用、同一模型最近三轮问答与当前问题。可包含源码、内存、RTT 文本和波形统计。请向用户说明由谁处理这些信息以及它们是否会离开本机。
- 接口仅返回文本，没有调试命令、探针句柄、文件或工具调用入口。提供方自行处理流取消。取消提问、调试会话切换或撤销当前注册后，迟到的分片会被丢弃。重新注册后需要重新选择模型。

## 验证范围

仓库的 `scripts/lm-fixture` 是独立的桌面测试扩展，分别注册 VS Code 模型和本地桥接对象，回显同一份快照的窗口编号与通道名。它不随 VSIX 分发。这个测试只覆盖扩展之间的交接、模型选择和流式文本返回。实际对接 ACP 服务时还需要验证该提供方的协议实现和授权行为。
