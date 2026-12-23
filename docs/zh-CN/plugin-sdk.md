# ELO 插件 SDK 与自定义 Agent

[English](../en/plugin-sdk.md)

## 编写插件

`@elo/plugin-sdk` 0.1.0 对应 ELO 插件 API v1。[SDK 快速入门](../../packages/plugin-sdk/README.md)包含完整的 MCP 工具、Worker 入口、构建命令和本地测试示例。SDK 提供 ESM 模块和 TypeScript 类型声明。ELO 桌面端 [`PluginService`](../../src/main/plugins/plugin-service.ts) 同时发现随应用打包的第一方插件以及安装在 `<userData>/third-party-plugins/` 下的第三方插件（每个第三方插件需位于与非保留 `<publisher>.<id>` 标识匹配的独立目录中，并具备批准全部声明权限的安装审批记录 `.install-consent.json`）。

| 入口 | 用途 |
| --- | --- |
| `@elo/plugin-sdk/manifest` | 用 `validatePluginManifest` 校验解析后的 JSON，获得规范化的清单或校验错误。 |
| `@elo/plugin-sdk/worker` | 用 `definePlugin` 和 `defineMcpTool` 定义插件及其 MCP 工具，用 `runPluginWorker(plugin.activate)` 接入子进程 IPC。 |
| `@elo/plugin-sdk/panel` | 在浏览器端用 `createPanelBridge()` 封装 ELO 注入的 `window.moshi` 接口。 |
| `@elo/plugin-sdk/testing` | 用 `createMockPluginHost` 在内存中启动和测试 Worker 的处理函数。 |

把 `moshi-plugin.json`（第三方插件亦可使用 `elo-plugin.json`）、构建后的 Worker 和可选面板资源放在同一个插件目录中。清单保留 `engines.moshi`、`pluginApi: 1` 和 `execution: "trusted-worker"`。命令、定时任务、面板、设置、MCP 工具和技能在 `contributes` 下声明。MCP 工具需要 `mcp:provide` 能力，声明参数结构和 `readOnly` 标记，并返回 `{ text, isError? }`。远程提供工具时声明 `remote: "read"` 或 `remote: "write"`。远程写操作还需要 MCP 服务端授权。

面板通过 `bridge.plugin.request(name, input, { timeoutMs })` 调用 Worker 的 `handlePanelRequest`，通过 `bridge.plugin.on(event, listener)` 订阅事件，调用返回的函数可取消订阅。Worker 用 `host.panels.post(event, payload)` 发送事件。Shell 接口提供语言设置，调用 `openExternal` 和 `openSettings` 需要用户操作。面板请求体限制为 64 KiB，返回值限制为 1 MiB。

## Worker 隔离与权限

ELO fork Worker 时只从父进程传入 `PATH`、`HOME`、`TMPDIR`、`LANG` 和 `NODE_ENV`。宿主设置 `ELO_PLUGIN_ID`、`ELO_PLUGIN_DATA_DIR` 以及 Electron 和 Git 的启动参数。父进程的 API 密钥、云服务令牌、SSH Agent 变量和 Node 加载参数都会被过滤。插件专用凭据可通过 `secrets:own` 能力和 `host.secrets` 接口管理。

ELO 将宿主 RPC 绑定到 Worker 的插件标识，并校验调用端、清单能力、入参和返回值。只声明实际使用的能力。例如，`hosts:read` 可读取主机元数据，`remote:read` 可读取匹配清单路径规则的文件，或经 Agent 会话记录确认写入的文本文件。面板通过自己的桥接接口请求 Worker。内置可信 Worker 以桌面用户的操作系统权限运行；第三方插件 Worker 还必须运行在操作系统沙箱中，插件包目录以只读方式挂载，且所有声明能力须经 `.install-consent.json` 校验通过。这些隔离措施覆盖传给子进程的环境变量、ELO 宿主 RPC 以及第三方 Worker 的操作系统级隔离。

Worker 需在 10 秒内就绪。MCP 调用时限为 30 秒。面板请求默认 30 秒，最多可设为 120 秒。命令允许最长运行 30 分钟，以支持长时间采集。请求超时后先发送取消信号，短暂等待后终止 Worker。每个 Worker 最多有 64 个并发宿主调用，每个调用的时限为 5 分钟。崩溃后默认依次等待 500 毫秒、2 秒和 5 秒再重试，等待期间的请求返回 `unavailable`。重试用尽后，可在「设置 → 插件」中重启 Worker，或停用后重新启用插件。

## 注册自定义 Agent

`CustomAgentRegistry` 从 ELO 应用数据目录读取 `custom-agents.json`，提供 `list`、`get`、`validate`、`upsert` 和 `remove`。修改先写入私有临时文件，再以原子重命名替换注册表；运行时读取会采用有效的文件变更。使用同一注册表实例可串行处理修改。文件内容无效时会报错并保留原文件，便于修正。

```json
{
  "version": 1,
  "agents": [
    {
      "id": "my-cli",
      "displayName": "我的 CLI",
      "protocol": "cli",
      "command": "my-agent",
      "args": ["--interactive"],
      "envKeys": ["MY_AGENT_TOKEN"],
      "workingDirectory": { "kind": "workspace" }
    },
    {
      "id": "my-acp",
      "displayName": "我的 ACP",
      "protocol": "acp",
      "command": "/opt/agents/my-acp",
      "args": ["--stdio"],
      "workingDirectory": { "kind": "absolute", "path": "/projects/demo" }
    },
    {
      "id": "local-model",
      "displayName": "本地模型",
      "protocol": "openai-compatible",
      "baseUrl": "http://127.0.0.1:8080/v1",
      "model": "my-model",
      "apiKeyEnv": "LOCAL_MODEL_API_KEY"
    }
  ]
}
```

ID 须符合 `^[a-z0-9][a-z0-9-]{1,47}$`。`claude`、`codex`、`gemini`、`cursor`、`opencode` 和 `antigravity` 等内置 ID 已保留。每个 Agent 都需要显示名称。CLI 和 ACP 使用可执行文件名或绝对路径，参数单独放在数组中。工作目录可选 `workspace`、`home` 或带绝对路径的 `absolute`；省略时由启动器使用默认目录。OpenAI 兼容 Agent 需要模型名和 HTTP(S) 基础 URL，URL 中不能含凭据、查询参数或片段。`envKeys` 和 `apiKeyEnv` 仅保存变量名，启动时再解析变量值。

Wave 2 可以在[主进程启动代码](../../src/main/index.ts)中用 `dataDirectory` 实例化注册表，通过受信任的桌面 IPC 提供增删改查，并在 CLI、ACP 和 OpenAI 兼容会话的启动入口查询自定义定义。启动器应在创建会话时解析工作目录和所需的环境变量。第三方插件发现、权限审批校验与强制操作系统沙箱已在 [`PluginService`](../../src/main/plugins/plugin-service.ts) 中接入。
