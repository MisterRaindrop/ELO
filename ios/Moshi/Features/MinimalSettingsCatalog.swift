import Foundation
import MoshiCore

@MainActor
enum MinimalSettingsCatalog {
    // The root categories are independent of coordinator availability and live quota.
    static func buildSections(
        store: WorkspaceStore,
        hasCoordinator _: Bool,
        lang: ResolvedAppLanguage,
        query: String,
        quotaSummaryPercent _: String? = nil
    ) -> [MinimalSettingsSectionModel] {
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        func row(
            _ id: String, _ label: String,
            icon: MinimalSettingsIconKind, route: SystemRoute,
            terms: [String],
            accessibilityIdentifier: String
        ) -> MinimalSettingsRowItem? {
            guard search.isEmpty
                || label.lowercased().contains(search)
                || terms.contains(where: { $0.lowercased().contains(search) })
            else { return nil }
            return MinimalSettingsRowItem(
                id: id, label: label, detail: nil, icon: icon, warning: false,
                accessibilityIdentifier: accessibilityIdentifier, action: .route(route)
            )
        }

        func section(_ id: String, title: String? = nil, items: [MinimalSettingsRowItem?]) -> MinimalSettingsSectionModel {
            MinimalSettingsSectionModel(id: id, title: title, items: items.compactMap { $0 })
        }

        let connect = section("connect", items: [
            row("connections", lang.t("Connections & Devices", zh: "连接与设备"),
                icon: .link, route: .connection,
                terms: ["连接", "设备", "mac", "linux", "配对", "二维码", "中继", "relay", "space", "空间",
                        "节点", "路径", "tailscale", "lan", "诊断", "diagnostics", "链路", "自检",
                        "connection", "device", "uplink", store.macName],
                accessibilityIdentifier: "system.connection"),
        ])

        let prefs = section("prefs", title: lang.t("Preferences", zh: "应用偏好"), items: [
            row("general", lang.t("General", zh: "通用"),
                icon: .gear, route: .general,
                terms: ["通用", "general", "语言", "language", "中文", "english", "触感", "震动", "haptics",
                        "链接", "link", "浏览器", "browser"],
                accessibilityIdentifier: "system.general"),
            row("appearance", lang.t("Appearance", zh: "外观"),
                icon: .contrast, route: .appearance,
                terms: ["外观", "appearance", "主题", "theme", "浅色", "深色", "终端深色", "字体", "font",
                        "字号", "size", "风格", "style"],
                accessibilityIdentifier: "my.appearance"),
            row("terminal", lang.t("Sessions & Terminal", zh: "会话与终端"),
                icon: .term, route: .sessionMode,
                terms: ["会话", "终端", "session", "terminal", "聊天", "chat", "cli", "预测回显", "echo",
                        "快捷键", "keyboard", "shortcuts"],
                accessibilityIdentifier: "system.terminal"),
            row("voice", lang.t("Voice", zh: "语音"),
                icon: .mic, route: .voice,
                terms: ["语音", "voice", "mic", "麦克风", "豆包", "火山", "离线", "热词", "听写"],
                accessibilityIdentifier: "my.voice"),
            row("notifications", lang.t("Notifications", zh: "通知"),
                icon: .bell, route: .notifications,
                terms: ["通知", "notifications", "审批", "免打扰", "quiet", "灵动岛", "live activity", "锁屏", "响铃"],
                accessibilityIdentifier: "system.notifications"),
        ])

        let ai = section("ai", title: lang.t("AI & Bots", zh: "AI 与 Bot"), items: [
            row("aiAgent", lang.t("AI & Agent", zh: "AI 与 Agent"),
                icon: .spark, route: .aiAgent,
                terms: ["ai", "agent", "默认", "launch", "启动", "思考", "effort", "权限", "permission",
                        "worktree", "摘要", "summary", "模型", "model", "deepseek", "openai", "休眠",
                        "hibernation", "claude", "codex", "gemini", "antigravity"],
                accessibilityIdentifier: "system.aiAgent"),
            row("usage", lang.t("Usage & Accounts", zh: "用量与账号"),
                icon: .gauge, route: .usage,
                terms: ["用量", "账号", "usage", "quota", "accounts", "额度", "token", "绿墙", "claude",
                        "codex", "gemini", "故障转移", "failover", "自动切换", "reset credit"],
                accessibilityIdentifier: "system.usage"),
            row("bot", lang.t("Bot", zh: "Bot"),
                icon: .bot, route: .botHub,
                terms: ["bot", "控制", "预算", "budget", "防烧", "急停", "暂停", "pause", "唤醒", "awake",
                        "自动化", "automations", "定时", "schedule"],
                accessibilityIdentifier: "system.botControl"),
            row("knowledge", lang.t("Knowledge Base", zh: "知识库"),
                icon: .book, route: .knowledgeBase,
                terms: ["知识库", "knowledge", "经验", "审核", "review", "日报", "总结", "report", "search"],
                accessibilityIdentifier: "system.knowledgeBase"),
        ])

        let dev = section("dev", title: lang.t("Servers & Code", zh: "服务器与代码"), items: [
            row("ssh", lang.t("SSH Servers", zh: "SSH 服务器"),
                icon: .server, route: .hosts,
                terms: ["ssh", "服务器", "主机", "hosts", "mosh", "server", "添加"],
                accessibilityIdentifier: "system.hosts"),
            row("cloud", lang.t("Cloud", zh: "云端"),
                icon: .cloud, route: .cloud,
                terms: ["云端", "cloud", "codex", "claude", "vm", "沙箱", "sandbox", "远程算力"],
                accessibilityIdentifier: "system.cloud"),
            row("git", lang.t("Git & Worktree", zh: "Git 与 Worktree"),
                icon: .branch, route: .gitHub,
                terms: ["git", "pr", "draft", "草稿", "worktree", "清理", "cleanup", "孤立", "orphan", "分支"],
                accessibilityIdentifier: "system.gitDefaults"),
            row("mcp", lang.t("MCP & Plugins", zh: "MCP 与插件"),
                icon: .mcp, route: .mcpHub,
                terms: ["mcp", "工具", "服务", "插件", "plugin", "worker", "后台", "守护", "重启"],
                accessibilityIdentifier: "system.mcp"),
        ])

        let system = section("system", title: lang.t("System", zh: "系统"), items: [
            row("privacy", lang.t("Privacy & Data Saver", zh: "隐私与省流"),
                icon: .shield, route: .securityAndData,
                terms: ["隐私", "privacy", "安全", "security", "面容", "face id", "touch id", "应用锁", "lock",
                        "省流", "蜂窝", "cellular", "流量", "data saver"],
                accessibilityIdentifier: "system.securityAndData"),
            row("about", lang.t("About", zh: "关于"),
                icon: .info, route: .about,
                terms: ["关于", "about", "存储", "storage", "缓存", "cache", "开源", "license", "ghostty", "版本", "version"],
                accessibilityIdentifier: "system.about"),
        ])

        return [connect, prefs, ai, dev, system].filter { !$0.items.isEmpty }
    }
}
