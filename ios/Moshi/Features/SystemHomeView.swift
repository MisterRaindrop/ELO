import SwiftUI
import MoshiCore

enum SystemRoute: Hashable {
    case connection, diagnostics, envDoctor, aiSettings, agentDefaults, runtimeControls, botControl, gitDefaults, knowledgeBase, pluginWorkers, worktreeCleanup, usage, voice, hosts, mcpServers, sessionMode, appearance, shortcuts, notifications, securityAndData, storage, about
    case workspaces, unlinkedSessions, automations
    case general, aiAgent, botHub, cloud, gitHub, mcpHub, addDevice
    case nodeDetail(nodeID: String)
    case nodeDiagnostics(nodeID: String)
}

/// The settings tab: one plain list, the paired Mac on top.
struct SystemHomeView: View {
    @Binding var path: [SystemRoute]
    var coordinator: NavigationCoordinator? = nil
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var settingsQuery = ""

    private func matchesSearch(_ terms: String...) -> Bool {
        let q = settingsQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return true }
        return terms.contains { $0.lowercased().contains(q) }
    }

    init(path: Binding<[SystemRoute]>, coordinator: NavigationCoordinator? = nil) {
        _path = path
        self.coordinator = coordinator
    }

    var body: some View {
        let showConnection = matchesSearch(store.macName, "mac", "配对", "连接", "connection")
        let showDiagnostics = matchesSearch("诊断", "diagnostics", "连接", "network")
        let showEnvDoctor = matchesSearch("cli", "doctor", "体检", "环境", "更新", "update")
        let showHosts = matchesSearch("主机", "hosts", "mosh", "ssh", "server")
        let showMCP = matchesSearch("mcp", "工具", "服务")
        let showAISettings = matchesSearch("ai", "摘要", "summary", "模型", "model", "deepseek", "openai", "供应商", "provider", "轮询", "polling", "AI Summary & Models", "AI 摘要与模型")
        let showAgentDefaults = matchesSearch("agent", "默认", "launch", "启动", "思考", "effort", "权限", "worktree", "claude", "codex", "gemini", "antigravity", "Default Agent & Launch", "默认 Agent 与启动偏好", "permission")
        let showUsage = matchesSearch("用量", "账号", "usage", "quota", "accounts", "额度", "token", "绿墙")
        let showRuntimeControls = matchesSearch("故障转移", "failover", "自动切换", "休眠", "hibernation", "cloud vm", "沙箱", "vm", "Failover, Hibernation & VMs", "故障转移与休眠")
        let showVoice = matchesSearch("语音", "voice", "mic", "麦克风")
        let showWorktreeCleanup = matchesSearch("worktree", "清理", "cleanup", "孤立", "orphan", "git", "分支", "Worktree Cleanup", "Worktree 清理")
        let showBotControl = matchesSearch("bot", "控制", "预算", "budget", "防烧", "唤醒", "awake", "暂停", "pause", "重启", "Bot Controls & Budget", "Bot 控制与预算")
        let showGitDefaults = matchesSearch("git", "pr", "draft", "草稿", "默认", "ai", "claude", "codex", "Git Defaults", "Git 默认偏好")
        let showKnowledgeBase = matchesSearch("知识库", "knowledge", "经验", "审核", "review", "日报", "总结", "report", "search", "Knowledge Base")
        let showPluginWorkers = matchesSearch("插件", "plugin", "后台", "worker", "守护", "重启", "restart", "Plugin Workers", "插件与后台守护")
        let showAutomations = coordinator != nil && matchesSearch("自动化", "automations", "定时", "schedule")
        let showSessionMode = matchesSearch("会话", "终端", "terminal", "chat", "字号", "字体", "快捷键")
        let showLinks = matchesSearch("链接", "link", "browser", "浏览器")
        let showAppearance = matchesSearch("外观", "appearance", "theme", "深色", "浅色", "主题")
        let showLanguage = matchesSearch("语言", "language", "中文", "english")
        let showNotifications = matchesSearch("通知", "notification", "免打扰", "quiet", "灵动岛", "审批", "响铃", "Notifications & Live Activity", "通知与灵动岛", "quiet hours", "approval", "bell")
        let showHaptics = matchesSearch("触感", "haptics", "震动")
        let showSecurityAndData = matchesSearch("面容", "face id", "touch id", "应用锁", "lock", "安全", "security", "生物", "biometric", "省流", "蜂窝", "cellular", "流量", "data saver", "Security & Data Saver", "安全与省流")
        let showStorage = matchesSearch("存储", "storage", "缓存", "cache")
        let showAbout = matchesSearch("关于", "about", "版本", "version", "license")

        NavigationStack(path: $path) {
            List {
                if showConnection || showDiagnostics || showEnvDoctor || showHosts || showMCP {
                    Section {
                        if showConnection {
                            NavigationLink(value: SystemRoute.connection) { macRow }
                                .listRowBackground(palette.background)
                                .accessibilityIdentifier("system.connection")
                        }
                        if showDiagnostics {
                            row(.diagnostics, lang.t("Connection Diagnostics", zh: "连接诊断"),
                                detail: !store.isRemote ? lang.t("Not Paired", zh: "未配对") : (store.connectionError == nil ? lang.t("Healthy", zh: "正常") : lang.t("Needs Attention", zh: "需检查")),
                                icon: "waveform.path.ecg",
                                warning: store.isRemote && store.connectionError != nil)
                        }
                        if showEnvDoctor {
                            row(.envDoctor, lang.t("CLI Updates & Environment Check", zh: "CLI 更新与环境体检"), icon: "stethoscope")
                        }
                        if showHosts {
                            row(.hosts, lang.t("Hosts & Mosh", zh: "主机与 Mosh 连接"), icon: "server.rack")
                                .accessibilityIdentifier("system.hosts")
                        }
                        if showMCP {
                            row(.mcpServers, "MCP 服务", icon: "puzzlepiece.extension")
                        }
                    }
                    .listSectionSeparator(.hidden, edges: .top)
                }

                if showAISettings || showAgentDefaults || showUsage || showRuntimeControls || showVoice {
                    Section {
                        if showAISettings {
                            row(.aiSettings, lang.t("AI Summary & Models", zh: "AI 摘要与模型"), icon: "sparkles")
                                .accessibilityIdentifier("system.aiSettings")
                        }
                        if showAgentDefaults {
                            row(.agentDefaults, lang.t("Default Agent & Launch", zh: "默认 Agent 与启动偏好"), icon: "slider.horizontal.3")
                                .accessibilityIdentifier("system.agentDefaults")
                        }
                        if showUsage {
                            row(.usage, lang.t("Usage & Accounts", zh: "用量与账号"), icon: "gauge.medium")
                        }
                        if showRuntimeControls {
                            row(.runtimeControls, lang.t("Failover, Hibernation & VMs", zh: "故障转移与休眠"), icon: "arrow.triangle.2.circlepath.circle")
                                .accessibilityIdentifier("system.runtimeControls")
                        }
                        if showVoice {
                            row(.voice, lang.t("Voice Input", zh: "语音输入"), detail: VoiceSettings.shared.preferences.mode.title, icon: "mic")
                                .accessibilityIdentifier("my.voice")
                        }
                    } header: {
                        ListHeader(title: lang.t("AI & Quotas", zh: "AI 能力与额度"))
                    }
                    .listSectionSeparator(.hidden)
                }

                if showBotControl || showGitDefaults || showKnowledgeBase || showPluginWorkers || showWorktreeCleanup || showAutomations {
                    Section {
                        if showBotControl {
                            row(.botControl, lang.t("Bot Controls & Budget", zh: "Bot 控制与预算"), icon: "cpu")
                                .accessibilityIdentifier("system.botControl")
                        }
                        if showGitDefaults {
                            row(.gitDefaults, lang.t("Git Defaults", zh: "Git 默认偏好"), icon: "arrow.triangle.pull")
                                .accessibilityIdentifier("system.gitDefaults")
                        }
                        if showKnowledgeBase {
                            row(.knowledgeBase, lang.t("Knowledge Base", zh: "知识库"), icon: "books.vertical")
                                .accessibilityIdentifier("system.knowledgeBase")
                        }
                        if showPluginWorkers {
                            row(.pluginWorkers, lang.t("Plugin Workers", zh: "插件与后台守护"), icon: "shippingbox")
                                .accessibilityIdentifier("system.pluginWorkers")
                        }
                        if showWorktreeCleanup {
                            row(.worktreeCleanup, lang.t("Worktree Cleanup", zh: "Worktree 清理"), icon: "arrow.triangle.branch")
                                .accessibilityIdentifier("system.worktreeCleanup")
                        }
                        if showAutomations {
                            row(.automations, lang.t("Automations", zh: "自动化"), icon: "bolt")
                        }
                    } header: {
                        ListHeader(title: lang.t("Workflows & Cleanup", zh: "工作流与清理"))
                    }
                    .listSectionSeparator(.hidden)
                }

                if showSessionMode || showLinks || showAppearance || showLanguage || showNotifications || showHaptics {
                    Section {
                        if showSessionMode {
                            row(.sessionMode, lang.t("Sessions & Terminal", zh: "会话与终端"), detail: sessionDetail, icon: "terminal")
                        }
                        if showLinks {
                            Picker(selection: Binding(
                                get: { store.preferences.resolvedLinkOpenMode },
                                set: { store.preferences.publicLinkOpenMode = $0 }
                            )) {
                                Text(lang.t("In-App Browser", zh: "应用内打开")).tag(LinkOpenMode.inApp)
                                Text(lang.t("External Browser", zh: "外部浏览器打开")).tag(LinkOpenMode.external)
                            } label: {
                                HStack(spacing: 12) {
                                    RowGlyph(symbol: "globe")
                                    Text(lang.t("Public Links", zh: "公网链接打开方式")).font(.body).foregroundStyle(palette.ink)
                                }
                                .frame(minHeight: 30)
                            }
                            .listRowBackground(palette.background)
                        }
                        if showAppearance {
                            row(.appearance, lang.t("Appearance", zh: "外观"), detail: store.preferences.resolvedTheme.localizedTitle(in: lang), icon: "circle.lefthalf.filled")
                                .accessibilityIdentifier("my.appearance")
                        }
                        if showLanguage {
                            Picker(selection: Binding(
                                get: { store.preferences.resolvedAppLanguage },
                                set: { next in
                                    store.preferences.appLanguage = next
                                    EloL10n.setOverride(next)
                                    BotMonitor.registerCategories()
                                }
                            )) {
                                ForEach(AppLanguage.allCases) { option in
                                    Text(option.localizedTitle(in: lang)).tag(option)
                                }
                            } label: {
                                HStack(spacing: 12) {
                                    RowGlyph(symbol: "character.bubble")
                                    Text(lang.t("Language", zh: "语言")).font(.body).foregroundStyle(palette.ink)
                                }
                                .frame(minHeight: 30)
                            }
                            .listRowBackground(palette.background)
                            .accessibilityIdentifier("system.language")
                        }
                        if showNotifications {
                            row(.notifications, lang.t("Notifications & Live Activity", zh: "通知与灵动岛"),
                                detail: store.preferences.liveActivityEnabled == true ? lang.t("On", zh: "已开启") : lang.t("Off", zh: "已关闭"), icon: "bell")
                        }
                        if showHaptics {
                            Toggle(isOn: Binding(
                                get: { MoshiHaptics.isEnabled },
                                set: {
                                    MoshiHaptics.isEnabled = $0
                                    if $0 { MoshiHaptics.play(.selection) }
                                }
                            )) {
                                HStack(spacing: 12) {
                                    RowGlyph(symbol: "iphone.radiowaves.left.and.right")
                                    Text(lang.t("Haptics", zh: "触感反馈")).font(.body).foregroundStyle(palette.ink)
                                }
                                .frame(minHeight: 30)
                            }
                            .listRowBackground(palette.background)
                        }
                    } header: {
                        ListHeader(title: lang.t("Sessions & Appearance", zh: "会话与外观"))
                    }
                    .listSectionSeparator(.hidden)
                }

                if showSecurityAndData || showStorage || showAbout {
                    Section {
                        if showSecurityAndData {
                            row(.securityAndData, lang.t("Security & Data Saver", zh: "安全与省流"), detail: securityAndDataDetail, icon: "lock.shield")
                                .accessibilityIdentifier("system.securityAndData")
                        }
                        if showStorage {
                            row(.storage, lang.t("Storage", zh: "存储"), detail: store.persistenceError == nil ? lang.t("Healthy", zh: "正常") : lang.t("Needs Attention", zh: "需要检查"),
                                icon: "internaldrive", warning: store.persistenceError != nil)
                                .accessibilityIdentifier("settings.storage")
                        }
                        if showAbout {
                            row(.about, lang.t("About", zh: "关于"), detail: SystemAboutView.version, icon: "info.circle")
                        }
                    } header: {
                        ListHeader(title: lang.t("This iPhone", zh: "本机"))
                    }
                    .listSectionSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle(lang.t("Settings", zh: "设置"))
            .navigationBarTitleDisplayMode(.large)
            .searchable(text: $settingsQuery, prompt: lang.t("Search settings…", zh: "搜索设置…"))
            .navigationDestination(for: SystemRoute.self, destination: destination)
        }
    }

    private var macRow: some View {
        HStack(spacing: 14) {
            Image(systemName: "laptopcomputer")
                .font(.system(size: 22, weight: .regular))
                .foregroundStyle(palette.ink)
                .frame(width: 52, height: 52)
                .overlay(Circle().strokeBorder(palette.ink, lineWidth: 1.5))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(store.macName).font(.title3.weight(.semibold)).foregroundStyle(palette.ink).lineLimit(1)
                HStack(spacing: 5) {
                    Circle().fill(connected ? palette.okDot : palette.faint).frame(width: 7, height: 7)
                        .accessibilityHidden(true)
                    Text("\(connectionState) · \(activeRouteLabel)")
                        .font(.subheadline).foregroundStyle(palette.secondary).lineLimit(1)
                }
            }
        }
        .padding(.vertical, 6)
    }

    private var activeRouteLabel: String {
        store.isRemote
            ? store.activeRoute.shortLabel(in: lang)
            : store.preferences.resolvedConnectionPath
    }

    private var connected: Bool {
        store.isRemote && store.lastSyncedAt != nil && store.connectionError == nil
    }

    private var connectionState: String {
        if connected { return lang.t("Connected", zh: "已连接") }
        if !store.isRemote { return lang.t("Not Paired", zh: "未配对") }
        return store.isRefreshing ? lang.t("Connecting", zh: "正在连接") : lang.t("Offline", zh: "离线")
    }

    private var sessionDetail: String {
        let preferences = store.preferences
        let mode = preferences.resolvedDefaultSessionView == .chat ? lang.t("Chat", zh: "聊天模式") : lang.t("CLI Terminal", zh: "CLI 终端")
        return "\(mode) · \(preferences.terminalSize) pt"
    }

    private var securityAndDataDetail: String? {
        let security = BiometricSecurityManager.shared
        let saver = MobileDataSaver.shared
        var parts: [String] = []
        if security.appLockEnabled { parts.append(security.biometryDisplayName) }
        if saver.enabled { parts.append(lang.t("Data Saver", zh: "省流")) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func row(_ route: SystemRoute, _ title: String, detail: String? = nil, icon: String, warning: Bool = false) -> some View {
        NavigationLink(value: route) {
            HStack(spacing: 12) {
                RowGlyph(symbol: icon)
                Text(title).font(.body).foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                if warning {
                    Circle().fill(palette.needDot).frame(width: 7, height: 7).accessibilityHidden(true)
                }
                if let detail {
                    Text(detail).font(.body).foregroundStyle(warning ? palette.need : palette.secondary).lineLimit(1)
                }
            }
            .frame(minHeight: 30)
        }
        .listRowBackground(palette.background)
    }

    @ViewBuilder private func destination(_ route: SystemRoute) -> some View {
        switch route {
        case .connection: MacConnectionView()
        case .diagnostics: ConnectionDiagnosticsView()
        case .envDoctor: EnvironmentDoctorView()
        case .aiSettings: AISettingsView()
        case .agentDefaults: AgentDefaultsSettingsView()
        case .runtimeControls: RuntimeControlsSettingsView()
        case .botControl: BotControlSettingsView()
        case .gitDefaults: GitDefaultsSettingsView()
        case .knowledgeBase: KnowledgeBaseView()
        case .pluginWorkers: PluginWorkersView()
        case .worktreeCleanup: WorktreeCleanupView()
        case .usage: UsageAndAccountsView()
        case .voice: VoiceSettingsView()
        case .hosts: HostsManagementView()
        case .mcpServers: MCPServersView()
        case .workspaces:
            if let coordinator { WorkspacesDirectoryView(onlyHostID: nil, coordinator: coordinator) }
        case .unlinkedSessions:
            if let coordinator { UnlinkedSessionsListView(coordinator: coordinator) }
        case .automations:
            if let coordinator { AutomationsListView(coordinator: coordinator) }
        case .sessionMode: SessionModeSettingsView()
        case .appearance: AppearanceSettingsView()
        case .shortcuts: TerminalShortcutSettings()
        case .notifications: SessionNotificationSettings()
        case .securityAndData: SecurityAndDataSettingsView()
        case .storage: CacheRecoveryView()
        case .about: SystemAboutView()
        case .general: GeneralSettingsView()
        case .aiAgent: SettingsAIAgentHubView()
        case .botHub: SettingsBotHubView(coordinator: coordinator)
        case .cloud: SettingsCloudView()
        case .gitHub: SettingsGitWorktreeHubView()
        case .mcpHub: SettingsMCPPluginsHubView()
        case .addDevice: SettingsAddDeviceView()
        case .nodeDetail(let nodeID): SettingsNodeDetailView(nodeID: nodeID, path: $path)
        case .nodeDiagnostics(let nodeID): SingleNodeDiagnosticsView(nodeID: nodeID)
        }
    }
}

struct SessionModeSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    init() {}

    var body: some View {
        List {
            Section(lang.t("Session Mode (Chat / CLI Terminal)", zh: "会话模式（聊天 / CLI 终端）")) {
                DefaultSessionViewPicker()
                    .listRowBackground(palette.card)
            }

            Section {
                SessionStylePicker()
                    .listRowBackground(palette.card)
            } header: {
                Text(lang.t("Chat & Terminal Style", zh: "聊天和终端风格"))
            } footer: {
                Text(SessionStylePicker.explanation(in: lang))
            }
            .listSectionSeparator(.hidden)

            Section(lang.t("Ghostty Terminal", zh: "Ghostty 终端")) {
                Group {
                    TerminalDarkToggle()
                    Picker(lang.t("Font", zh: "字体"), selection: Binding(
                        get: { store.preferences.terminalFont },
                        set: { store.preferences.terminalFont = $0 }
                    )) {
                        ForEach(TerminalFont.allCases) { font in
                            Text(font.title).tag(font)
                        }
                    }
                    Stepper(value: Binding(
                        get: { store.preferences.terminalSize },
                        set: { _ = store.setTerminalSize(String($0)) }
                    ), in: 10...24) {
                        LabeledContent(lang.t("Font Size", zh: "字号"), value: "\(store.preferences.terminalSize) pt")
                    }
                    NavigationLink {
                        TerminalShortcutSettings()
                    } label: {
                        Label(lang.t("Terminal Shortcuts", zh: "终端快捷键"), systemImage: "keyboard")
                    }
                }
                .listRowBackground(palette.card)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle(lang.t("Sessions & Terminal", zh: "会话与终端"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct HostsManagementView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var addingHost = false

    var body: some View {
        List {
            Section(lang.t("Remote SSH / Mosh Hosts", zh: "远端 SSH / Mosh 主机")) {
                if store.snapshot.hosts.isEmpty {
                    Text(lang.t("No hosts yet", zh: "暂无主机")).foregroundStyle(.secondary)
                        .listRowBackground(palette.card)
                }
                ForEach(store.snapshot.hosts) { host in
                    NavigationLink {
                        SystemHostDestination(hostID: host.id)
                    } label: {
                        HStack(spacing: 10) {
                            Circle()
                                .fill(host.online ? palette.okDot : palette.faint)
                                .frame(width: 8, height: 8)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(host.name)
                                Text("\(host.online ? lang.t("Online", zh: "在线") : lang.t("Offline", zh: "离线")) · \(host.preferredTransport == "mosh" ? "Mosh" : "SSH")")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .listRowBackground(palette.card)
                }
            }
            if store.isRemote, store.snapshot.hosts.count > 1 {
                Section {
                    NavigationLink {
                        RemoteOrderView()
                    } label: {
                        Label(lang.t("Reorder Hosts", zh: "主机排序"), systemImage: "arrow.up.arrow.down")
                    }
                    .listRowBackground(palette.card)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle(lang.t("Hosts", zh: "主机管理"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(lang.t("Add Host", zh: "添加主机"), systemImage: "plus") { addingHost = true }
            }
        }
        .sheet(isPresented: $addingHost) {
            NavigationStack {
                AddHostView { _ in addingHost = false }
            }
        }
        .refreshable { await store.refreshRemote() }
    }
}

private struct SystemHostDestination: View {
    let hostID: String
    @Environment(WorkspaceStore.self) private var store
    @State private var sessionID: String?

    var body: some View {
        HostRouterView(hostID: hostID) { sessionID = $0.id }
            .navigationDestination(item: $sessionID) { id in
                SessionPagerView(sessionID: id, sessionIDs: store.snapshot.sessions.filter { $0.hostID == hostID }.map(\.id))
            }
    }
}

private struct SystemAboutView: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    static var version: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        return build.map { "\(version) (\($0))" } ?? version
    }

    var body: some View {
        List {
            Section {
                LabeledContent(lang.t("Version", zh: "版本"), value: Self.version)
                    .listRowBackground(palette.card)
            }
            Section(lang.t("Open Source Licenses", zh: "开源许可")) {
                NavigationLink("Ghostty · MIT") { GhosttyLicenseView() }
                    .listRowBackground(palette.card)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle(lang.t("About", zh: "关于"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct GhosttyLicenseView: View {
    @Environment(\.eloLanguage) private var lang

    private var license: String {
        guard let url = Bundle.main.url(forResource: "Ghostty-LICENSE", withExtension: "txt"),
              let text = try? String(contentsOf: url, encoding: .utf8) else { return "Ghostty · MIT" }
        return text
    }

    var body: some View {
        ScrollView {
            Text(license)
                .font(.caption)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
        }
        .navigationTitle(lang.t("Ghostty License", zh: "Ghostty 开源许可"))
        .navigationBarTitleDisplayMode(.inline)
    }
}
