import type { Language } from "../../../shared/contracts";
import type { SettingsIconName } from "./settings-icons";

/** Stable page ids keep existing links and remembered pages valid as navigation changes. */
export type CoreSettingsPage = "progress" | "spec" | "runtime" | "agents" | "models" | "network" | "cleanup";
export type TopLevelCoreSettingsPage = Exclude<CoreSettingsPage, "progress" | "spec" | "runtime" | "models">;
export type BotsConnectorFocus = "slack" | "discord" | "linear" | "github" | "gitlab" | "webhooks";
export type BotsConnectorSubpage = `connector:${BotsConnectorFocus}`;
export type BotsSettingsSubpage = "progress" | "runtime" | "connectors" | BotsConnectorSubpage;
export type BotsSubpageId = `bots:${BotsSettingsSubpage}`;
export type StaticSettingsPage =
  | TopLevelCoreSettingsPage
  | "providerAccounts"
  | "bots"
  | "profile"
  | "appearance"
  | "chat"
  | "sidebar"
  | "terminal"
  | "codeEditor"
  | "git"
  | "agentLaunch"
  | "notifications"
  | "shortcuts"
  | "plugins"
  | "knowledge"
  | "automation"
  | "voice"
  | "hosts"
  | "phone"
  | "stats"
  | "search"
  | "worktrees"
  | "floatingWorkspace"
  | "updates";

export type BotSettingsPageId = `bot:${string}`;
export type SettingsPage = StaticSettingsPage | BotSettingsPageId | BotsSubpageId;

export const corePages: readonly CoreSettingsPage[] = ["progress", "spec", "runtime", "agents", "models", "network", "cleanup"];
export const topLevelCorePages: readonly TopLevelCoreSettingsPage[] = ["agents", "network", "cleanup"];
export const botsSubpageIds: readonly BotsSubpageId[] = [
  "bots:progress",
  "bots:runtime",
  "bots:connectors",
  "bots:connector:slack",
  "bots:connector:discord",
  "bots:connector:linear",
  "bots:connector:github",
  "bots:connector:gitlab",
  "bots:connector:webhooks",
];

interface PageCopy {
  label: string;
  hint: string;
  /** Setting names on the page, for 搜索设置. */
  terms: readonly string[];
}

export interface SettingsPageInfo {
  id: StaticSettingsPage;
  icon: SettingsIconName;
  badge?: Record<Language, string>;
  "zh-CN": PageCopy;
  en: PageCopy;
}

const pages: Record<StaticSettingsPage, SettingsPageInfo> = {
  agents: {
    id: "agents", icon: "spark",
    "zh-CN": { label: "Agent 环境与分发", hint: "自动接入本机 Claude Code / Codex MCP 与内置 Skills，管理读写权限与高级接入。", terms: ["其他 Agent", "外部 Agent", "本机 MCP", "OpenCode", "MCP", "OAuth", "OAuth 2.1", "Claude Code", "Codex", "ChatGPT", "配对码", "只读", "受控写入", "完全访问", "允许写", "重新生成", "复制配置", "Skills", "自动安装", "分发", "环境", "知识库"] },
    en: { label: "Agent environment & sync", hint: "Auto-connect local Claude Code / Codex MCP and Skills, manage write permissions, and access advanced setup.", terms: ["Other Agents", "Outside Agents", "Local MCP", "OpenCode", "MCP", "OAuth", "OAuth 2.1", "Claude Code", "Codex", "ChatGPT", "Pairing code", "Read-only", "Supervised", "Full access", "Allow writes", "Regenerate", "Copy setup", "Skills", "Auto install", "Distribution", "Environment", "Knowledge base"] },
  },
  agentLaunch: {
    id: "agentLaunch", icon: "terminal",
    "zh-CN": { label: "Agent Client", hint: "管理 Agent Client、打开方式、默认项与启动命令", terms: ["代理", "Agents", "Agent", "智能体", "智能体打开方式", "聊天", "终端", "CLI", "新智能体", "全局权限", "默认 Agent", "已安装", "可安装", "默认模型", "思考深度", "权限", "启动命令", "命令覆盖", "额外参数", "环境变量", "本机", "主机", "启用", "Claude", "Codex", "Gemini", "Qwen Code", "Kimi", "OpenCode", "Cursor", "Copilot", "Goose", "Aider", "Antigravity", "Kiro"] },
    en: { label: "Agent Client", hint: "Manage Agent Clients, open mode, defaults and launch commands.", terms: ["Agents", "Agent", "Open agents as", "Chat", "Terminal", "CLI", "New agent", "Global permissions", "Default Agent", "Installed", "Available", "Default model", "Thinking", "Permissions", "Launch command", "Command override", "Extra arguments", "Environment", "This Mac", "Host", "Enabled", "Claude", "Codex", "Gemini", "Qwen Code", "Kimi", "OpenCode", "Cursor", "Copilot", "Goose", "Aider", "Antigravity", "Kiro"] },
  },
  providerAccounts: {
    id: "providerAccounts", icon: "accounts", badge: { "zh-CN": "可选", en: "Optional" },
    "zh-CN": { label: "AI 提供商账户", hint: "ELO 可直接使用你现有的提供商登录，需要在账户间切换或配置直连模型 API 时再添加。", terms: ["Claude", "Codex", "Antigravity", "反重力", "OpenCode", "Devin", "用量轮询", "切换账户", "系统默认", "添加账户", "插件用的模型", "DeepSeek", "OpenAI", "其他（OpenAI 兼容）", "基础地址", "API 密钥", "Ollama", "模型列表", "刷新模型", "自定义模型"] },
    en: { label: "AI provider accounts", hint: "ELO uses your existing provider logins automatically. Add accounts to switch between them, or configure direct model APIs.", terms: ["Claude", "Codex", "Antigravity", "OpenCode", "Devin", "Usage polling", "Switch account", "System default", "Add account", "Plugin model", "DeepSeek", "OpenAI", "OpenAI-compatible", "Base URL", "API key", "Ollama", "Model catalog", "Refresh models", "Custom model"] },
  },
  voice: {
    id: "voice", icon: "mic",
    "zh-CN": { label: "语音", hint: "语音讨论用的本地语音服务。通话引擎、对话后端和音色在语音讨论面板的「语音设置」里。", terms: ["本地语音服务", "Qwen", "语音输出", "语音识别", "一键部署本地语音", "LiveKit", "Ollama"] },
    en: { label: "Voice", hint: "The local voice service voice discussions use. Call engine, backend and voice are in the voice panel's own settings.", terms: ["Local voice service", "Qwen", "Speech output", "Speech recognition", "Deploy local voice", "LiveKit", "Ollama"] },
  },
  bots: {
    id: "bots", icon: "bot",
    "zh-CN": {
      label: "Bots",
      hint: "你的 AI 队友，拥有名字、记忆、连接器与推进规则。",
      terms: ["启用 Bots", "Bots"],
    },
    en: {
      label: "Bots",
      hint: "Your AI teammates with names, memory, connectors, and progress rules.",
      terms: ["Enable bots", "Bots"],
    },
  },
  automation: {
    id: "automation", icon: "calendar",
    "zh-CN": { label: "自动化", hint: "按时间自动做的事：Bot 的自动推进计划，以及插件的定时任务。", terms: ["自动推进", "自动推进计划", "定时任务", "立即运行", "错过执行时", "失败重试"] },
    en: { label: "Automation", hint: "What runs on a schedule: Bot auto-progress plans and plugin schedules.", terms: ["Auto-progress", "Schedules", "Run now", "Retries"] },
  },
  terminal: {
    id: "terminal", icon: "terminal",
    "zh-CN": { label: "终端", hint: "Shell、渲染器、会话和终端行为。", terms: ["终端 shell", "自定义 shell", "GPU 加速", "色彩对比", "内嵌图像", "显示终端里的图片", "图片预览", "滚动速度", "快速滚动", "TUI", "输入时滚动", "右键粘贴", "焦点跟随鼠标", "选中即复制", "去除边栏", "OSC 52", "剪贴板", "回滚行数", "词分隔符", "Option", "Alt", "JIS", "会话管理", "关闭视图", "结束 tmux 会话", "重启后台进程", "引擎灰度与回退", "Rust", "传统 Node"] },
    en: { label: "Terminal", hint: "Shell, renderer, sessions, and terminal behavior.", terms: ["Terminal shell", "Custom shell", "GPU acceleration", "Color contrast", "Inline images", "Image previews", "Scroll speed", "Fast scroll", "TUI", "Scroll on input", "Right-click paste", "Focus follows mouse", "Copy on select", "Trim gutter", "OSC 52", "Clipboard", "Scrollback", "Word separators", "Option", "Alt", "JIS", "Session management", "Close view", "End tmux session", "Restart daemon", "Engine rollout", "Rollback", "Rust", "Legacy Node"] },
  },
  codeEditor: {
    id: "codeEditor", icon: "spark",
    "zh-CN": {
      label: "代码编辑器",
      hint: "右侧 Monaco 代码内核的字体、自动保存、Git Diff/Blame、快捷键与行级 AI 模型（DeepSeek / OpenAI / Gemini / Claude）。",
      terms: ["代码编辑器", "代码编辑器快捷键", "Monaco", "Cursor", "行级 AI", "行级对话", "快速打开文件", "查找所有引用", "跳转行", "DeepSeek", "OpenAI", "Gemini", "Claude", "API 密钥", "Git Blame", "Git Diff", "自动保存", "TODO", "缩进", "空白字符", "OpenAI 兼容"],
    },
    en: {
      label: "Code editor",
      hint: "Monaco code workbench preferences, Git Diff/Blame, shortcuts, and inline AI models (DeepSeek / OpenAI / Gemini / Claude).",
      terms: ["Code editor", "Code editor shortcuts", "Monaco", "Cursor", "Inline AI", "Quick Open", "Find all references", "Go to line", "DeepSeek", "OpenAI", "Gemini", "Claude", "API key", "Git Blame", "Git Diff", "Auto save", "TODO", "Tab size", "Whitespace", "OpenAI-compatible"],
    },
  },
  floatingWorkspace: {
    id: "floatingWorkspace", icon: "workspace",
    "zh-CN": { label: "浮动工作区", hint: "独立于当前项目的本机终端、浏览器和 Markdown 草稿区，以及内置浏览器 Cookie 与登录态同步。", terms: ["浮动面板", "启用浮动工作区", "启动目录", "浮动按钮", "状态栏", "分屏", "Markdown", "浏览器", "Cookie", "Cookies", "登录态", "Session", "Chrome", "导入登录", "Mod+Alt+A"] },
    en: { label: "Floating workspace", hint: "Local terminals, browser tabs and Markdown notes independent of the current project, plus embedded browser cookies & sign-in sync.", terms: ["Floating panel", "Enable floating workspace", "Terminal directory", "Floating button", "Status bar", "Split", "Markdown", "Browser", "Cookie", "Cookies", "Sign-in import", "Session cookies", "Chrome", "Mod+Alt+A"] },
  },
  git: {
    id: "git", icon: "merge",
    "zh-CN": { label: "Git", hint: "Git 侧栏里的 AI 起草（提交信息、PR）用哪个 Agent、交给它什么，以及发给 Agent 的失败检查和评审意见，和创建 PR 的默认设置。", terms: ["显示 AI 操作", "AI 起草", "提交信息", "PR 标题和描述", "修复失败的检查", "处理评审意见", "命令模板", "自定义命令", "Claude Code", "Codex", "默认创建草稿", "创建 PR", "GitHub"] },
    en: { label: "Git", hint: "Which Agent the Git sidebar's AI drafts (commit messages, pull requests) run and what they are given, what is sent to an Agent for failed checks and review comments, and pull request defaults.", terms: ["Show AI actions", "AI draft", "Commit message", "Pull request details", "Broken checks fixes", "Review comment resolution", "Command template", "Custom command", "Claude Code", "Codex", "Draft by default", "Create pull request", "GitHub"] },
  },
  knowledge: {
    id: "knowledge", icon: "book",
    "zh-CN": { label: "知识库", hint: "知识库插件自己的设置，以及打开知识库。", terms: ["收集哪些主机", "原始层磁盘上限", "知识层 Git 仓库", "脱敏", "Wiki", "待审核"] },
    en: { label: "Knowledge base", hint: "The knowledge plugin's own settings, and opening the knowledge base.", terms: ["Hosts to collect", "Disk cap", "Git repository", "Redaction", "Wiki"] },
  },
  plugins: {
    id: "plugins", icon: "puzzle",
    "zh-CN": { label: "插件", hint: "ELO 自带的插件：启用或停用、自定义外观（外观工作室）、后台程序状态、定时任务与 MCP 工具。", terms: ["启用", "自定义外观", "外观工作室", "皮肤", "后台程序", "重启后台程序", "命令", "定时任务", "MCP 工具", "权限", "语音", "语音助手", "本地语音", "Gemini Live", "Qwen", "LiveKit"] },
    en: { label: "Plugins", hint: "Plugins bundled with ELO: on or off, Custom appearance (Skin studio), workers, schedules, and MCP tools.", terms: ["Enable", "Custom appearance", "Skin studio", "Skin", "Worker", "Commands", "Schedules", "MCP tools", "Permissions", "Voice", "Voice Assistant", "Local voice", "Gemini Live", "Qwen", "LiveKit"] },
  },
  profile: {
    id: "profile", icon: "accounts",
    "zh-CN": {
      label: "个人资料",
      hint: "自定义用户名与头像，保存在本机；后续接入账户登录时可跨设备同步。",
      terms: ["个人资料", "用户名", "昵称", "头像", "上传头像", "头像底色", "账户"],
    },
    en: {
      label: "Profile",
      hint: "Customize your display name and avatar locally. Ready for future account sign-in and sync.",
      terms: ["Profile", "Display name", "Username", "Avatar", "Photo", "Avatar color", "Account"],
    },
  },
  appearance: {
    id: "appearance", icon: "palette",
    "zh-CN": { label: "外观", hint: "主题、缩放、应用与终端外观，以及侧边栏和状态栏。", terms: ["主题", "浅色主题", "深色主题", "编辑器主题", "语言", "用户界面缩放", "IDE 字体", "终端排版", "Ghostty", "Kitty", "Warp", "YAML", "终端主题", "终端字体", "终端字号", "光标", "字重", "终端行高", "终端内边距", "非活动分屏", "分隔线粗细", "连字", "颜色覆写", "左侧边栏外观", "状态栏", "用量百分比", "用量格式", "对话文字"] },
    en: { label: "Appearance", hint: "Themes, zoom, app and terminal appearance, sidebar, and status bar.", terms: ["Theme", "Light theme", "Dark theme", "Editor theme", "Language", "UI zoom", "IDE font", "Terminal typography", "Ghostty", "Kitty", "Warp", "YAML", "Terminal theme", "Terminal font", "Terminal font size", "Cursor", "Font weight", "Terminal line height", "Terminal padding", "Inactive pane dimming", "Divider thickness", "Ligatures", "Color overrides", "Left sidebar appearance", "Status bar", "Usage percentage", "Usage format", "Conversation text"] },
  },
  chat: {
    id: "chat", icon: "chat",
    "zh-CN": { label: "Chat", hint: "选择聊天的外观和行为方式；默认以聊天还是终端打开在「Agent Client」里设置。", terms: ["聊天界面", "匹配终端外观", "对比度", "正文字号", "代码字号", "对话宽度", "回合活动", "内联视觉", "排队消息", "拼写检查", "空闲停止", "自动命名", "窗口快照", "SnapShots", "DoubleShift", "屏幕录制", "辅助功能"] },
    en: { label: "Chat", hint: "Choose how chats look and behave. Whether Agents open as chat or CLI is set in Agent Client.", terms: ["Chat UI", "Match terminal interface", "Contrast", "Text size", "Code text size", "Chat width", "Turn activity", "Inline visuals", "Queue follow-ups", "Spellcheck", "Idle stop", "Auto name", "Window SnapShots", "SnapShots", "DoubleShift", "Screen Recording", "Accessibility"] },
  },
  sidebar: {
    id: "sidebar", icon: "sidebar",
    "zh-CN": { label: "侧边栏", hint: "会话与 Bot 定位、工作台停靠和删除确认。", terms: ["从别处打开时，在侧栏展开并定位", "终端会话", "Bot 对话", "工作台多方向停靠与窗口磁吸（旧版）", "浮动"] },
    en: { label: "Sidebar", hint: "Reveal sessions and Bots, dock the workbench, and confirm deletions.", terms: ["Reveal in the sidebar", "Terminal sessions", "Bot conversations", "Multi-edge workbench docking & window snap (legacy)", "Floating panel"] },
  },
  notifications: {
    id: "notifications", icon: "bell",
    "zh-CN": { label: "通知", hint: "ELO 什么时候弹通知；终端的两项提醒在这里调。", terms: ["长命令跑完提醒", "响铃时也弹通知", "等你批准", "会话已完成", "Bot 通知"] },
    en: { label: "Notifications", hint: "When ELO sends a notification; the terminal's two reminders are set here.", terms: ["Notify when a long command ends", "Notify on the bell too", "Approval", "Session completed", "Bot notifications"] },
  },
  shortcuts: {
    id: "shortcuts", icon: "keyboard",
    "zh-CN": { label: "快捷键", hint: "ELO 里能用的快捷键。", terms: ["命令面板", "运行中心", "拆分", "关闭分屏", "放大分屏", "聊天 / 终端", "后退", "前进", "任务切换", "菜单"] },
    en: { label: "Shortcuts", hint: "The keyboard shortcuts in ELO.", terms: ["Command palette", "Runtime center", "Split", "Close pane", "Expand pane", "Chat / terminal", "Back", "Forward", "Task switcher", "Menus"] },
  },
  stats: {
    id: "stats", icon: "chart",
    "zh-CN": { label: "统计和使用情况", hint: "", terms: ["使用情况", "Token", "成本", "费用", "用量", "每日强度", "缓存读取占比", "已启动 Agent", "Agent 活动时间", "Agent 工作时间", "已创建 PR", "供应商", "最近会话", "Claude", "Codex", "Google", "Gemini", "Antigravity", "今天"] },
    en: { label: "Stats & usage", hint: "", terms: ["Usage", "Tokens", "Cost", "Daily intensity", "Cache read share", "Agents started", "Agent active time", "Agent working time", "PRs created", "Providers", "Recent sessions", "Claude", "Codex", "Google", "Gemini", "Antigravity", "Today"] },
  },
  search: {
    id: "search", icon: "search",
    "zh-CN": { label: "会话搜索", hint: "在这台 Mac 和各主机上全文搜索 Claude Code 和 Codex 的对话；每台电脑各自保存自己的搜索索引。", terms: ["对话搜索", "搜索对话", "在所有电脑上开启", "清除搜索数据", "关闭并清除", "索引", "会话历史"] },
    en: { label: "Session search", hint: "Search every Claude Code and Codex conversation on this Mac and your hosts; each computer keeps its own searchable index.", terms: ["Session search", "Search inside sessions", "Enable on all computers", "Clear search data", "Turn off and clear", "Index", "Session history"] },
  },
  hosts: {
    id: "hosts", icon: "plug",
    "zh-CN": { label: "SSH 主机", hint: "新建会话时从这里选连接。每台主机的会话保留方式决定新会话用 tmux 还是 ELO 后台进程。", terms: ["添加主机", "同步 ~/.ssh/config", "测试连接", "安装钩子", "Agent 钩子", "会话保留方式", "tmux", "后台进程", "mosh", "私钥", "密码", "SSH Agent", "自动连接"] },
    en: { label: "SSH hosts", hint: "The connections to choose from when starting a session. Each host's session keeper decides whether new sessions use tmux or the ELO background process.", terms: ["Add host", "Sync ~/.ssh/config", "Test connection", "Install hooks", "Agent hooks", "Session keeper", "tmux", "Background process", "mosh", "Private key", "Password", "SSH Agent", "Connect automatically"] },
  },
  phone: {
    id: "phone", icon: "phone",
    "zh-CN": { label: "手机", hint: "用 iPhone 看终端、批准 Agent 的请求、接 Bot 的通知。支持 Tailscale 直连或自建中继两种方式，Mac 需保持唤醒。", terms: ["连接 iPhone", "连接方式", "配对", "已配对设备", "撤销所有手机授权", "关闭手机连接", "Tailscale", "自建中继", "中继"] },
    en: { label: "Phone", hint: "Use an iPhone to see terminals, approve Agent requests and get Bot notifications. Connects via Tailscale direct or a self-hosted relay; the Mac must stay awake.", terms: ["Pair an iPhone", "Connection mode", "Pairing", "Paired devices", "Revoke all phones", "Turn off", "Tailscale", "Self-hosted relay", "Relay"] },
  },
  network: {
    id: "network", icon: "globe",
    "zh-CN": { label: "网络", hint: "分别配置应用代理与 AI 代理，互不干扰。", terms: ["HTTP 代理", "应用代理", "AI 代理", "代理绕过规则", "绕过规则", "将 AI 代理应用到本机终端", "将代理应用到本机终端", "本机终端", "本机 Agent 代理", "代理", "proxy", "http_proxy", "https_proxy", "no_proxy", "socks5"] },
    en: { label: "Network", hint: "Separate routing for App proxy and AI proxy.", terms: ["HTTP proxy", "App proxy", "AI proxy", "Proxy bypass rules", "Apply AI proxy to local terminals", "Apply proxy to local terminals", "Local Agent proxy", "Proxy", "http_proxy", "https_proxy", "no_proxy", "socks5"] },
  },
  worktrees: {
    id: "worktrees", icon: "merge",
    "zh-CN": { label: "Worktree 清理", hint: "设置是否默认通过 Worktree 启动新会话和删除方式，并检查各主机上项目仓库的 git worktree，看清删除会丢失什么，再删除不用的。", terms: ["worktree", "Worktree 驱动模式", "默认通过 Worktree 启动", "通过 Worktree 启动", "清理", "删除", "删除方式", "后台删除", "快速删除", "未提交的更改", "未推送的提交", "Git 忽略的本地文件", "已忽略的建议", "扫描 worktree 大小"] },
    en: { label: "Worktree cleanup", hint: "Choose whether new sessions start in a worktree by default and how worktrees are deleted, and check or delete git worktrees of your projects' repositories on every host.", terms: ["Worktrees", "Worktree-driven mode", "Start new sessions in a worktree by default", "Cleanup", "Delete", "How worktrees are deleted", "Delete in background", "Fast delete", "Uncommitted changes", "Unpushed commits", "Ignored local files", "Ignored suggestions", "Scan workspace sizes"] },
  },
  cleanup: {
    id: "cleanup", icon: "trash",
    "zh-CN": { label: "孤立 worktree 清理", hint: "清理已经没人用的 worktree。", terms: ["可清理的 worktree", "worktree", "删除"] },
    en: { label: "Orphan worktree cleanup", hint: "Remove worktrees nothing uses any more.", terms: ["Worktrees", "Remove"] },
  },
  updates: {
    id: "updates", icon: "sync",
    "zh-CN": { label: "更新", hint: "自动检查更新、私有仓库 Token 与当前版本信息。", terms: ["软件更新", "自动更新", "检查更新", "版本号", "GitHub Token", "重启升级"] },
    en: { label: "Updates", hint: "Automatic updates, private repo token, and version info.", terms: ["Software update", "Auto update", "Check for updates", "Version", "GitHub Token"] },
  },
};

export interface SettingsGroup {
  id: string;
  label: Record<Language, string>;
  pages: readonly StaticSettingsPage[];
}

export const settingsGroups: readonly SettingsGroup[] = [
  { id: "ai", label: { "zh-CN": "AI 能力", en: "AI capabilities" }, pages: ["agentLaunch", "providerAccounts"] },
  { id: "setup", label: { "zh-CN": "准备", en: "Set up" }, pages: ["agents", "bots", "phone", "worktrees"] },
  { id: "workflow", label: { "zh-CN": "工作流", en: "Workflows" }, pages: ["automation", "terminal", "codeEditor", "git", "knowledge", "plugins", "search", "floatingWorkspace"] },
  { id: "interface", label: { "zh-CN": "界面", en: "Interface" }, pages: ["profile", "appearance", "chat", "sidebar", "notifications", "shortcuts", "stats"] },
  { id: "remote", label: { "zh-CN": "远程主机", en: "Remote hosts" }, pages: ["hosts"] },
  { id: "advanced", label: { "zh-CN": "高级", en: "Advanced" }, pages: ["updates", "network", "cleanup"] },
];

export const settingsPageIds = Object.keys(pages) as StaticSettingsPage[];

const botsSubpageOrder: readonly ("progress" | "runtime" | "connectors")[] = ["progress", "runtime", "connectors"];

const botsSubpages: Record<BotsSettingsSubpage, Record<Language, PageCopy>> = {
  progress: {
    "zh-CN": {
      label: "推进与预算",
      hint: "Bot 推进任务的上限和运行方式；只影响之后开始的任务。",
      terms: ["推进与预算", "任务边界", "最长时间", "最多轮数", "群聊总预算", "同时推进", "总轮数", "总时长", "时间上限"],
    },
    en: {
      label: "Progress & budget",
      hint: "Limits and behaviour for Bot work; applies to tasks started later.",
      terms: ["Progress & budget", "Task limits", "Group budget", "Concurrent tasks", "Maximum rounds", "Maximum duration"],
    },
  },
  runtime: {
    "zh-CN": {
      label: "运行与恢复",
      hint: "所有 Bot 共用的唤醒、登录启动和中断恢复设置。",
      terms: ["运行与恢复", "保持 Mac 唤醒", "登录后启动 Bot Core", "重启后继续工作", "用量上限重置后自动继续"],
    },
    en: {
      label: "Runtime and recovery",
      hint: "Shared wake, login and interruption recovery settings for all Bots.",
      terms: ["Runtime and recovery", "Keep Mac awake", "Start Bot Core at login", "Restart recovery", "Resume work after restart", "Continue after usage limits reset"],
    },
  },
  connectors: {
    "zh-CN": {
      label: "连接器",
      hint: "让 Webhook、GitHub、GitLab、Slack、Discord 和 Linear 叫醒 Bot，以及等你处理的访问请求。",
      terms: [
        "连接器", "Webhook", "Webhook 监听", "局域网", "GitHub", "GitLab", "gh", "gh 账号", "glab",
        "Slack", "Discord", "Linear", "飞书", "Lark", "Feishu", "Telegram", "Jira", "Jira Cloud",
        "组织", "访问令牌", "PR 事件", "MR 事件", "访问请求", "谁可以叫它", "gitlab.example.com",
      ],
    },
    en: {
      label: "Connectors",
      hint: "Let webhooks, GitHub, GitLab, Slack, Discord and Linear wake Bots, and manage pending access requests.",
      terms: [
        "Connectors", "Webhook", "Webhooks", "Webhook listener", "LAN", "GitHub", "GitLab", "gh", "gh accounts", "glab",
        "Slack", "Discord", "Linear", "Lark", "Feishu", "Telegram", "Jira", "Jira Cloud",
        "Organizations", "Access token", "PR events", "MR events", "Access requests", "Who can ask",
      ],
    },
  },
  "connector:slack": {
    "zh-CN": {
      label: "Slack",
      hint: "管理 Slack 应用、配对与工作区分配。",
      terms: ["Slack"],
    },
    en: {
      label: "Slack",
      hint: "Manage Slack apps, pairing and workspace assignments.",
      terms: ["Slack"],
    },
  },
  "connector:discord": {
    "zh-CN": {
      label: "Discord",
      hint: "管理 Discord Bot、邀请链接与监听频道。",
      terms: ["Discord"],
    },
    en: {
      label: "Discord",
      hint: "Manage Discord bots, invite links and listened channels.",
      terms: ["Discord"],
    },
  },
  "connector:linear": {
    "zh-CN": {
      label: "Linear",
      hint: "管理 Linear 工作区账号与访问密钥。",
      terms: ["Linear"],
    },
    en: {
      label: "Linear",
      hint: "Manage Linear workspace accounts and API keys.",
      terms: ["Linear"],
    },
  },
  "connector:github": {
    "zh-CN": {
      label: "GitHub",
      hint: "管理本机 gh 账号、组织列表与 PR 事件轮询。",
      terms: ["GitHub", "gh"],
    },
    en: {
      label: "GitHub",
      hint: "Manage local gh accounts, organizations and PR event polling.",
      terms: ["GitHub", "gh"],
    },
  },
  "connector:gitlab": {
    "zh-CN": {
      label: "GitLab",
      hint: "管理本机 glab 自动连接、自建主机访问令牌与 MR 事件轮询。",
      terms: ["GitLab", "glab"],
    },
    en: {
      label: "GitLab",
      hint: "Manage local glab auto-detection, self-hosted tokens and MR event polling.",
      terms: ["GitLab", "glab"],
    },
  },
  "connector:webhooks": {
    "zh-CN": {
      label: "Webhook 监听",
      hint: "管理本机 Webhook 监听地址、端口与待处理访问请求。",
      terms: ["Webhook", "Webhook 监听"],
    },
    en: {
      label: "Webhook listener",
      hint: "Manage local webhook listener address, port and pending access requests.",
      terms: ["Webhook", "Webhook listener"],
    },
  },
};

export function botsConnectorFocusOf(subpage: BotsSettingsSubpage): BotsConnectorFocus | undefined {
  return subpage.startsWith("connector:") ? (subpage.slice("connector:".length) as BotsConnectorFocus) : undefined;
}

export function botsSubpageInfo(subpage: BotsSettingsSubpage): Record<Language, { label: string; hint: string }> {
  return botsSubpages[subpage];
}

export function isBotsSubpage(value: unknown): value is BotsSubpageId {
  return typeof value === "string" && (botsSubpageIds as readonly string[]).includes(value);
}

export function botsSubpageOf(page: SettingsPage): BotsSettingsSubpage | undefined {
  return isBotsSubpage(page) ? (page.slice(5) as BotsSettingsSubpage) : undefined;
}

/** Existing ids stay canonical. Descriptive links and old section links resolve at every entry. */
export const settingsPageAliases = {
  agentAccess: "agents",
  models: "providerAccounts",
  pluginModels: "providerAccounts",
  providers: "providerAccounts",
  "provider-accounts": "providerAccounts",
  progress: "bots:progress",
  spec: "bots",
  "bots:spec": "bots",
  runtime: "bots:runtime",
  connectors: "bots:connectors",
  botProgress: "bots:progress",
  botVerification: "bots",
  botRuntime: "bots:runtime",
  "floating-workspace": "floatingWorkspace",
  "code-editor": "codeEditor",
  terminalAppearance: "appearance",
} as const satisfies Record<string, StaticSettingsPage | BotsSubpageId>;

export function resolveBotsInitialSubpage(value: unknown): BotsSettingsSubpage | undefined {
  const resolved = resolveSettingsPage(value);
  return resolved ? botsSubpageOf(resolved) : undefined;
}

export function isBotSettingsPage(value: unknown): value is BotSettingsPageId {
  if (typeof value !== "string" || !value.startsWith("bot:")) return false;
  try { return Boolean(decodeURIComponent(value.slice(4))); } catch { return false; }
}

export function isSettingsPage(value: unknown): value is SettingsPage {
  return typeof value === "string" && (Object.hasOwn(pages, value) || isBotsSubpage(value) || isBotSettingsPage(value));
}

export function resolveSettingsPage(value: unknown): SettingsPage | undefined {
  if (isSettingsPage(value)) return value;
  return typeof value === "string" && Object.hasOwn(settingsPageAliases, value)
    ? settingsPageAliases[value as keyof typeof settingsPageAliases] : undefined;
}

export function settingsPageInfo(page: StaticSettingsPage): SettingsPageInfo {
  return pages[page];
}

export interface SettingsSearchHit {
  page: SettingsPage;
  /** The setting name that matched, when the page's own name did not. */
  term?: string;
}

/**
 * The offered pages matching what was typed in 搜索设置: by name or hint, or by a setting on the
 * page (in either language, so a remembered English name still finds the Chinese page). Order
 * follows the navigation.
 */
export function searchSettings(query: string, offered: ReadonlySet<SettingsPage>, language: Language): SettingsSearchHit[] {
  const needle = query.trim().toLocaleLowerCase();
  const hits: SettingsSearchHit[] = [];
  const otherLang: Language = language === "zh-CN" ? "en" : "zh-CN";
  const matches = (text: string): boolean => text.toLocaleLowerCase().includes(needle);
  for (const group of settingsGroups) {
    for (const page of group.pages) {
      if (!offered.has(page)) continue;
      if (!needle) {
        hits.push({ page });
        continue;
      }
      const info = pages[page];
      const own = info[language];
      const other = info[otherLang];
      if (matches(own.label) || matches(other.label)) {
        hits.push({ page });
        continue;
      }
      if (page === "bots") {
        let subHit: SettingsSearchHit | undefined;
        for (const sub of botsSubpageOrder) {
          const subOwn = botsSubpages[sub][language];
          const subOther = botsSubpages[sub][otherLang];
          if (matches(subOwn.label) || matches(subOther.label)) {
            subHit = { page: `bots:${sub}`, term: subOwn.label };
            break;
          }
          const subTerm = subOwn.terms.find(matches) ?? subOther.terms.find(matches);
          if (subTerm) {
            subHit = { page: `bots:${sub}`, term: subTerm };
            break;
          }
        }
        if (!subHit) {
          for (const sub of botsSubpageOrder) {
            const subOwn = botsSubpages[sub][language];
            const subOther = botsSubpages[sub][otherLang];
            if (matches(subOwn.hint) || matches(subOther.hint)) {
              subHit = { page: `bots:${sub}`, term: subOwn.label };
              break;
            }
          }
        }
        if (subHit) {
          hits.push(subHit);
          continue;
        }
      }
      const term = own.terms.find(matches) ?? other.terms.find(matches);
      if (term) hits.push({ page, term });
      else if (matches(own.hint)) hits.push({ page });
    }
  }
  return hits;
}
