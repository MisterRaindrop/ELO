<p align="center">
  <img src="docs/assets/elo-hero.svg" alt="ELO — 面向编程 Agent 的开发环境" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="许可证：Apache-2.0" /></a>
  <a href="https://github.com/MisterRaindrop/ELO/releases"><img src="https://img.shields.io/github/v/release/MisterRaindrop/ELO" alt="最新发布" /></a>
  <a href="ROADMAP.md"><img src="https://img.shields.io/badge/status-public%20beta-orange" alt="状态：公开测试版" /></a>
  <a href="https://github.com/MisterRaindrop/ELO/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/MisterRaindrop/ELO/ci.yml?branch=main&amp;label=CI" alt="CI 状态" /></a>
  <a href="docs/zh-CN/platforms.md"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon-000000" alt="平台：macOS Apple Silicon" /></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="欢迎提交 PR" /></a>
  <a href="https://github.com/MisterRaindrop/ELO/discussions"><img src="https://img.shields.io/github/discussions/MisterRaindrop/ELO" alt="GitHub Discussions" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/MisterRaindrop/ELO/releases">发布下载</a> &middot;
  <a href="CHANGELOG.md">变更日志</a> &middot;
  <a href="docs/zh-CN/">中文文档</a> &middot;
  <a href="docs/zh-CN/architecture.md">系统架构</a> &middot;
  <a href="ROADMAP.md">路线图</a> &middot;
  <a href="https://github.com/MisterRaindrop/ELO/discussions">社区讨论</a> &middot;
  <a href="SECURITY.md">安全政策</a>
</p>

---

**ELO** 是一个开源的 **Agentic Development Environment（ADE，面向编程 Agent 的开发环境）**，让你在代码旁并行运行、隔离并审阅 AI 编程 Agent——支持 macOS 本机与 Linux SSH 持久会话。

> [!NOTE]
> **公开测试版（Public Beta，`0.x`）：** ELO 目前正处于积极迭代阶段。核心的 macOS 工作台、持久化 SSH Daemon 与多 Agent 流程已可用于日常开发，部分功能、配置项与跨平台支持仍在持续打磨中。非常欢迎通过 [Issues](https://github.com/MisterRaindrop/ELO/issues) 和 [Discussions](https://github.com/MisterRaindrop/ELO/discussions) 反馈问题或建议。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-light.png" />
    <img src="docs/assets/preview-dark.png" alt="ELO 桌面工作台 — 多主机 Agent 启动界面" width="100%" />
  </picture>
</p>

<details>
  <summary><strong>展开查看交互演示动图（GIF）</strong></summary>
  <p align="center">
    <img src="docs/assets/demo.gif" alt="ELO 桌面交互演示 — 多主机启动台、命令面板与明暗主题切换" width="100%" />
  </p>
</details>

## 为什么选择 ELO？

1. **持久化本机与 SSH Daemon** — 终端 PTY 与滚动历史托管在独立 daemon 中：本机走认证 Unix Socket，远端支持 `SSH + tmux`、受管 Node.js 包或零宿主依赖的静态 Rust/musl daemon。关闭应用、切换网络或升级版本后，Agent 会话持续运行并无损重连。
2. **默认并行隔离** — 每个任务拥有独立的 Git 工作树与分支、内置差异审阅器、显式命令审批门控，以及操作系统级进程沙箱（macOS Seatbelt 与 Linux `bwrap`），多个 Agent 并行开发互不污染。
3. **兼容多种编程 Agent 与统一编排** — 开箱兼容 **Claude Code、Codex、Gemini CLI** 等主流命令行与 **Agent Client Protocol（ACP）** 编程 Agent，并支持注册自定义 CLI、ACP 或 OpenAI 兼容运行时；通过 Agent Hub 在本机与远端主机一致分发 MCP 工具、技能与项目指令。
4. **本地优先与零信任端到端加密** — 工作区数据全部存储在本地 SQLite 与系统钥匙串，零遥测；iPhone 客户端可通过 Tailscale TLS 直连，或经自建 Go 中继建立 `Noise NK` 端到端加密隧道；另支持在 Apple Silicon 上部署全本地语音栈（LiveKit、MLX Whisper、Qwen）。

## 5 分钟快速上手

### 安装官方 macOS 发布版

**方式一：Homebrew 一键安装（Apple Silicon，macOS 13+）**

```sh
brew install --cask misterraindrop/tap/elo
```

**方式二：直接下载 DMG 安装包**

前往 [GitHub Releases](https://github.com/MisterRaindrop/ELO/releases) 下载经过 Developer ID 签名与 Apple 公证的 Apple Silicon（`arm64`）DMG 安装包，打开后将 **ELO** 拖入**应用程序**即可。

如需使用 `codesign` 和 `spctl` 校验应用签名与公证状态，见[快速上手](docs/zh-CN/getting-started.md)。

### 从源码构建与运行

在 Apple Silicon Mac 上准备 Git、Node.js 24（见 [`.nvmrc`](.nvmrc)）、npm 10+ 以及 Xcode 命令行工具：

```sh
git clone https://github.com/MisterRaindrop/ELO.git && cd ELO
npm ci
npm run dev
```

运行 `npm run build` 执行类型检查并构建桌面应用，运行 `npm test` 执行测试套件。Rust daemon、Go 中继、Docker/QEMU 跨架构构建、Python 本地语音与 Swift iOS 客户端的工具链要求见[多语言工具链矩阵](CONTRIBUTING.md#multi-language-toolchain-matrix)。

### 分发模板与远端终端

- **包管理器与分发模板：** macOS 安装包已发布至官方 [`MisterRaindrop/homebrew-tap`](https://github.com/MisterRaindrop/homebrew-tap)（`packaging/homebrew/elo.rb`）。Nix、AUR 与 WinGet 的社区模板位于 [`packaging/`](packaging/)，详见 [`packaging/README.md`](packaging/README.md)。Nix flake 同时提供贡献者开发环境（`nix develop path:./packaging/nix --no-write-lock-file`）。
- **Linux SSH 远端主机：** 支持 **SSH + tmux**、默认的**受管 Linux Node.js daemon**（需 `glibc >= 2.28`），以及可选的静态 **Rust/musl daemon**（以 `MOSHI_REMOTE_DAEMON_ENGINE=rust` 启动，无需宿主机提供 glibc 或 Node.js）。详见[平台支持](docs/zh-CN/platforms.md)。

## 核心能力与成熟度

| 能力领域 | 提供的功能 | 当前状态 |
| --- | --- | --- |
| **多 Agent 工作台与 Agent Hub** | 多 Agent 命令行与 ACP 协议兼容（Claude Code、Codex、Gemini CLI 等）、自定义 Agent 注册表、终端/结构化聊天切换、统一 MCP / 技能 / 指令分发 | `Beta` |
| **持久化本机与 SSH 终端** | 本机 Rust/Node daemon、SSH + tmux、受管 Linux Node 包与可选静态 Rust/musl daemon，断网与重启后无损重连 | `Beta` |
| **Git 工作树、差异审阅与沙箱** | 按任务隔离分支与工作树、内置 Diff 审阅、命令审批门控，以及操作系统级进程隔离（macOS Seatbelt / Linux `bwrap`） | `Beta` |
| **Bot、Autopilot 与插件 SDK** | 定时与按需 Bot、受治理的 Autopilot Worker、Webhook/聊天连接器、内置插件（知识库、Skin Studio）及 `@elo/plugin-sdk` | `Beta` |
| **移动端协同与本地语音** | 原生 SwiftUI iPhone 客户端源码（`ios/`）、自建 Go Noise NK 中继（`services/moshi-relay/`）、Apple Silicon 本地语音栈、Web Remote PWA（`apps/web-remote/`） | `Beta`（iOS、中继、语音）· `Experimental`（Web Remote） |
| **桌面平台构建目标** | 官方签名公证的 Apple Silicon macOS 安装包；Windows x64 与 Linux x64/arm64 桌面构建已在 CI 验证（官方安装包暂缓发布） | `Beta`（macOS arm64）· `Experimental`（Windows 与 Linux） |

## 系统架构

<p align="center">
  <img src="docs/assets/architecture.svg" alt="ELO 分层系统架构图" width="100%" />
</p>

ELO 将界面渲染、特权控制与长生命周期 Agent 执行隔离在四层信任边界中：

- **桌面界面与控制平面（`src/main/`、`src/renderer/`、`src/preload/`）：** React 渲染进程启用 Electron 沙箱与上下文隔离并禁用 Node 集成，仅通过类型化 Preload 桥接与主进程通信（SQLite、系统钥匙串、SSH、移动端桥接、自动更新）。
- **持久化 Daemon 运行时（`crates/moshi-daemon/`、`src/daemon/`）：** PTY 与历史缓冲区独立于桌面进程运行，本机通过认证 Unix Socket、远端通过 SSH Unix Socket 转发或 stdio 桥接通信，并可叠加 Seatbelt / `bwrap` 进程沙箱。
- **Rust 核心与 Agent 编排（`crates/`）：** 由 20 个 crate 组成的 Rust 工作区实现 `elo-core` 配置守护进程、`elo-agents` / `elo-agent-hub`、`elo-bots`、`elo-autopilot`、`elo-workspace`、`elo-knowledge` 与 `elo-cli`。
- **伴生端与本地语音（`ios/`、`apps/web-remote/`、`services/`）：** 移动端与远端 Uplink 通过 Tailscale 直连 TLS 或自建 Go 中继（`TLS 1.3` + 端到端 `Noise NK` / `Noise IK`）接入；本地语音在 Apple Silicon 上以独立进程运行 LiveKit、MLX Whisper 与 Qwen。

详阅[架构与信任边界](docs/zh-CN/architecture.md)及 [Rust 工作区索引](crates/README.md)。

## 安全与隐私概览

- **本地优先存储与系统钥匙串：** 工作区、Bot 与 Autopilot 数据全部保存在本地 SQLite；SSH 密码、API Key 与敏感环境变量存入 macOS 钥匙串。详见[隐私与安全](docs/zh-CN/privacy-and-security.md)。
- **零遥测：** ELO 不收集任何使用统计或分析遥测，所有出站连接仅面向你主动配置的 SSH 主机、Git 仓库、MCP 服务或模型提供商。
- **第三方额度轮询默认关闭（按需开启）：** 外部服务商的后台额度查询默认关闭、需主动启用，且原始凭据绝不会暴露给渲染进程或伴生设备。
- **零信任 Noise NK 端到端加密中继：** 经自建 Go 中继转发的移动端与远端流量在 `TLS 1.3` WebSocket 内部使用端到端 `Noise NK` / `Noise IK` 加密，中继节点无法读取工作区或终端明文。
- **签名公证发布与私密漏洞披露：** 官方 macOS 版本均经过 Developer ID 签名、Apple 公证并提供 SHA-256 校验和；安全漏洞请按 [SECURITY.md](SECURITY.md) 私密上报。

## 可扩展性（`elo.yaml` 与插件 SDK）

在仓库根目录提交 [`elo.yaml`](docs/zh-CN/project-contract.md) 项目契约，与协作者和 CI 共享工作区初始化、默认 Agent、校验命令、沙箱策略与 MCP 服务声明：

```yaml
version: 1
name: example-service
workspace:
  defaultBranch: main
  setupCommands: [npm ci]
agents:
  default: codex
  allowed: [codex, claude]
verify:
  commands: [npm run typecheck, npm test]
sandbox:
  mode: workspace-write
  network: loopback
```

通过 CLI 执行 `elo init`、`elo validate`、`elo doctor` 和 `elo run --headless` 即可在无头环境校验或运行契约（见[项目契约文档](docs/zh-CN/project-contract.md)）。

- **插件 SDK（`@elo/plugin-sdk`）：** 使用 `definePlugin`、`defineMcpTool` 与 `createMockPluginHost` 构建并测试按能力声明授权的 Worker 与面板扩展；Worker 运行在白名单环境变量下并受清单权限约束。详见[插件 SDK 指南](docs/zh-CN/plugin-sdk.md)与 [`packages/plugin-sdk/README.md`](packages/plugin-sdk/README.md)。
- **MCP、技能与自定义 Agent：** 通过 Agent Hub 按主机分发 MCP 工具、技能与指令，或在 `custom-agents.json` 中声明自定义 CLI、ACP 与 OpenAI 兼容 Agent。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`src/main/`](src/main/) | Electron 主进程、Agent Hub、SSH、Bot、连接器、插件、移动端桥接、语音与更新 |
| [`src/renderer/`](src/renderer/) 与 [`src/preload/`](src/preload/) | React 工作台界面与类型化上下文隔离 IPC 桥接 |
| [`src/daemon/`](src/daemon/) 与 [`src/cli/`](src/cli/) | Node.js 终端 daemon 与工作台命令行工具 |
| [`crates/`](crates/)（[索引](crates/README.md)） | 20 个 crate 的 Rust 工作区（`elo-core`、`moshi-daemon`、`elo-cli`、`elo-uplink`、Agent、Bot、Autopilot、移动端、中继传输） |
| [`apps/web-remote/`](apps/web-remote/) | 面向 ELO 无头核心网关的轻量响应式 Web Remote PWA*（实验性）* |
| [`packages/plugin-sdk/`](packages/plugin-sdk/) | `@elo/plugin-sdk` 清单、Worker、面板与内存测试 SDK |
| [`plugins/`](plugins/) | 内置第一方插件（知识库、自定义外观 / Skin Studio） |
| [`services/`](services/) | 自建 Go 中继（[`moshi-relay`](services/moshi-relay/README.md)）与 Apple Silicon 本地语音服务（[`livekit-voice`](services/livekit-voice/README.md)、[`qwen-voice`](services/qwen-voice/README.md)） |
| [`ios/`](ios/) | 原生 SwiftUI iPhone 客户端与终端（[`ios/README.md`](ios/README.md)） |
| [`packaging/`](packaging/) | Homebrew Cask、Nix flake/开发环境、AUR 与 WinGet 分发模板（[`packaging/README.md`](packaging/README.md)） |
| [`scripts/`](scripts/) | 构建、远端 daemon 交叉编译、发布、包审计与文档校验脚本 |

## 文档、治理与社区

### 使用指南与技术文档

- [快速上手](docs/zh-CN/getting-started.md) — 安装、签名校验、SSH 与本地语音部署
- [架构与信任边界](docs/zh-CN/architecture.md) · [Rust 工作区索引](crates/README.md)
- [项目契约（`elo.yaml`）](docs/zh-CN/project-contract.md) · [插件 SDK（`@elo/plugin-sdk`）](docs/zh-CN/plugin-sdk.md)
- [操作系统沙箱（Seatbelt 与 `bwrap`）](docs/zh-CN/os-sandboxing.md) · [Electron Fuses 安全评估](docs/zh-CN/electron-fuses-assessment.md)
- [平台支持](docs/zh-CN/platforms.md) · [主题](docs/zh-CN/themes.md) · [更新与卸载](docs/zh-CN/updating-and-uninstall.md)
- [隐私与安全](docs/zh-CN/privacy-and-security.md) · [故障排查](docs/zh-CN/troubleshooting.md) · [RFC 提案流程](docs/rfcs/README.md)

### 项目治理与社区

- [路线图](ROADMAP.md) · [变更日志](CHANGELOG.md) · [GitHub Discussions](https://github.com/MisterRaindrop/ELO/discussions)
- [贡献指南](CONTRIBUTING.md) · [治理模型](GOVERNANCE.md) · [维护者列表](MAINTAINERS.md)
- [支持渠道](SUPPORT.md) · [安全政策](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md)

## 致谢与许可证

特别感谢 [Orca 项目](https://github.com/stablyai/orca)（MIT 许可证）提供的开源代码与架构设计，ELO 在浮动工作台、终端恢复、插件体系与结构化聊天体验上借鉴并改编了其实现。

ELO 采用 [Apache License 2.0](LICENSE) 开源许可。完整归属声明与第三方依赖许可证请参阅 [NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
