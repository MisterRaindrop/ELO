import MoshiCore
import SwiftUI

// MARK: - Bot

struct SettingsBotHubView: View {
    var coordinator: NavigationCoordinator? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var sync = HubSettingsSync<MobileBotControlSnapshot>("mobile:bot-control-get")
    @State private var budget = BudgetChanges()

    init(coordinator: NavigationCoordinator? = nil) { self.coordinator = coordinator }

    private var canSave: Bool { store.capabilities.contains("mobile:bot-control-save") }
    private var canPause: Bool { store.capabilities.contains("mobile:bot-pause-all") }

    var body: some View {
        RemoteHubList(
            title: lang.t("Bot", zh: "Bot"),
            pairingHint: lang.t("Connect to ELO on your Mac to manage bots.", zh: "请先配对并连接 Mac 端 ELO，以管理 Bot。"),
            sync: sync, refresh: load
        ) { snapshot in
            statusSection(snapshot)
            runtimeSection(snapshot)
            budgetSection(snapshot)
        } links: {
            if let coordinator {
                Section {
                    NavigationLink {
                        AutomationsListView(coordinator: coordinator)
                    } label: {
                        HubRowLabel(
                            icon: EloSettingsLineIcon(kind: .bolt),
                            title: lang.t("Scheduled Automations", zh: "定时自动化任务"),
                            subtitle: lang.t("Schedule checks, daily reports, and builds.", zh: "按日程自动触发巡检、日报与构建任务")
                        )
                    }
                    .listRowBackground(palette.settingsCard)
                } header: {
                    EloSettingsSectionHeader(lang.t("Scheduling & Automation", zh: "调度与自动化"))
                }
            }
        }
        .onChange(of: store.botEventVersion) {
            Task { await load() }
        }
        .onChange(of: sync.snapshot) { _, snapshot in
            guard let snapshot else { return }
            if budget.rounds == snapshot.maxRounds { budget.rounds = nil }
            if budget.minutes == snapshot.maxMinutes { budget.minutes = nil }
            if budget.concurrent == snapshot.maxConcurrent { budget.concurrent = nil }
        }
    }

    private func statusSection(_ snapshot: MobileBotControlSnapshot) -> some View {
        let paused = snapshot.pausedAll
        let count = max(0, snapshot.activeExecutionCount)
        let status: (label: String, ink: Color, background: Color)
        if paused {
            status = (lang.t("Paused", zh: "已急停"), palette.bad, palette.badBackground)
        } else if snapshot.botsEnabled {
            status = (lang.t("Running", zh: "运行中"), palette.ok, palette.okBackground)
        } else {
            status = (lang.t("Off", zh: "未启用"), palette.secondary, palette.fill)
        }

        return Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(lang.t("Active Bot Executions", zh: "当前活跃 Bot 执行"))
                            .font(EloTypography.settingsSubtitle.weight(.medium))
                            .foregroundStyle(palette.secondary)
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Text("\(count)")
                                .font(EloTypography.settingsMetric)
                                .foregroundStyle(palette.ink)
                            Text(lang.t(count == 1 ? "unfinished task" : "unfinished tasks", zh: "个未完成任务"))
                                .font(EloTypography.settingsSubtitle).foregroundStyle(palette.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    Spacer(minLength: 4)
                    Text(status.label)
                        .font(EloTypography.settingsBadge)
                        .foregroundStyle(status.ink)
                        .padding(.horizontal, 8).padding(.vertical, 3.5)
                        .background(status.background, in: Capsule())
                }
                if !snapshot.botsEnabled {
                    Text(lang.t("Bot scheduling is off on your Mac.", zh: "Mac 端未开启 Bot 自动调度。"))
                        .font(EloTypography.settingsSubtitle).foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button {
                    sync.save(store, capability: "mobile:bot-pause-all") {
                        try await store.setMobileBotsPaused(!paused)
                    }
                } label: {
                    Text(paused ? lang.t("Resume All Bots", zh: "恢复全部 Bot 执行")
                                : lang.t("Emergency Pause All Bots", zh: "急停全部 Bot"))
                        .font(EloTypography.settingsButton)
                        .frame(maxWidth: .infinity, minHeight: 42)
                        .foregroundStyle(paused ? palette.invertedFg : palette.bad)
                        .background(paused ? palette.invertedBg : palette.badBackground, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(sync.saving || !canPause)
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.settingsCard)
        }
    }

    private func runtimeSection(_ snapshot: MobileBotControlSnapshot) -> some View {
        Section {
            Toggle(isOn: Binding(
                get: { snapshot.keepMacAwake },
                set: { saveRuntime(keepMacAwake: $0) }
            )) {
                HubRowLabel(
                    title: lang.t("Keep Mac Awake While Bots Run", zh: "Bot 运行时保持主机唤醒"),
                    subtitle: lang.t("Keep background tasks from being interrupted by sleep.", zh: "防止主机休眠导致后台任务中断")
                )
            }
            Toggle(isOn: Binding(
                get: { snapshot.resumeAfterRestart },
                set: { saveRuntime(resumeAfterRestart: $0) }
            )) {
                HubRowLabel(title: lang.t("Resume After Restart", zh: "异常重启后自动恢复"))
            }
            Toggle(isOn: Binding(
                get: { snapshot.continueAfterUsageReset },
                set: { saveRuntime(continueAfterUsageReset: $0) }
            )) {
                HubRowLabel(title: lang.t("Continue After Usage Reset", zh: "额度重置后自动继续"))
            }
        } header: {
            EloSettingsSectionHeader(lang.t("Runtime Safeguards", zh: "运行保障"))
        }
        .tint(palette.switchOn)
        .disabled(sync.saving || !canSave)
        .listRowBackground(palette.settingsCard)
    }

    private func saveRuntime(
        keepMacAwake: Bool? = nil, resumeAfterRestart: Bool? = nil, continueAfterUsageReset: Bool? = nil
    ) {
        sync.save(store, capability: "mobile:bot-control-save") {
            try await store.saveMobileBotControl(
                keepMacAwake: keepMacAwake, resumeAfterRestart: resumeAfterRestart,
                continueAfterUsageReset: continueAfterUsageReset
            )
        }
    }

    // Only edited fields override the Mac's values when a refresh or pause returns a new snapshot.
    private struct BudgetChanges: Equatable {
        var rounds: Int?
        var minutes: Int?
        var concurrent: Int?
    }

    private func budgetSection(_ snapshot: MobileBotControlSnapshot) -> some View {
        let changed = budget != BudgetChanges()
        return Section {
            budgetStepper(
                lang.t("Max Rounds per Task", zh: "单次最大轮数"), current: snapshot.maxRounds,
                edit: $budget.rounds, range: 1...500, unit: lang.t("rounds", zh: "轮")
            )
            budgetStepper(
                lang.t("Max Task Duration", zh: "单任务最长时长"), current: snapshot.maxMinutes,
                edit: $budget.minutes, range: 1...4320, step: 5, unit: lang.t("min", zh: "分钟")
            )
            budgetStepper(
                lang.t("Max Concurrent Bots", zh: "最大并发 Bot 数"), current: snapshot.maxConcurrent,
                edit: $budget.concurrent, range: 1...20, unit: lang.t("bots", zh: "个")
            )
            Button(lang.t("Save Budget Limits", zh: "保存预算上限")) {
                sync.save(store, capability: "mobile:bot-control-save") {
                    try await store.saveMobileBotControl(
                        maxRounds: budget.rounds, maxMinutes: budget.minutes, maxConcurrent: budget.concurrent
                    )
                } onSaved: { _ in
                    budget = BudgetChanges()
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(!changed)
        } header: {
            EloSettingsSectionHeader(
                lang.t("Budget Limits", zh: "防烧预算上限"),
                detail: changed ? lang.t("Unsaved", zh: "未保存") : nil
            )
        }
        .disabled(sync.saving || !canSave)
        .listRowBackground(palette.settingsCard)
    }

    private func budgetStepper(
        _ title: String, current: Int, edit: Binding<Int?>, range: ClosedRange<Int>, step: Int = 1, unit: String
    ) -> some View {
        let value = Binding<Int>(
            get: { edit.wrappedValue ?? min(max(current, range.lowerBound), range.upperBound) },
            set: { edit.wrappedValue = $0 == current ? nil : $0 }
        )
        let display = "\(value.wrappedValue) \(unit)"
        return Stepper(value: value, in: range, step: step) {
            HStack(spacing: 8) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 0)
                Text(display)
                    .font(EloTypography.settingsValue).monospacedDigit()
                    .foregroundStyle(palette.secondary)
                    .fixedSize()
            }
        }
        .accessibilityLabel(title)
        .accessibilityValue(display)
    }

    private func load() async {
        if sync.scope != sync.connection(store) { budget = BudgetChanges() }
        await sync.load(store, fetch: store.fetchMobileBotControl)
    }
}

// MARK: - Git & Worktree

struct SettingsGitWorktreeHubView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var sync = HubSettingsSync<MobileGitDefaultsSnapshot>("mobile:git-defaults-get")

    init() {}

    var body: some View {
        RemoteHubList(
            title: lang.t("Git & Worktree", zh: "Git 与 Worktree"),
            pairingHint: lang.t("Connect to ELO on your Mac to sync Git defaults.", zh: "请先配对并连接 Mac 端 ELO，以同步 Git 默认偏好。"),
            sync: sync, refresh: load
        ) { snapshot in
            Section {
                Toggle(isOn: Binding(
                    get: { snapshot.draftByDefault },
                    set: { save(draftByDefault: $0) }
                )) {
                    HubRowLabel(
                        title: lang.t("Create Draft PRs by Default", zh: "默认创建草稿 PR (Draft)"),
                        subtitle: lang.t("Start pull requests as drafts to avoid requesting review too soon.", zh: "创建 PR 时默认勾选草稿状态，避免误发评审")
                    )
                }
                Toggle(isOn: Binding(
                    get: { snapshot.showAiActions },
                    set: { save(showAiActions: $0) }
                )) {
                    HubRowLabel(
                        title: lang.t("Git AI Quick Actions", zh: "Git AI 快捷起草"),
                        subtitle: lang.t("Show AI shortcuts for commit messages and PR descriptions.", zh: "显示 AI 起草提交信息与 PR 描述的快捷入口")
                    )
                }
                agentPicker(snapshot)
            } header: {
                EloSettingsSectionHeader(lang.t("Git Defaults", zh: "Git 默认偏好"))
            }
            .disabled(sync.busy || !store.capabilities.contains("mobile:git-defaults-save"))
            .tint(palette.switchOn)
            .listRowBackground(palette.settingsCard)
        } links: {
            Section {
                NavigationLink {
                    WorktreeCleanupView()
                } label: {
                    HubRowLabel(
                        icon: EloSettingsLineIcon(kind: .folder),
                        title: lang.t("Scan & Clean Orphaned Worktrees", zh: "孤立 Worktree 扫描与清理"),
                        subtitle: lang.t("Find Git worktrees with merged branches or no linked sessions.", zh: "扫描已合并或无关联会话的 Git Worktree 目录")
                    )
                }
                .listRowBackground(palette.settingsCard)
            } header: {
                EloSettingsSectionHeader(lang.t("Worktree Cleanup", zh: "工作区清理"))
            }
        }
    }

    private func agentPicker(_ snapshot: MobileGitDefaultsSnapshot) -> some View {
        let title = lang.t("Default Drafting Agent", zh: "默认起草 Agent")
        var seen = Set<String>()
        let agents = snapshot.availableAgents.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        let selection = Binding(
            get: { snapshot.aiAgent },
            set: { next in
                guard next != snapshot.aiAgent, agents.contains(next) else { return }
                save(aiAgent: next)
            }
        )

        return VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            Picker(title, selection: selection) {
                // A desktop-only custom agent can be the current value, but cannot be sent as a mobile patch.
                if !agents.contains(snapshot.aiAgent) {
                    Text(agentName(snapshot.aiAgent)).tag(snapshot.aiAgent).disabled(true)
                }
                ForEach(agents, id: \.self) { agent in
                    Text(agentName(agent)).tag(agent)
                }
            }
            .pickerStyle(.segmented)
            .tint(palette.ink)
            .disabled(agents.isEmpty)
        }
        .padding(.vertical, 3)
    }

    private func agentName(_ id: String) -> String {
        switch id {
        case "claude": "Claude"
        case "codex": "Codex"
        case "custom": lang.t("Custom", zh: "自定义")
        default: id.capitalized
        }
    }

    private func load() async {
        if let loaded = await sync.load(
            store, cached: GitDefaultsLocalCache.snapshot(for: store), fetch: store.fetchMobileGitDefaults
        ) {
            GitDefaultsLocalCache.save(loaded, for: store)
        }
    }

    private func save(draftByDefault: Bool? = nil, showAiActions: Bool? = nil, aiAgent: String? = nil) {
        sync.save(store, capability: "mobile:git-defaults-save") {
            try await store.saveMobileGitDefaults(
                showAiActions: showAiActions, draftByDefault: draftByDefault, aiAgent: aiAgent
            )
        } onSaved: { saved in
            GitDefaultsLocalCache.save(saved, for: store)
        }
    }
}

// MARK: - MCP & Plugins

struct SettingsMCPPluginsHubView: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    init() {}

    var body: some View {
        List {
            Section {
                NavigationLink {
                    MCPServersView()
                } label: {
                    HubRowLabel(
                        icon: EloSettingsLineIcon(kind: .mcp),
                        title: lang.t("MCP Servers", zh: "MCP 服务"),
                        subtitle: lang.t("View and manage MCP servers configured on hosts and in projects.", zh: "查看并管理主机与项目中配置的 MCP Server")
                    )
                }
                NavigationLink {
                    PluginWorkersView()
                } label: {
                    HubRowLabel(
                        icon: EloSettingsLineIcon(kind: .box),
                        title: lang.t("Plugins & Background Workers", zh: "插件与后台守护"),
                        subtitle: lang.t("Enable or disable built-in plugins and restart failed workers.", zh: "启停内置插件并重启异常后台 Worker 进程")
                    )
                }
            } header: {
                EloSettingsSectionHeader(lang.t("Tools & Extensions", zh: "工具与扩展"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("MCP & Plugins", zh: "MCP 与插件"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Shared hub rows and remote settings

private struct HubRowLabel: View {
    var icon: EloSettingsLineIcon? = nil
    let title: String
    var subtitle: String? = nil
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            icon
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                if let subtitle {
                    Text(subtitle)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)
                        .lineSpacing(1)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

@Observable @MainActor
private final class HubSettingsSync<Snapshot: Sendable> {
    let page = SettingsPageState()
    private let readCapability: String
    private(set) var scope: SettingsConnection?
    private(set) var snapshot: Snapshot?
    private var writeID: UUID?
    var saving: Bool { writeID != nil }
    var busy: Bool { saving || page.isLoading }

    init(_ readCapability: String) { self.readCapability = readCapability }

    func connection(_ store: WorkspaceStore) -> SettingsConnection {
        SettingsConnection(store, capability: readCapability)
    }

    @discardableResult
    func load(
        _ store: WorkspaceStore, cached: @autoclosure () -> Snapshot? = nil,
        fetch: () async throws -> Snapshot
    ) async -> Snapshot? {
        let current = connection(store)
        guard !Task.isCancelled else { return nil }
        if scope != current {
            scope = current
            page.reset()
            writeID = nil
            snapshot = current.isRemote && current.canRead ? cached() : nil
        }
        guard current.isRemote, current.canRead, !busy,
              let loaded = await page.load(
                hasSnapshot: snapshot != nil, connection: { self.connection(store) }, fetch: fetch
              ) else { return nil }
        page.actionError = nil
        snapshot = loaded
        return loaded
    }

    func save(
        _ store: WorkspaceStore, capability: String,
        _ operation: @escaping @MainActor () async throws -> Snapshot,
        onSaved: @escaping @MainActor (Snapshot) -> Void = { _ in }
    ) {
        let current = connection(store)
        guard current == scope, snapshot != nil, store.capabilities.contains(capability), !saving else { return }
        // Invalidate an older read so an emergency pause can take priority over a background refresh.
        page.reset()
        let id = UUID()
        writeID = id
        Task {
            defer { if writeID == id { writeID = nil } }
            guard writeID == id, current == connection(store), store.capabilities.contains(capability) else { return }
            do {
                let updated = try await operation()
                guard writeID == id, current == connection(store) else { return }
                snapshot = updated
                onSaved(updated)
                MoshiHaptics.play(.buildSucceeded)
            } catch {
                guard writeID == id, current == connection(store) else { return }
                page.actionError = error.localizedDescription
                MoshiHaptics.play(.errorOrAbort)
            }
        }
    }
}

/// Links are independent of the Mac capability used by the controls above them.
private struct RemoteHubList<Snapshot: Sendable, Controls: View, Links: View>: View {
    let title: String
    let pairingHint: String
    let sync: HubSettingsSync<Snapshot>
    let refresh: @MainActor () async -> Void
    @ViewBuilder let controls: (Snapshot) -> Controls
    @ViewBuilder let links: () -> Links

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let connection = sync.connection(store)
        List {
            if !connection.isRemote {
                notice(pairingHint)
            } else if !connection.canRead {
                notice(lang.t("Update ELO on your Mac to access these settings.", zh: "请升级 Mac 端 ELO 以使用这些设置。"))
            } else if sync.scope == connection {
                if let error = sync.page.loadError ?? sync.page.actionError {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(error)
                                .font(EloTypography.settingsValue)
                                .foregroundStyle(palette.bad)
                                .fixedSize(horizontal: false, vertical: true)
                            Button(lang.t("Refresh from Mac", zh: "从 Mac 重新读取")) {
                                Task { await refresh() }
                            }
                            .font(EloTypography.settingsButton)
                            .buttonStyle(.borderless)
                            .disabled(sync.busy)
                        }
                        .padding(.vertical, 2)
                        .listRowBackground(palette.settingsCard)
                    }
                }
                if let snapshot = sync.snapshot {
                    controls(snapshot)
                } else if sync.page.isLoading {
                    Section {
                        ProgressView(lang.t("Loading from Mac…", zh: "正在从 Mac 读取…"))
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                            .tint(palette.secondary)
                            .frame(maxWidth: .infinity)
                            .listRowBackground(palette.settingsCard)
                    }
                }
            }
            links()
        }
        .eloSettingsListChrome()
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if connection.isRemote && connection.canRead {
                ToolbarItem(placement: .topBarTrailing) {
                    SettingsRefreshButton(loading: sync.busy, disabled: sync.saving, refresh: refresh)
                }
            }
        }
        .refreshable { await refresh() }
        .task(id: connection) { await refresh() }
    }

    private func notice(_ message: String) -> some View {
        Section {
            Text(message)
                .font(EloTypography.settingsValue).foregroundStyle(palette.secondary)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 4)
                .listRowBackground(palette.settingsCard)
        }
    }
}
