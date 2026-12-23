# ELO 架构与信任边界

[首页](../../README.zh-CN.md) · [English](../en/architecture.md)

## 桌面进程

| 组件 | 职责 |
| --- | --- |
| [Electron 主进程](../../src/main/) | 管理窗口生命周期、SQLite、SSH、Keychain、daemon 连接、Bot 执行、插件、手机桥接、更新和语音进程。 |
| [React 渲染进程](../../src/renderer/) | 提供工作台和终端界面。主窗口启用 Electron 沙箱和上下文隔离，关闭 Node 集成。 |
| [Preload](../../src/preload/) | 向渲染进程暴露应用 IPC 接口。主进程对特权操作限制可信调用方并校验输入。 |
| [Node.js 终端 daemon](../../src/daemon/) | 管理 PTY、会话状态和终端历史。桌面端通过带认证的 Unix 套接字连接。 |
| [Rust 终端 daemon](../../crates/moshi-daemon/) | 支持 Mac 本机与可选静态 Linux 远端会话的原生 PTY 和终端后端。Rust 包可用时也可处理远端 MCP 中继连接。 |

桌面应用重启后可重新连接兼容的 daemon。每个桌面配置使用独立的本机运行目录和带版本的 daemon 端点。远端可以使用现有的 SSH/tmux 会话，也可在 SSH 用户账户下运行版本化的 ELO daemon。受管 Linux daemon 监听 Unix 套接字。Mac 通过 SSH 转发 Unix 套接字，或通过 SSH 上的套接字到标准输入输出桥接访问。客户端退出会断开连接，远端进程和会话仍可继续运行。

## Agent Hub、CLI、Bot 与连接器

- [Agent Hub](../../src/main/agent-hub/)为 Mac 与已连接的 SSH 主机上的兼容 Agent 配置 MCP 访问、技能和指令。[Agent 目录](../../src/shared/agent-catalog.ts)定义终端启动方式与 ACP 适配器。Agent 进程以本机或 SSH 用户身份在选定的工作目录中运行。

- [`moshi` CLI](../../src/cli/) 可查看当前 Autopilot 运行、请求用户决策，并调用受控的 worker 和验证流程。运行相关命令使用当前运行专属的 Bearer 令牌访问本机或经 SSH 转发的控制服务。
- Bot Core 在桌面端运行。它协调定时任务和用户发起的工作，持久化执行与审批状态，并将工作交给 Agent。Bot 的审批级别和连接器权限决定哪些事项需要用户确认，以及哪些外部用户或事件可以触发 Bot。
- Webhook 监听器需显式启用，默认只绑定回环地址。**局域网**模式会在所有 IPv4 接口监听明文 HTTP，并禁用 URL 路径中的凭据。通用 Webhook 使用共享密钥，服务商 Webhook 使用相应的签名或令牌。仅在可信网络启用局域网模式。跨网络的发送方应通过访问受限的可信 HTTPS 入口接入。

## 手机、语音与插件

- [原生 iPhone 客户端](../../ios/)可通过 Tailscale 上的 TLS 直连手机桥接，也可经[自建 Go 中继](../../services/moshi-relay/README.md)连接。中继的 WebSocket 连接使用 TLS 1.3，iPhone 和 Mac 另在中继之上建立端到端加密的 Noise NK 会话。
- Mac 生成一次性配对码，并为已配对的手机签发设备令牌。请求经桌面端的手机命令处理器执行。已配对设备可访问工作台数据并执行受支持的操作，包括终端输入。
- 受管本地语音将 LiveKit、负责识别的 Python worker 和 Qwen 语音合成作为独立进程运行。媒体和本地推理走本机端点。选用外部回复服务时，回复所需的文本可能发送到 Mac 之外。
- 内置[第一方插件](../../plugins/)与安装在 `third-party-plugins/` 下的第三方插件均在清单中声明权限。启用插件即授予相应能力，文件、SSH、凭据和 MCP 访问由宿主 API 管理。插件面板运行在独立的沙箱渲染环境中；内置的分离 Node worker 属于可信应用代码，拥有当前用户的进程权限，而第三方插件 worker 须具备安装审批记录（`.install-consent.json`）并强制运行在操作系统沙箱内，插件包目录以只读方式挂载。知识库可以读取选定的对话路径、调用配置的模型并经 MCP 提供工具。自定义外观插件提供外观工作室。

## macOS 权限声明

启用 Hardened Runtime 的应用及其辅助进程分别使用[应用权限声明](../../build/entitlements.mac.plist)和[继承权限声明](../../build/entitlements.mac.inherit.plist)。

| 权限 | 用途 |
| --- | --- |
| `com.apple.security.cs.allow-jit` | 允许 Electron 的 V8 引擎生成可执行代码。 |
| `com.apple.security.cs.allow-unsigned-executable-memory` | 放宽 Electron 和辅助进程的可执行内存限制。 |
| `com.apple.security.cs.disable-library-validation` | 允许加载 PTY 等原生模块和动态库，无需满足相同 Team ID 的限制。 |
| `com.apple.security.device.audio-input` | 允许语音讨论使用麦克风，仍需用户在 macOS 中授权。 |

数据存储、访问和共享选项见[隐私与安全](privacy-and-security.md)。
