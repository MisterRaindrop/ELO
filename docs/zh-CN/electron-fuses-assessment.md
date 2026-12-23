# ELO 的 Electron Fuses 工程评估

[English](../en/electron-fuses-assessment.md)

本次评估的六项设置中，有五项可以沿用现有 Helper 架构。通过下列兼容性检查后，发布包可启用 Cookie 加密，关闭 Node 环境选项和调试入口，并限制应用从 ASAR 启动。macOS 和 Windows 发布包应同时启用嵌入式 ASAR 完整性校验。待桌面进程、独立 Helper 和打包探针完成迁移后，再关闭 `RunAsNode`。结论依据锁定的 Electron 44.12.0、electron-builder 26.18.1 及仓库源码。当前发布包配置没有显式设置这些 fuse。 [构建配置](../../package.json) · [依赖锁文件](../../package-lock.json)

## 各项决策

| Fuse | 发布包设置 | 现状与验收条件 |
| --- | --- | --- |
| `RunAsNode` | 当前 `true`，迁移后 `false` | **受阻。** 控制 Electron 是否响应 `ELECTRON_RUN_AS_NODE`，也影响以 Electron 作为可执行文件的 `child_process.fork()`。需先迁移下方列出的运行时和工具链。 |
| `EnableCookieEncryption` | `true` | **与现有 Helper 兼容。** Chromium 使用操作系统提供的密钥加密磁盘上的 Cookie 值。用新建和升级后的配置分别验证持久浏览器、网页工作区的登录状态。macOS 使用签名身份稳定的已签名构建。原有 Cookie 会在写回时加密，降级到关闭此项的版本可能导致这些 Cookie 无法读取。 |
| `EnableNodeOptionsEnvironmentVariable` | `false` | **从源码看与现有 Helper 兼容。** 已发布的 Helper 无需继承 `NODE_OPTIONS`。发布工作流用它设置构建时 Node 的内存上限，包内依赖探针会去掉它。Electron 也会屏蔽 `NODE_EXTRA_CA_CERTS`，发布前应验证 CDN、代理和企业 CA 路径。开发和 CI 工具继续使用现有运行时配置。 |
| `EnableNodeCliInspectArguments` | `false` | **与现有 Helper 兼容。** 产品启动参数无需 Node inspector，插件 Worker 使用空的 `execArgv`。关闭后会屏蔽 Node inspector 命令行参数和受支持的信号触发入口。Chromium DevTools 有独立控制路径。Node 调试继续使用开发用 Electron。 |
| `EnableEmbeddedAsarIntegrityValidation` | macOS 和 Windows 启用 | **需验收发布包。** 锁定版本支持这两个平台。将最终 ASAR 头的哈希与 macOS plist 中的 `ElectronAsarIntegrity` 或 Windows PE 的 `Integrity/ElectronAsar` 资源比对。用一次性测试包验证正常启动以及归档被修改后的拒绝行为。Electron 在 Linux 上不提供这项校验。 |
| `OnlyLoadAppFromAsar` | 发布包启用 | **需验收发布包。** ELO 已随包提供 `app.asar`。启用后，Electron 仅从该归档查找应用入口。应用入口的搜索与 Run-as-Node 调用是独立路径，显式指向解包 Helper 的路径仍可使用。验证所有发布目标。未打包的开发流程继续使用原 Electron。 |

Fuse 行为和平台支持以 Electron 文档为依据。 [Electron Fuses](https://www.electronjs.org/docs/latest/tutorial/fuses) · [ASAR 完整性](https://www.electronjs.org/docs/latest/tutorial/asar-integrity) · [插件 Worker 启动器](../../src/main/plugins/plugin-worker-process.ts) · [发布工作流](../../.github/workflows/release.yml)

## 现有安全边界与打包方式

- 主窗口的 preload 启用了上下文隔离和沙箱，渲染进程关闭了 Node 集成。导航守卫和主进程 IPC 校验限制特权调用的来源窗口与 frame。Preload 校验文档来源并按允许列表转发频道。渲染页的 CSP 约束可执行内容，显式允许所需的 frame 来源及回环连接。 [主窗口和 IPC](../../src/main/index.ts) · [Preload 桥接](../../src/preload/index.ts) · [渲染页 CSP](../../src/renderer/index.html)
- 插件面板依赖 webview 加载检查和分区级 Guest 配置。浮动浏览器和工作区网页启用了沙箱，并分别处理导航和权限。插件后台 Worker 是 Node 子进程，使用过滤过的环境变量和宿主消息协议。渲染进程隔离与 fuse 各自约束不同的执行路径。 [插件面板](../../src/main/plugins/plugin-frame-host.ts) · [浮动浏览器](../../src/main/floating-workspace/FloatingBrowserHost.ts) · [工作区网页](../../src/main/surface-workbench/SurfaceWebHost.ts) · [插件 Worker](../../src/main/plugins/plugin-worker-process.ts)
- 应用主入口和渲染页打进 `app.asar`。`asarUnpack` 将 `node-pty`、内置 CLI、守护进程和内置插件文件放在 `app.asar.unpacked`。模拟器适配器及可选语音运行时放在其他资源目录。ASAR 完整性校验覆盖归档中受校验的内容，解包代码和外部资源需要各自的签名或产物校验。`afterPack` 审计打包结果、准备 Helper 并执行平台检查。macOS 上还会调整解包的 `node-pty` 文件并创建独立守护进程 Helper。 [构建配置](../../package.json) · [打包钩子](../../scripts/after-pack.cjs) · [包审计](../../scripts/audit-package.cjs) · [签名钩子](../../scripts/after-sign.cjs)

## RunAsNode 解耦路线

| 当前依赖 | 关闭 fuse 前的替代方案与前置条件 |
| --- | --- |
| 独立的 TypeScript 守护进程，包括 macOS 复制到运行目录的 Electron Helper，以及 Rust 启动失败时的 Node 回退路径。macOS Helper 使用同一个存放 fuse 的 Electron Framework。 [守护进程选择](../../src/main/daemon/electron-daemon.ts) · [启动器](../../src/main/daemon/daemon-launcher.ts) · [打包钩子](../../scripts/after-pack.cjs) | 在功能对齐的平台打包并选择 Rust 守护进程。仍受支持的 TypeScript 回退、Linux 和需要继续连接的 Node 会话使用随包提供的独立 Node 可执行文件，包含与之兼容的 `node-pty`。保留守护进程在 GUI 退出后继续运行、就绪信号、接管已运行端点和历史恢复的行为。用活跃会话验证退出、重开、升级和回退后，再移除 Electron Helper。 |
| Shell hook 通过 `MOSHI_NODE` 或守护进程注册记录执行 `moshi-pane.js`。桌面还用 Electron 预热该工具。 [Hook 脚本](../../src/main/hooks/hook-script.ts) · [Pane 预热](../../src/main/daemon/electron-daemon.ts) | 原生会话改用 Rust 的 `pane` 命令或 shim，保留的 Node 会话和预热改用独立 Node。更新已安装脚本和注册指针，保持 stdin 传递、会话绑定以及退出码 3 的转交约定。分别验证新旧 tmux 会话及守护进程会话。 |
| Agent Hub 的本地 `moshi-mcp-stdio` shim 保存 Electron 路径和按配置隔离的运行时指针。Autopilot 为包内 `moshi-cli.js` 写入 Shell 启动脚本。这两个入口都由外部 Agent 调用。 [Agent Hub](../../src/main/agent-hub/agent-hub-service.ts) · [MCP shim](../../src/main/agent-hub/shim-installer.ts) · [Autopilot 启动脚本](../../src/main/autopilot/AutopilotRuntime.ts) | 验证 Rust `mcp-stdio` 的 socket、缓存、配置及 stdio 行为后，用它运行本地 shim。Autopilot 的解包 CLI 由随包提供的独立 Node 运行。升级时刷新已安装脚本和运行时指针，保留公开命令路径，在外部 Agent Shell 中验证重连和离线输出。 [Rust MCP 参数](../../crates/moshi-daemon/src/mcp_stdio_cli.rs) |
| 插件 Worker 使用 Node fork IPC。模拟器预览用 ELO 可执行文件启动 JS Helper，再加载 `serve-sim-native.node`。 [插件启动](../../src/main/plugins/plugin-worker-process.ts) · [Worker IPC](../../src/shared/plugins/worker-runtime.ts) · [模拟器启动](../../src/main/mobile/mobile-simulator.ts) · [模拟器 Helper](../../scripts/mobile-simulator-helper.cjs) | 桌面进程拥有的 Worker 在 Electron 就绪后改用 `utilityProcess.fork()`。插件把现有消息协议接到 `postMessage` 和 `process.parentPort`，保留环境变量允许列表、请求取消、就绪和退出协议、日志及崩溃处理。模拟器保留原生模块和由父进程管理的生命周期，通过 parent port 或 stdout 管道汇报就绪状态。在已签名的 macOS 应用验证模块加载、权限、画面、输入和退出。 [Electron utility process API](https://www.electronjs.org/docs/latest/api/utility-process) |
| 工作区本地预览在独立子进程的工作目录内读取有限大小的资源。 [预览资源读取](../../src/main/surface-workbench/preview-asset.ts) | 将读取逻辑迁成由随包 Node 执行的独立入口，或采用按目录描述符逐层访问的原生读取器。保留路径边界、拒绝符号链接、字节上限和超时。工作目录的变更留在隔离的子进程。 |
| macOS 的 `afterPack` 用应用可执行文件解析 ASAR 内依赖、加载模拟器模块，并通过应用和守护进程 Helper 验证包内的 `node-pty`。基准采集脚本在可用时用 Node 模式读取运行时版本。 [打包探针](../../scripts/after-pack.cjs) · [基准采集](../../scripts/bench/collect-baseline.mjs) | 在 `afterPack` 保留静态归档检查。在最终设置了 fuse 的构建中验证 Electron 特有的依赖解析和原生模块加载。用实际随包的独立运行时检查它自己的模块。版本从包元数据或桌面验收入口读取。最后一条依赖 Electron 的守护进程路径下线后，移除复制 Helper 的检查。 |

## 发布顺序与验收

1. 在 electron-builder 的 `electronFuses` 构建配置中先设置可兼容的 fuse。锁定版本的 builder 会在 `afterPack` 后、正式签名前修改 fuse。当前 macOS 本地 ad-hoc 签名在 `afterPack` 内进行，需验证最终签名或将末次 ad-hoc 签名安排在修改 fuse 之后。签名与公证过程中保持归档内容和完整性元数据一致。
2. 对最终 macOS DMG/ZIP、Windows NSIS 和 Linux AppImage/deb，用 `@electron/fuses` 回读 fuse 状态，并验证适用的平台签名。测试安装后启动、preload IPC、持久 Cookie、终端和插件，以及从上一版升级。用一次性样包验证 macOS 和 Windows 会拒绝已修改的归档，并确认三个平台缺少 `app.asar` 时都无法回退到松散的应用目录。
3. 完成各运行时迁移，以已有 hook、命令包装脚本和会话的旧版本为起点，覆盖正常启动、回退和升级。随后设置 `runAsNode: false` 并重跑打包后验收。确认 Electron 不再以 Node 模式执行脚本，同时守护进程、插件、hook、MCP、Autopilot、预览和模拟器仍可通过新路径工作。`afterPack` 探针发生在设置 fuse 之前，最终包需要单独验收。

[Builder fuse 配置](https://www.electron.build/v26/docs/tutorials/adding-electron-fuses/) · [Fuse 回读工具](https://github.com/electron/fuses) · [ASAR 校验元数据](https://www.electronjs.org/docs/latest/tutorial/asar-integrity)
