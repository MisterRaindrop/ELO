# 隐私与安全

[首页](../../README.zh-CN.md) · [English](../en/privacy-and-security.md)

这份政策适用于通过隐私发布门禁的 ELO 开源发行版。此前的版本和开发快照可能仍使用旧版服务商集成。

## 落盘数据

ELO 将工作台数据保存在本机及你连接的 SSH 主机上。为兼容已有安装，官方 macOS 正式版继续使用 `~/Library/Application Support/moshi-hub/` 配置目录、Keychain 服务标识 `com.moshihub.credentials` 和远端路径 `~/.moshi/daemon`。开发版和预览版各自使用独立配置。Fork 构建会使用独立的本机配置目录和 Keychain 服务，即使只改了更新仓库。

| 数据 | 存放位置 |
| --- | --- |
| 工作台与自动化 | `moshi-core.sqlite` 和 `moshi-autopilot.sqlite` 保存工作台、任务、Bot、连接器和自动化记录。主机元数据保存在 `hosts.json`。 |
| 偏好与本地素材 | JSON 文件和 Electron 存储保存设置、窗口或界面状态。配置目录还包含 `worktrees/`、Bot 附件与技能，以及传输缓存。 |
| 会话与搜索 | 本机 daemon 状态和终端历史位于 `daemon/`。会话搜索索引存放在被索引的主机上，本机使用应用配置目录，远端使用 `~/.moshi/search/`。Agent CLI 可能自行保存对话文件。 |
| 插件 | 插件数据位于 `plugins/<id>/`，插件设置和状态也在应用配置目录内。知识库分别保存收集到的原始层和存放知识层的 Git 仓库。 |
| 语音 | `voice-discussions.json` 保存讨论数据。`local-voice-stack/` 和 `qwen-voice/` 存放受管环境和模型缓存。本地可选素材和声纹向量位于 `local-voice/`。 |
| 手机 | `mobile/` 保存设置、TLS 证书材料、已配对设备名称、过期时间和令牌哈希。`mobile-push.json` 保存 APNs 注册记录，包括设备令牌。 |
| 凭据 | ELO 将保存的 SSH 密码与私钥口令、连接器凭据、应用管理的 API 密钥和敏感的 Agent 启动环境变量保存到 macOS Keychain。其中包括 `DATABASE_URL` 等连接设置，以及使用任意变量名的内嵌凭据 URL。Keychain 可写时，ELO 会迁移配置中的存量明文值。SSH 私钥文件和部分服务商 CLI 登录数据由 SSH 客户端或服务商管理。应用管理的服务商账户文件位于 `provider-accounts/`。 |
| 受管远端 daemon | SSH 用户的 `~/.moshi/daemon/` 保存运行文件、Unix 套接字凭据、日志和终端历史。 |

## 服务商账户与外部连接

请通过 Agent 自带的工具安装和登录。对于 Claude 集成，ELO 按 Anthropic 商业条款包含 `@anthropic-ai/claude-agent-sdk` 的 JavaScript 协议封装，安装包中排除了各平台原生二进制文件，Claude CLI 本身由用户自行提供。账户列表和模型目录使用系统账户与托管账户的缓存状态。手动刷新账户状态时，ELO 可以检查本地凭据文件，以及 macOS Keychain 中是否存在 Claude 登录项。本地用量汇总可以读取所选主机上的 Agent 日志。

读取第三方凭据的额度轮询（Claude、Cursor、OpenCode Go 与 Antigravity）**默认关闭（按需启用 / opt-in）**。除非你在设置（或 `provider-accounts.json`）中显式开启对应服务商的轮询，否则冷启动与后台轮询均不会执行任何第三方 macOS Keychain 读取，也不会发起任何私有额度 API 请求。启用后，状态栏会在启动时、每五分钟以及代理设置变更后查询额度，也支持手动刷新。查询使用各服务商自己的登录凭据。发送到桌面界面和手机的用量数据不含凭据。

| 功能 | 何时连接外部服务 |
| --- | --- |
| SSH、Git、MCP 和 Agent | ELO 连接你选择或配置的主机、代码仓库和工具服务。你启动的 Agent 可以用自己的登录信息连接其服务商。 |
| Claude 额度 | **默认关闭（按需启用）。** 仅在设置或 `provider-accounts.json` 中显式启用（`claudeUsagePolling: true`）后，ELO 才会从环境变量、macOS Keychain 或 `.credentials.json` 读取当前账户的 OAuth 令牌，向 Anthropic 查询用量。 |
| Codex 额度 | ELO 通过本机 `codex app-server` 查询额度，无法取得实时数据时读取本地会话日志。 |
| Cursor 额度 | **默认关闭（按需启用）。** 仅在设置或 `provider-accounts.json` 中显式启用（`cursorUsagePolling: true`）后，ELO 才会使用 macOS Keychain、CLI 登录文件或桌面端数据库中的 Cursor 登录凭据，向 Cursor 查询当前账期用量。 |
| OpenCode Go 额度 | **默认关闭（按需启用）。** 仅在设置或 `provider-accounts.json` 中显式启用（`opencodeUsagePolling: true`）后，ELO 才会从 `OPENCODE_AUTH_CONTENT`、`auth.json`、OpenCode 数据库或 `OPENCODE_API_KEY` 读取 Go 密钥，向 OpenCode Go 查询用量。 |
| Antigravity 额度 | **默认关闭（按需启用）。** 仅在设置或 `provider-accounts.json` 中显式启用（`antigravityUsagePolling: true`）后，ELO 才会使用支持该命令的 CLI 执行 `agy -p /usage --output-format json`。 |
| 更新 | 安装版会检查配置的 GitHub Releases 源，并可按更新设置在后台下载安装包。 |
| Bot 和连接器 | 配置并启用连接器或安排定时任务后，可按设置连接所选的代码托管、聊天或 Webhook 服务，发送获准访问的数据。 |
| 语音 | 可选的本地语音部署会从软件包和模型站点下载依赖与模型。选择外部回复或语音服务后，该功能需要的输入会发往配置的端点。 |
| 手机 | 直连配对使用 Tailscale。中继模式下两台设备连接你配置的中继，手机与 Mac 之间使用端到端加密。中继仍能看到地址、流量时间等连接元数据。APNs 见下文。 |

### 配置按需启用的后台额度轮询

所有读取第三方凭据的额度轮询默认均为 `false`（关闭）。如需按需启用或调整单项服务商，可在**设置**中修改，或在完全退出 ELO 后编辑当前配置 `userData` 目录中的 `provider-accounts.json`（官方 macOS 正式版完整路径为 `~/Library/Application Support/moshi-hub/provider-accounts.json`）。

在已有的 `preferences` 对象中，将需要开启轮询的服务商对应字段设为 `true`（或改回 `false` 关闭），并保留其他设置和账户信息。以下示例展示了四项按需启用轮询的默认关闭配置：

```json
{
  "version": 1,
  "preferences": {
    "claudeUsagePolling": false,
    "cursorUsagePolling": false,
    "opencodeUsagePolling": false,
    "antigravityUsagePolling": false
  }
}
```

保存文件后重新打开 ELO。四项开关未设置或设为 `false` 时，冷启动和后台轮询均不会读取任何第三方 Keychain，也不会调用私有额度 API。需要时仍可显式手动刷新。

## 知识库

在**设置 → 知识库**中选择要收集对话的主机。插件在写入原始层之前对所收集的对话文本脱敏，默认遮盖邮箱和私网 IP。可以用**总是脱敏**和**永不脱敏**列表调整匹配规则。脱敏基于规则，分享前仍需检查内容。终端历史和服务商的对话记录各自独立存储。

**知识层 Git 仓库**设置控制 Git 推送。留空时，知识层仓库保存在本机。配置远端后，知识层的新提交可推送到该远端。清空设置会停止后续推送，已推送的副本仍在远端。收集到的原始层存放在该仓库之外。配置的模型可能接收脱敏文本以生成摘要。

## 手机配对与通知

只给可信手机配对。已配对手机可通过加密桥接查看工作台数据，并与受支持的会话交互。不再需要时，在**设置 → 手机**中撤销手机授权。

桌面配置了 APNs，且兼容手机注册后，由 Mac 直接把通知发给 Apple。投递时附带接收设备的 APNs 令牌和应用 topic。通知载荷因类型而异。

- 会话通知可能包含会话显示名称和状态提示，以及会话 ID、主机 ID 和 Mac 证书指纹。
- **需要你**通知可能包含 Bot 名称或标题、卡片详情、角标数量、通知类别，以及卡片、审批、对话、执行、任务、主机或会话的参考 ID。
- 实时活动包含状态文字、状态值、时间戳和过期提示。后台通知可能带有角标数量、已解决卡片的键和 Mac 指纹。

如果通知可能显示在锁屏上，请留意会话名称和审批详情中的内容。

## 导出脱敏诊断片段

把相关报错、应用版本、macOS 版本和复现步骤整理到文本文件。更新器和 Agent 启动等部分错误会对消息进行清理。分享前逐项检查文本和截图，删除令牌、配对链接、私有 URL 和地址、邮箱、用户名、项目路径，以及对话或终端内容。只提供说明问题所需的片段。

发现疑似漏洞时，请按[安全政策](../../SECURITY.md)中的流程私下报告。
