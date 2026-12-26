import SwiftUI
import MoshiCore

/// Shared low-quota alert & widget quota cache updated whenever Usage refreshes or Home polls.
@Observable @MainActor final class QuotaAlertCenter {
    static let shared = QuotaAlertCenter()
    private var usageClient: MacClient?
    private var latestUsage: [MoshiWidgetQuotaItem.Provider: WidgetSnapshotSync.QuotaUsage] = [:]
    private var alerts: [MoshiQuotaAlert] = []
    private var dismissedIDs: Set<String> = []
    private var lastFetchAt: Date?

    func visibleAlerts(for store: WorkspaceStore) -> [MoshiQuotaAlert] {
        guard store.macClient === usageClient else { return [] }
        return alerts.filter { !dismissedIDs.contains($0.id) }
    }

    func dismissCurrent() {
        for alert in alerts { dismissedIDs.insert(alert.id) }
    }

    func publish(_ snapshot: MobileUsageSnapshot, store: WorkspaceStore) {
        updateClient(store.macClient)
        let byProvider = Dictionary(uniqueKeysWithValues: snapshot.providers.map { ($0.provider, $0) })
        let usage = WidgetSnapshotSync.projectUsage(byProvider) { $0.toWidgetQuotaUsage() }
        latestUsage = usage
        lastFetchAt = .now
        let next = WidgetSnapshotSync.quotaAlerts(usage: usage, capabilities: store.capabilities,
                                                  thresholdPercent: store.preferences.resolvedQuotaAlertThresholdPercent)
        alerts = next
        let activeIDs = Set(next.map(\.id))
        dismissedIDs = dismissedIDs.intersection(activeIDs)
        syncSessionsOnly(store: store)
    }

    func syncSessionsOnly(store: WorkspaceStore) {
        updateClient(store.macClient)
        let topology = store.topology
        WidgetSnapshotSync.sync(store: store, topology: topology, usage: latestUsage)
    }

    func refreshIfNeeded(store: WorkspaceStore) async {
        updateClient(store.macClient)
        guard store.capabilities.contains("mobile:usage") || store.capabilities.contains("mobile:quota"),
              let client = store.macClient, store.connectionError == nil else {
            syncSessionsOnly(store: store)
            return
        }
        if let lastFetchAt, Date().timeIntervalSince(lastFetchAt) < 120 {
            syncSessionsOnly(store: store)
            return
        }
        let lastPublishedAt = lastFetchAt
        let next = try? await store.mobileUsage(refresh: false)
        guard store.macClient === client, lastFetchAt == lastPublishedAt, !Task.isCancelled else { return }
        guard let next else {
            syncSessionsOnly(store: store)
            return
        }
        publish(next, store: store)
    }

    private func updateClient(_ client: MacClient?) {
        guard usageClient !== client else { return }
        usageClient = client
        latestUsage = [:]
        alerts = []
        dismissedIDs = []
        lastFetchAt = nil
    }
}

struct UsageAndAccountsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: MobileUsageSnapshot?
    @State private var usageClient: MacClient?
    @State private var syncedAt: Date?
    @State private var requestingClient: MacClient?
    @State private var pendingResetClient: MacClient?
    @State private var resetTarget: CodexResetTarget?
    @State private var syncFailed = false
    @State private var syncErrorMessage: String?
    @State private var actionMessage: String?
    @State private var recentUsageSessions: [MobileUsageRecentSession] = []
    @State private var showAllRecentUsageSessions = false
    @State private var failoverPage = SettingsPageState()
    @State private var failoverScope: SettingsConnection?
    @State private var autoFailoverOnUsageLimit: Bool?
    @State private var pendingFailoverValue: Bool?

    init() {}

    var body: some View {
        List {
            Section {
                SessionStatsCardView(
                    sessions: store.snapshot.sessions,
                    showRecentSessionsInline: false,
                    onRecentSessionsChange: { recent in
                        recentUsageSessions = recent
                    }
                )
                    .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
                    .listRowBackground(Color.clear)
            }
            providerSection(.claude, title: "Claude Code 账号与额度")
            codexSection
            providerSection(.gemini, title: "Gemini 额度与账号")
            accountFailoverSection
            Section {
                if let actionMessage, usageClient === store.macClient {
                    Text(actionMessage)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.ink)
                        .lineSpacing(1.5)
                        .listRowBackground(palette.settingsCard)
                }
                if isBusy {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("正在同步额度…")
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                    }
                    .listRowBackground(palette.settingsCard)
                } else {
                    Text(syncStatus)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(syncFailed ? palette.bad : palette.secondary)
                        .lineSpacing(1.5)
                        .listRowBackground(palette.settingsCard)
                }
            }
            if !recentUsageSessions.isEmpty {
                recentUsageSessionsSection
            }
        }
        .eloSettingsListChrome()
        .navigationTitle("用量与账号")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: identity) {
            if usageClient !== store.macClient {
                usageClient = store.macClient
                snapshot = nil
                syncedAt = nil
                syncFailed = false
                syncErrorMessage = nil
                actionMessage = nil
                resetTarget = nil
                pendingResetClient = nil
                recentUsageSessions = []
                showAllRecentUsageSessions = false
            }
            failoverPage.reset()
            if failoverScope != runtimeConnection {
                failoverScope = runtimeConnection
                autoFailoverOnUsageLimit = nil
                pendingFailoverValue = nil
            }
            async let failover: Void = loadAccountFailover()
            if hasUsageCapability {
                await refresh(forceRefresh: false)
            }
            await failover
        }
        .refreshable {
            async let failover: Void = loadAccountFailover()
            await refresh(forceRefresh: true)
            await failover
        }
        .confirmationDialog(
            "使用 Codex Reset Credit？",
            isPresented: Binding(get: { resetTarget != nil }, set: { if !$0 { resetTarget = nil } }),
            titleVisibility: .visible,
            presenting: resetTarget
        ) { target in
            Button("使用 1 次 Reset Credit") { Task { await resetCodex(target) } }
        } message: { _ in
            Text("这会消耗当前 Codex 账号的 1 次 Reset Credit。")
        }
    }

    private var identity: RefreshIdentity {
        RefreshIdentity(
            client: store.macClient.map(ObjectIdentifier.init),
            hasUsage: hasUsageCapability,
            failoverGeneration: canReadFailover ? store.connectionGeneration : nil
        )
    }

    private var runtimeConnection: SettingsConnection {
        SettingsConnection(store, capability: "mobile:runtime-controls-get")
    }

    private var canReadFailover: Bool {
        store.isRemote && store.macClient != nil && store.connectionError == nil && runtimeConnection.canRead
    }

    private var canEditFailover: Bool {
        canReadFailover && failoverScope == runtimeConnection
            && store.capabilities.contains("mobile:account-failover-set")
            && autoFailoverOnUsageLimit != nil && pendingFailoverValue == nil && !failoverPage.isLoading
    }

    private var hasUsageCapability: Bool {
        store.capabilities.contains("mobile:usage") || store.capabilities.contains("mobile:quota")
    }

    private var isBusy: Bool {
        requestingClient != nil && requestingClient === store.macClient
    }

    private var recentUsageSessionsSection: some View {
        let visible = showAllRecentUsageSessions ? recentUsageSessions : Array(recentUsageSessions.prefix(6))
        return Section {
            ForEach(visible) { row in
                let brandKey = row.provider == "google" ? "antigravity" : row.provider
                HStack(alignment: .center, spacing: 10) {
                    MoshiAgentBrandIcon(agentType: brandKey, size: 16)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.directory.isEmpty ? row.id : row.directory)
                            .font(EloTypography.settingsMono.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        HStack(spacing: 5) {
                            Text(row.lastDate.formatted(.dateTime.month().day().hour().minute()))
                            Text("· \(row.hostLabel)")
                            if let model = row.model, !model.isEmpty {
                                Text("· \(AgentTranscript.shortModelName(model))")
                            }
                        }
                        .font(EloTypography.settingsBadge)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(MobileUsageFormatter.tokens(row.totalTokens))
                            .font(EloTypography.settingsValue.monospacedDigit().weight(.medium))
                            .foregroundStyle(palette.ink)
                        Text(MobileUsageFormatter.cost(row.cost))
                            .font(EloTypography.settingsBadge.monospacedDigit())
                            .foregroundStyle(palette.secondary)
                    }
                }
                .padding(.vertical, 2)
                .listRowBackground(palette.settingsCard)
            }
            if recentUsageSessions.count > 6 {
                Button {
                    showAllRecentUsageSessions.toggle()
                } label: {
                    HStack {
                        Spacer()
                        Text(showAllRecentUsageSessions ? "收起" : "展开全部 \(recentUsageSessions.count) 条记录")
                            .font(EloTypography.settingsValue.weight(.medium))
                            .foregroundStyle(palette.link)
                        Spacer()
                    }
                }
                .listRowBackground(palette.settingsCard)
            }
        } header: {
            HStack {
                Text("最近会话用量 (\(recentUsageSessions.count))")
                    .font(EloTypography.settingsSectionHeader)
                    .tracking(EloTypography.settingsSectionHeaderTracking)
                    .foregroundStyle(palette.secondary)
                    .textCase(nil)
                Spacer()
                if recentUsageSessions.count > 6 {
                    Button(showAllRecentUsageSessions ? "收起" : "展开全部") {
                        showAllRecentUsageSessions.toggle()
                    }
                    .font(EloTypography.settingsBadge.weight(.semibold))
                    .foregroundStyle(palette.link)
                    .textCase(nil)
                }
            }
        }
    }

    private func syncedUsage(for provider: UsageProvider) -> ProviderUsage? {
        guard usageClient === store.macClient else { return nil }
        return snapshot?[provider]
    }

    private func canSwitch(_ provider: UsageProvider) -> Bool {
        guard store.capabilities.contains("mobile:account-switch"),
              let accounts = syncedUsage(for: provider)?.accounts else { return false }
        return accounts.count > 1 || accounts.contains { $0.id != syncedUsage(for: provider)?.activeAccountId }
    }

    private var canReset: Bool {
        guard let codex = syncedUsage(for: .codex),
              codex.rateLimitResetCredits?.supportsConsume == true,
              store.capabilities.contains("mobile:codex-reset-credit"),
              store.connectionError == nil, !syncFailed, !isBusy, pendingResetClient !== store.macClient else { return false }
        return (codex.rateLimitResetCredits?.availableCount ?? 0) > 0
    }

    private var syncStatus: String {
        if !store.isRemote { return "连接 Mac 端 ELO 后可检查实时额度。" }
        if !hasUsageCapability {
            return store.lastSyncedAt == nil ? "下拉检查 ELO 连接和额度同步。" : "当前 Mac 端 ELO 版本尚未提供手机端额度同步，请更新 Mac 端。"
        }
        if syncFailed {
            if let syncErrorMessage, !syncErrorMessage.isEmpty {
                return "额度同步失败：\(syncErrorMessage)。下拉可重试。"
            }
            return "额度同步失败。下拉可重试。"
        }
        if let syncedAt {
            return "额度更新于 \(syncedAt.formatted(date: .abbreviated, time: .shortened))"
        }
        return "下拉同步 ELO 的额度。"
    }

    // MARK: Sections

    private var failoverStatus: String? {
        if pendingFailoverValue != nil { return lang.t("Saving…", zh: "保存中…") }
        if failoverPage.isLoading { return lang.t("Loading…", zh: "加载中…") }
        return nil
    }

    private var accountFailoverSection: some View {
        Section {
            Toggle(isOn: Binding(
                get: { pendingFailoverValue ?? autoFailoverOnUsageLimit ?? false },
                set: { enabled in
                    Task { await updateAccountFailover(enabled) }
                }
            )) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Auto-Failover on Usage Limit", zh: "额度触顶自动切换备用账号"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Switch seamlessly when the active account hits quota limits.",
                        zh: "当前账号触发额度上限时自动接续至健康备用账号。"
                    ))
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            .tint(palette.switchOn)
            .disabled(!canEditFailover)
            .accessibilityIdentifier("usage.autoFailoverToggle")
            .padding(.vertical, 2)
            .listRowBackground(palette.settingsCard)
        } header: {
            EloSettingsSectionHeader(lang.t("Auto-Failover", zh: "自动故障转移"), detail: failoverStatus)
        } footer: {
            if let error = failoverPage.actionError ?? failoverPage.loadError {
                Text(error)
                    .font(EloTypography.settingsSectionFooter)
                    .foregroundStyle(palette.bad)
            }
        }
    }

    private func providerSection(_ provider: UsageProvider, title: String) -> some View {
        let synced = syncedUsage(for: provider)
        let accounts = synced?.accounts ?? []

        return Section {
            if accounts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(emptyAccountsMessage(for: provider, synced: synced))
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(synced?.status == .error ? palette.bad : palette.secondary)
                        .lineSpacing(1.5)
                    quotaWindowsView(synced?.windows ?? [], fallbackLabel: provider.defaultQuotaLabel, status: synced?.status, statusMessage: synced?.statusMessage)
                }
                .padding(.vertical, 4)
                .listRowBackground(palette.settingsCard)
            } else {
                ForEach(accounts) { account in
                    accountRow(account, provider: provider, synced: synced)
                }
                if let message = supplementaryStatusMessage(for: synced) {
                    Text(message)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(synced?.status == .error ? palette.bad : palette.secondary)
                        .lineSpacing(1.5)
                        .listRowBackground(palette.settingsCard)
                }
            }
        } header: {
            HStack(spacing: 6) {
                MoshiAgentBrandIcon(agentType: provider.rawValue, size: 12.5)
                Text(title)
                    .font(EloTypography.settingsSectionHeader)
                    .tracking(EloTypography.settingsSectionHeaderTracking)
                    .foregroundStyle(palette.secondary)
                    .textCase(nil)
            }
        } footer: {
            if accounts.count > 1 && !store.capabilities.contains("mobile:account-switch") {
                EloSettingsSectionFooter("当前 Mac 端 ELO 暂不支持手机端切号，请在 Mac 端切换。")
            } else if let updated = parseISODate(synced?.updatedAt) {
                EloSettingsSectionFooter("最近采集：\(updated.formatted(date: .abbreviated, time: .shortened))")
            }
        }
    }

    private var codexSection: some View {
        let codex = syncedUsage(for: .codex)
        let accounts = codex?.accounts ?? []
        let credits = codex?.rateLimitResetCredits

        return Section {
            if accounts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    if let label = codex?.plan, !label.isEmpty {
                        Text(label)
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                    } else if let message = codexStatusLead(codex) {
                        Text(message)
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(codex?.status == .error ? palette.bad : palette.secondary)
                            .lineSpacing(1.5)
                    }
                    quotaWindowsView(codex?.windows ?? [], fallbackLabel: UsageProvider.codex.defaultQuotaLabel, status: codex?.status, statusMessage: codex?.statusMessage)
                }
                .padding(.vertical, 4)
                .listRowBackground(palette.settingsCard)
            } else {
                ForEach(accounts) { account in
                    accountRow(account, provider: .codex, synced: codex)
                }
                if let message = supplementaryStatusMessage(for: codex) {
                    Text(message)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(codex?.status == .error ? palette.bad : palette.secondary)
                        .lineSpacing(1.5)
                        .listRowBackground(palette.settingsCard)
                }
            }

            codexResetCreditRow(credits: credits, activeAccountID: codex?.activeAccountId)
        } header: {
            HStack(spacing: 6) {
                MoshiAgentBrandIcon(agentType: UsageProvider.codex.rawValue, size: 12.5)
                Text("Codex 额度")
                    .font(EloTypography.settingsSectionHeader)
                    .tracking(EloTypography.settingsSectionHeaderTracking)
                    .foregroundStyle(palette.secondary)
                    .textCase(nil)
            }
        } footer: {
            if let updated = parseISODate(codex?.updatedAt) {
                EloSettingsSectionFooter("最近采集：\(updated.formatted(date: .abbreviated, time: .shortened))")
            }
        }
    }

    @ViewBuilder
    private func codexResetCreditRow(credits: CodexResetCreditsInfo?, activeAccountID: String?) -> some View {
        let supportsConsume = credits?.supportsConsume == true && store.capabilities.contains("mobile:codex-reset-credit")
        if supportsConsume {
            Button {
                guard let client = store.macClient, canReset else { return }
                resetTarget = CodexResetTarget(client: client, accountID: activeAccountID)
            } label: {
                HStack(spacing: 10) {
                    RowGlyph(symbol: "arrow.counterclockwise")
                    Text("使用 Reset Credit")
                        .font(EloTypography.settingsButton)
                        .foregroundStyle(canReset ? palette.ink : palette.secondary)
                }
            }
            .disabled(!canReset)
            .listRowBackground(palette.settingsCard)
        }

        HStack(spacing: 10) {
            RowGlyph(symbol: "arrow.counterclockwise")
            Text("Reset Credit")
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            Spacer()
            if let count = credits?.availableCount {
                Text(count > 0 ? "剩余 \(count) 次" : "已用完（0 次）")
                    .font(EloTypography.settingsValue.monospacedDigit())
                    .foregroundStyle(count > 0 ? palette.ok : palette.secondary)
            } else {
                Text(syncedUsage(for: .codex) == nil ? "待同步" : "暂无余额数据")
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
            }
        }
        .listRowBackground(palette.settingsCard)

        if !supportsConsume, let count = credits?.availableCount, count > 0 {
            Text("当前仅支持在手机端查看余额，如需使用 Reset Credit 请在 ELO 桌面端操作。")
                .font(EloTypography.settingsSubtitle)
                .foregroundStyle(palette.secondary)
                .lineSpacing(1.5)
                .listRowBackground(palette.settingsCard)
        }
    }

    private func accountRow(_ account: UsageAccount, provider: UsageProvider, synced: ProviderUsage?) -> some View {
        let isCurrent = account.id == synced?.activeAccountId
        let accountWindows = (account.windows?.isEmpty == false ? account.windows : nil) ?? (isCurrent ? synced?.windows : nil) ?? []
        let canTapSwitch = canSwitch(provider) && !isCurrent && !isBusy && store.connectionError == nil

        return Button {
            guard canTapSwitch, let client = store.macClient else { return }
            Task { await switchAccount(account, provider: provider, client: client) }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(account.label)
                                .font(EloTypography.settingsRow)
                                .tracking(EloTypography.settingsRowTracking)
                                .foregroundStyle(palette.ink)
                            if account.isSystem == true {
                                Text("系统")
                                    .font(EloTypography.settingsBadge)
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(palette.fill, in: Capsule())
                            }
                        }
                        if let plan = account.plan, !plan.isEmpty {
                            Text(plan)
                                .font(EloTypography.settingsSubtitle)
                                .foregroundStyle(palette.secondary)
                        }
                    }
                    Spacer()
                    if isCurrent {
                        HStack(spacing: 3) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.system(size: 11.5))
                            Text("当前")
                                .font(EloTypography.settingsBadge)
                        }
                        .foregroundStyle(palette.ok)
                    } else if !account.authenticated {
                        Text("未登录")
                            .font(EloTypography.settingsBadge)
                            .foregroundStyle(palette.secondary)
                    } else if store.capabilities.contains("mobile:account-switch") {
                        Text("切换")
                            .font(EloTypography.settingsBadge)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(palette.fill, in: Capsule())
                    }
                }

                if isCurrent || !accountWindows.isEmpty {
                    quotaWindowsView(
                        accountWindows,
                        fallbackLabel: provider.defaultQuotaLabel,
                        status: account.authenticated ? synced?.status : .unauthenticated,
                        statusMessage: account.authenticated ? synced?.statusMessage : "此账号尚未登录"
                    )
                }
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canTapSwitch)
        .accessibilityAddTraits(isCurrent ? .isSelected : [])
        .listRowBackground(palette.settingsCard)
    }

    @ViewBuilder
    private func quotaWindowsView(
        _ windows: [QuotaWindow],
        fallbackLabel: String,
        status: ProviderUsageStatus?,
        statusMessage: String?
    ) -> some View {
        if windows.isEmpty {
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(fallbackLabel)
                    Spacer()
                    Text(emptyQuotaValueLabel(status: status))
                }
                Capsule().fill(palette.track).frame(height: 4).accessibilityHidden(true)
                Text(emptyQuotaDetailLabel(status: status, statusMessage: statusMessage))
            }
            .font(EloTypography.settingsSubtitle)
            .foregroundStyle(palette.secondary)
        } else {
            VStack(alignment: .leading, spacing: 9) {
                ForEach(windows) { window in
                    quotaMeter(window)
                }
            }
        }
    }

    private func quotaMeter(_ quota: QuotaWindow) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ProgressView(value: min(100, max(0, quota.usedPercent)), total: 100) {
                Text(quota.label)
                    .font(EloTypography.settingsSubtitle)
            } currentValueLabel: {
                Text((quota.usedPercent / 100).formatted(.percent.precision(.fractionLength(0))))
                    .font(EloTypography.settingsValue.monospacedDigit())
            }
            .tint(quota.usedPercent >= 85 ? palette.needDot : palette.link)

            if let resetsAt = parseISODate(quota.resetsAt) {
                Text("重置时间 \(resetsAt.formatted(date: .abbreviated, time: .shortened))")
                    .font(EloTypography.settingsSubtitle)
            } else {
                Text("重置时间未提供")
                    .font(EloTypography.settingsSubtitle)
            }
        }
        .foregroundStyle(palette.secondary)
    }

    // MARK: Messaging

    private func emptyAccountsMessage(for provider: UsageProvider, synced: ProviderUsage?) -> String {
        if !store.isRemote { return "连接 Mac 端 ELO 后同步账号与实时额度。" }
        guard let synced else {
            return isBusy ? "正在从 ELO 同步账号与额度…" : "尚未同步账号信息，下拉即可刷新。"
        }
        if let message = synced.statusMessage, !message.isEmpty { return message }
        switch synced.status {
        case .unauthenticated: return "尚未在 Mac 端 ELO 登录 \(provider.displayName)。"
        case .unavailable: return "当前暂不支持读取 \(provider.displayName) 的实时额度。"
        case .error: return "读取 \(provider.displayName) 额度失败，下拉可重试。"
        case .ok: return "已同步，当前没有可显示的账号。"
        }
    }

    private func codexStatusLead(_ codex: ProviderUsage?) -> String? {
        if !store.isRemote { return "连接 Mac 端 ELO 后同步 Codex 实时额度。" }
        guard let codex else { return isBusy ? "正在同步 Codex 额度…" : nil }
        if codex.status == .ok { return nil }
        return codex.statusMessage ?? emptyAccountsMessage(for: .codex, synced: codex)
    }

    private func supplementaryStatusMessage(for synced: ProviderUsage?) -> String? {
        guard let synced, synced.windows.isEmpty, let message = synced.statusMessage, !message.isEmpty else { return nil }
        return message
    }

    private func emptyQuotaValueLabel(status: ProviderUsageStatus?) -> String {
        switch status {
        case .unauthenticated: "未登录"
        case .unavailable: "暂不支持"
        case .error: "同步失败"
        case .ok: "暂无窗口"
        case nil: isBusy ? "同步中" : "待同步"
        }
    }

    private func emptyQuotaDetailLabel(status: ProviderUsageStatus?, statusMessage: String?) -> String {
        if let statusMessage, !statusMessage.isEmpty { return statusMessage }
        switch status {
        case .unauthenticated: return "请在 Mac 端 ELO 完成登录。"
        case .unavailable: return "该工具暂未提供额度接口。"
        case .error: return "下拉重新获取额度。"
        case .ok: return "当前无活跃额度窗口。"
        case nil: return "重置时间待同步"
        }
    }

    private func parseISODate(_ value: String?) -> Date? {
        guard let value, !value.isEmpty else { return nil }
        return (try? Date(value, strategy: .iso8601))
            ?? (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    }

    // MARK: Actions

    private func loadAccountFailover() async {
        guard canReadFailover, pendingFailoverValue == nil else { return }
        failoverPage.actionError = nil
        guard let controls = await failoverPage.load(
            hasSnapshot: autoFailoverOnUsageLimit != nil,
            connection: { runtimeConnection },
            fetch: store.fetchMobileRuntimeControls
        ) else { return }
        autoFailoverOnUsageLimit = controls.autoFailoverOnUsageLimit
    }

    private func updateAccountFailover(_ enabled: Bool) async {
        guard canEditFailover, enabled != autoFailoverOnUsageLimit else { return }
        let scope = runtimeConnection
        Haptics.select()
        pendingFailoverValue = enabled
        failoverPage.actionError = nil
        defer { if scope == runtimeConnection { pendingFailoverValue = nil } }
        do {
            let updated = try await store.setMobileAccountFailover(enabled)
            guard !Task.isCancelled, scope == runtimeConnection else { return }
            autoFailoverOnUsageLimit = updated.autoFailoverOnUsageLimit
            Haptics.success()
        } catch {
            guard !Task.isCancelled, scope == runtimeConnection else { return }
            Haptics.warning()
            failoverPage.actionError = error.localizedDescription
        }
    }

    private func refresh(forceRefresh: Bool) async {
        guard let client = store.macClient, !isBusy else { return }
        requestingClient = client
        actionMessage = nil
        defer { if requestingClient === client { requestingClient = nil } }
        if !hasUsageCapability { await store.refreshRemote() }
        await fetchUsage(from: client, forceRefresh: forceRefresh)
    }

    private func fetchUsage(from client: MacClient, forceRefresh: Bool) async {
        guard store.macClient === client, hasUsageCapability, !Task.isCancelled else { return }
        do {
            let next = try await store.mobileUsage(refresh: forceRefresh)
            guard store.macClient === client, !Task.isCancelled else { return }
            usageClient = client
            snapshot = next
            syncedAt = .now
            syncFailed = false
            syncErrorMessage = nil
            QuotaAlertCenter.shared.publish(next, store: store)
            if next[.codex] != nil, pendingResetClient === client { pendingResetClient = nil }
        } catch {
            guard store.macClient === client, !Task.isCancelled else { return }
            syncFailed = true
            syncErrorMessage = error.localizedDescription
        }
    }

    private func switchAccount(_ account: UsageAccount, provider: UsageProvider, client: MacClient) async {
        guard store.macClient === client, canSwitch(provider), !isBusy, store.connectionError == nil else { return }
        requestingClient = client
        defer { if requestingClient === client { requestingClient = nil } }
        do {
            let result = try await store.switchMobileAccount(provider: provider, accountId: account.id)
            guard store.macClient === client else { return }
            usageClient = client
            snapshot = result.usage
            syncedAt = .now
            syncFailed = false
            syncErrorMessage = nil
            QuotaAlertCenter.shared.publish(result.usage, store: store)
            actionMessage = "ELO 已切换到 \(account.label)。"
            Haptics.success()
        } catch {
            guard store.macClient === client else { return }
            actionMessage = "暂时无法确认切换结果，请下拉刷新查看当前账号。"
        }
    }

    private func resetCodex(_ target: CodexResetTarget) async {
        let client = target.client
        guard store.macClient === client, canReset, syncedUsage(for: .codex)?.activeAccountId == target.accountID else { return }
        requestingClient = client
        pendingResetClient = client
        defer { if requestingClient === client { requestingClient = nil } }
        do {
            let input: JSONValue = target.accountID.map { ["accountId": .string($0)] } ?? [:]
            _ = try await store.command("mobile:codex-reset-credit", input: input)
            guard store.macClient === client else { return }
            actionMessage = "ELO 已处理 Reset Credit 请求。"
        } catch {
            guard store.macClient === client else { return }
            actionMessage = "暂时无法确认 Reset Credit 的结果。请同步额度后再操作。"
        }
        await fetchUsage(from: client, forceRefresh: true)
    }
}

private struct RefreshIdentity: Equatable, Sendable {
    let client: ObjectIdentifier?
    let hasUsage: Bool
    let failoverGeneration: UUID?
}

private struct CodexResetTarget: Sendable {
    let client: MacClient
    let accountID: String?
}

private extension UsageProvider {
    var displayName: String {
        switch self {
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .gemini: "Gemini"
        }
    }

    var defaultQuotaLabel: String {
        switch self {
        case .claude: "5 小时用量"
        case .codex: "当前窗口用量"
        case .gemini: "每日用量"
        }
    }
}
private extension ProviderUsage {
    func toWidgetQuotaUsage() -> WidgetSnapshotSync.QuotaUsage {
        let active = accounts.first { $0.id == activeAccountId }
        let candidateWindows = (active?.windows?.isEmpty == false ? active?.windows : nil) ?? windows
        let fiveHour = candidateWindows.first {
            let id = $0.id.lowercased()
            return id == "5h" || id.hasSuffix("-5h") || id.contains("5h")
        }
        let weekly = candidateWindows.first {
            let id = $0.id.lowercased()
            return id == "weekly" || id == "7d" || id == "seven_day" || id.hasSuffix("-weekly") || id.contains("weekly")
        }
        let primary = fiveHour ?? weekly ?? candidateWindows.first

        func parseDate(_ raw: String?) -> Date? {
            guard let raw else { return nil }
            return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw))
                ?? (try? Date.ISO8601FormatStyle().parse(raw))
        }

        return WidgetSnapshotSync.QuotaUsage(
            accountLabel: active?.label ?? plan,
            usedPercent: primary?.usedPercent,
            resetsAt: parseDate(primary?.resetsAt),
            hasAlternativeAccount: accounts.count > 1,
            resetCredits: rateLimitResetCredits?.availableCount.map(Double.init),
            fiveHourUsedPercent: fiveHour?.usedPercent,
            fiveHourResetsAt: parseDate(fiveHour?.resetsAt),
            weeklyUsedPercent: weekly?.usedPercent,
            weeklyResetsAt: parseDate(weekly?.resetsAt)
        )
    }
}
