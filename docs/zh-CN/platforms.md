# ELO 平台支持

[首页](../../README.zh-CN.md) · [English](../en/platforms.md)

## 桌面端

| 平台 | 发布范围 |
| --- | --- |
| macOS | 提供适用于 Apple Silicon 和 macOS 13 或更新版本的官方 arm64 DMG 和 ZIP，均经过签名与公证。包含本机 daemon、macOS Keychain 集成、受管 MLX 语音和手机桥接。 |
| Linux | 实验性桌面支持已纳入 CI 测试，官方桌面安装包暂停发布。Linux x64 和 arm64 可作为受支持的远端主机。 |
| Windows | 实验性桌面支持已纳入 CI 测试，官方桌面安装包暂停发布。原生 Windows 远端主机与 WSL 暂不在远端支持范围内。 |

可选功能可能需要额外工具或硬件。

## 远端主机

| 连接方式 | 使用条件 |
| --- | --- |
| SSH + tmux | 兼容主机需要 OpenSSH、POSIX Shell 和 tmux。使用钩子需要 tmux 3.0 或更新版本。启用远程登录并安装 tmux 后，远端 Mac 也可使用这条路径。 |
| 受管 Linux daemon（默认） | Linux x64 或 arm64，需要 glibc 2.28 或更新版本，以及提供 `GLIBCXX_3.4.25` 或更新符号的 `libstdc++`。daemon 包包含 Node.js 和原生 PTY 模块。 |
| 受管 Linux daemon（可选 Rust/musl） | Linux x64 或 arm64。安装包包含 Rust 产物时，以 `MOSHI_REMOTE_DAEMON_ENGINE=rust` 启动 ELO，即可使用静态链接的 Rust 二进制。主机无需提供 glibc、`libstdc++` 或 Node.js。 |

两种受管引擎均由 ELO 通过 SSH 以登录用户身份部署，默认使用 `~/.moshi/daemon` 下可写、可执行的位置。安装器使用 `tar`、`gzip`、SHA-256 校验工具以及 `setsid` 或 `nohup` 等常见工具。配置为在用户退出登录时结束进程的主机可能中断会话。独立的远端 MCP 中继在内置 Rust daemon 包可用时优先使用它。兼容的 SSH/tmux 连接可选用 Mosh，需分别安装客户端和服务端。

## 移动端

| 功能 | 使用条件 |
| --- | --- |
| ELO iPhone 客户端 | 使用兼容的 iPhone 客户端，要求 iOS 18 或更新版本。Mac 需运行 ELO 并保持唤醒。在**设置 → 手机**中配对，可加入同一 Tailscale 网络直连，或部署两台设备都能访问的[自建中继](../../services/moshi-relay/README.md)。 |
| iOS Simulator 预览 | 在 Mac 上运行，需要 Xcode、已启动的 iOS 模拟器以及兼容的预览辅助工具。预览和 iPhone 配对使用各自的流程。 |
| Android | 暂无受支持的客户端或配对流程。 |

初次配置见[快速上手](getting-started.md)，连接恢复见[故障排查](troubleshooting.md)。
