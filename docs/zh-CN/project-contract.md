# 项目契约

将 `elo.yaml` 提交到仓库根目录，让贡献者和 CI 共享 ELO 项目配置。ELO 从当前目录向上查找最近的契约，到 Git 检出目录的根目录为止，这同样适用于关联工作树。

## 创建和检查契约

```sh
elo init
elo validate
elo validate --json
elo doctor
elo diagnose --out elo-diagnostics.md
elo run --headless
```

`elo init` 在当前 Git 检出目录的根目录生成带注释的契约。在 Git 仓库外运行时，文件写入当前目录。使用 `--force` 可替换已有契约。`elo validate [path]` 接受契约文件或目录，并在内容无效时报告行号和字段。

CLI 使用 Node.js 24 或更新版本。若从源码运行，先执行 `npm ci` 和 `npm run build:app`，再将示例中的 `elo` 替换为 `node /path/to/checkout/out/main/moshi-cli.js`。

## 版本 1 示例

```yaml
version: 1
name: Example service
description: Shared setup and checks for the service

workspace:
  defaultBranch: main
  setupCommands:
    - npm ci
  worktreeCopyFiles:
    - config/example.json

agents:
  default: codex
  allowed: [codex, claude, example.local]
  custom: [example.local]

verify:
  commands:
    - npm run typecheck
    - npm test
  timeoutSeconds: 120

sandbox:
  mode: off
  network: full
  additionalReadPaths: []
  additionalWritePaths: []

mcp:
  servers:
    local-tools:
      transport: stdio
      command: node
      args: [tools/mcp-server.js]
      env:
        SERVICE_TOKEN: "${SERVICE_TOKEN}"
    local-http:
      transport: http
      url: http://127.0.0.1:3000/mcp
      headers:
        Authorization: "Bearer ${MCP_AUTH_TOKEN}"
```

| 字段 | 含义 |
| --- | --- |
| `version`、`name`、`description` | 版本必须为整数 `1`。名称必填，描述可选。 |
| `workspace` | 工作区初始化命令、相对于仓库根目录的工作树复制路径，以及项目默认分支。 |
| `agents` | 首选 Agent、可选的允许列表，以及已在运行时注册的自定义 Agent ID。设置了允许列表时，首选 Agent 必须在列表中。 |
| `verify` | 按顺序执行的验证命令和每条命令的超时时间。超时时间默认为 600 秒，支持 1 至 86400 的整数。 |
| `sandbox` | 文件系统模式可选 `off`、`read-only` 或 `workspace-write`，网络模式可选 `none`、`loopback` 或 `full`。额外读写路径供能够执行该策略的调用方作为例外处理。 |
| `mcp.servers` | 以服务 ID 为键的配置，支持本地 `stdio` 进程或 `http` 端点。 |

除 `version` 和 `name` 外，其余顶层配置均为可选。支持空格缩进的映射、块形式或方括号形式的标量列表、注释、单双引号字符串，以及空列表和空映射。可能被解析成数字、布尔值或 YAML 语法的文本需要加引号。重复键、未知字段、别名、锚点、标签、块标量和多文档会触发错误。

## MCP 凭据

stdio 的 `env` 值、HTTP 的 `headers` 值和携带凭据的命令参数都使用 `${ENV_VAR}` 引用。HTTP 请求头可以在引用前加上 `Bearer ` 或 `Basic `。端点 URL 必须使用 HTTP 或 HTTPS，且不得含用户信息、查询字符串或片段。通过读取该契约的进程环境注入凭据。验证时只检查引用格式，凭据值无需现场提供。

## 无界面验证与诊断

`elo run --headless [path]` 从契约所在目录执行 `verify.commands`。遇到第一条失败命令时停止，并返回该命令的退出状态。命令超时返回 124。只执行可信契约中的 Shell 命令。无界面验证使用宿主机权限，遇到需要强制执行的沙箱策略会拒绝运行。项目初始化、Agent 选择和 MCP 配置作为声明保留在加载后的契约中。

`elo doctor` 检查 Node、Git、`PATH` 上的 Agent CLI、宿主机沙箱和契约有效性。Node 版本不受支持、缺少 Git 或契约无效时返回非零退出码。可选工具或契约缺失时会在结果中列出。使用 `--json` 时，可查看 `result.healthy` 字段。

`elo diagnose` 默认将 Markdown 报告打印到标准输出。通过 `--out <file>` 导出文件，文件名以 `.json` 结尾时使用 JSON 格式。已有文件不会被覆盖。报告包含运行环境版本、语言、沙箱状态、契约状态，以及最多 100 行已脱敏的近期守护进程日志。超过 1 MiB 的日志会被省略。附到 Issue 前，请查看报告内容。
