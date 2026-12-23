# ELO 快速上手

[首页](../../README.zh-CN.md) · [English](../en/getting-started.md)

## 安装并验证官方发布版

在运行 macOS 13 或更新版本的 Apple Silicon Mac 上，可通过 Homebrew 一键安装：

```sh
brew install --cask misterraindrop/tap/elo
```

或从 GitHub Releases 手动下载安装：

1. 从 [GitHub Releases](https://github.com/MisterRaindrop/ELO/releases) 下载 arm64 DMG。
2. 打开 DMG，将 **ELO** 拖到**应用程序**，然后推出磁盘映像。
3. 在终端中运行以下命令验证已安装的应用。确认 Gatekeeper 将该应用识别为 Notarized Developer ID，且显示的签名机构为 Developer ID Application。如果验证失败，请从官方发布页重新下载，验证后再打开。

```sh
app_path="/Applications/ELO.app"
codesign --verify --deep --strict --verbose=2 "$app_path"
spctl --assess --type execute --verbose=4 "$app_path"
codesign --display --verbose=4 "$app_path"
```

## 开始首个会话

- **本机。** 打开**新建会话**，选择本机、指定项目目录并启动终端。在实际运行 Agent 的主机上安装并登录所需的编程 Agent，也可直接启动 Shell。本机**后台进程**可在桌面应用退出后继续保留会话。
- **通过 SSH 使用 tmux。** 在**设置 → SSH 主机**添加或导入主机，并测试连接。首次连接前先核对主机公钥指纹。在远端安装 `tmux`，选择 **tmux** 作为会话保留方式，再在**新建会话**中选择主机和目录。也可接入已有 tmux 会话。若启用 ELO 的 tmux 钩子，请使用 tmux 3.0 或更新版本。
- **通过 SSH 使用受管 Linux daemon。** 为兼容的 Linux 主机或该主机上的新会话选择**后台进程**。首次使用时，ELO 将匹配的包上传到 `~/.moshi/daemon` 并验证，以 SSH 用户身份启动 daemon 后打开会话。默认 Node.js 包首次传输约 45 MB，解包和历史记录还需额外空间。以 `MOSHI_REMOTE_DAEMON_ENGINE=rust` 启动 ELO 可选用静态 Rust/musl daemon。各引擎的主机要求见[平台说明](platforms.md)。

## 配对 iPhone

在 Mac 上打开**设置 → 手机**。选择 **Tailscale 直连**时，将两台设备加入同一 Tailscale 网络。选择**自建中继**时，先部署 [Go 中继](../../services/moshi-relay/README.md)并在 Mac 保存配置。选择**配对 iPhone**，再用兼容的 iPhone 客户端扫描二维码。

## 部署本地语音

在 Apple Silicon Mac 上打开**设置 → 语音 → ELO 部署**，选择**一键部署本地语音**。Mac 应用随包提供 LiveKit 服务端、语音 worker 源码和 `uv`。部署联网创建独立 Python 环境，并下载固定版本的依赖和模型权重。部署完成后，在语音面板选择本地通话引擎和回复后端，并在 macOS 提示时允许访问麦克风。

| 下载项或组件 | 约需空间 |
| --- | --- |
| Qwen 语音输出，含部署文件 | 5 GB |
| 语音识别环境 | 1.4 GB |
| MLX Whisper 模型 | 1.6 GB |
| Ollama 下载，本机没有可用服务时 | 181 MB |
| 可选的默认 Ollama 回复模型 | 18 GB |

为缓存和解包额外留出空间。已有合适模型或使用其他回复后端时，可跳过可选的默认回复模型。回复文本的处理位置由所选后端决定。手动部署时，在语音设置选择**连接已有服务**接入本机 Qwen 端点。麦克风通话还需要单独运行 LiveKit 服务端和 ELO 语音 worker。用同一组 `LIVEKIT_URL`、`LIVEKIT_API_KEY` 和 `LIVEKIT_API_SECRET` 启动 worker 和桌面应用，并为服务端配置同一组密钥。独立启动脚本通过 `LIVEKIT_KEYS` 将密钥传给服务端。Python 环境及启动脚本见[独立语音服务说明](../../services/livekit-voice/README.md)。

## 从源码运行或构建

在 Apple Silicon Mac 上准备 Git、Node.js 24、npm 10 或更新版本，以及 Xcode 命令行工具。在源码目录先运行 `npm ci`，再运行 `npm run dev`。开发版使用独立数据目录。运行 `npm run build` 可做类型检查和编译，运行 `npm test` 可执行测试。

- **终端 daemon 产物。** 在 macOS 构建本机 daemon 时，按 [`rust-toolchain.toml`](../../rust-toolchain.toml) 安装 Rust 1.100.1，再运行 `npm run build:local-daemon`。构建 Linux 包时，启动可原生或通过 QEMU 运行 `linux/amd64` 和 `linux/arm64` 的 Docker，再执行 `npm run build:remote-daemon -- --release --engine all` 构建两种引擎。
- **手机自建中继。** 使用 Go 1.26 或更新版本构建原生二进制，也可用项目提供的 Dockerfile 构建镜像。见[中继部署指南](../../services/moshi-relay/README.md)。
- **完整打包 macOS 应用。** 除 Docker 和构建工具外，还需 Python 3、`uv` 和 `livekit-server`。打包脚本还会准备 Swift 二维码辅助程序及可选的模拟器预览资源。官方签名和公证由[发布工作流](../../.github/workflows/release.yml)处理。
