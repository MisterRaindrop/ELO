import Foundation
import MoshiCore

@MainActor
public enum WidgetSnapshotSync {
    /// The selected account's quota data, projected where the app's usage types are visible.
    public struct QuotaUsage: Sendable {
        public let accountLabel: String?
        public let usedPercent: Double?
        public let resetsAt: Date?
        public let hasAlternativeAccount: Bool
        public let resetCredits: Double?
        public let fiveHourUsedPercent: Double?
        public let fiveHourResetsAt: Date?
        public let weeklyUsedPercent: Double?
        public let weeklyResetsAt: Date?

        public init(accountLabel: String?, usedPercent: Double?, resetsAt: Date?,
                    hasAlternativeAccount: Bool = false, resetCredits: Double? = nil,
                    fiveHourUsedPercent: Double? = nil, fiveHourResetsAt: Date? = nil,
                    weeklyUsedPercent: Double? = nil, weeklyResetsAt: Date? = nil) {
            self.accountLabel = accountLabel
            self.usedPercent = usedPercent
            self.resetsAt = resetsAt
            self.hasAlternativeAccount = hasAlternativeAccount
            self.resetCredits = resetCredits
            self.fiveHourUsedPercent = fiveHourUsedPercent
            self.fiveHourResetsAt = fiveHourResetsAt
            self.weeklyUsedPercent = weeklyUsedPercent
            self.weeklyResetsAt = weeklyResetsAt
        }
    }

    private static let clock = ContinuousClock()
    private static let reloadInterval: Duration = .seconds(30)
    private static var lastReload: ContinuousClock.Instant?
    private static var scheduledReload: Task<Void, Never>?

    /// Accepts the usage page's file-private provider and usage types without duplicating them.
    public static func projectUsage<Provider: RawRepresentable & Hashable, Usage>(
        _ usage: [Provider: Usage], projecting project: (Usage) -> QuotaUsage
    ) -> [MoshiWidgetQuotaItem.Provider: QuotaUsage] where Provider.RawValue == String {
        usage.reduce(into: [:]) { result, entry in
            guard let provider = MoshiWidgetQuotaItem.Provider(rawValue: entry.key.rawValue) else { return }
            result[provider] = project(entry.value)
        }
    }

    public static func sync(store: WorkspaceStore, topology: WorkspaceTopology,
                            usage: [MoshiWidgetQuotaItem.Provider: QuotaUsage]) {
        MoshiWidgetStore.save(makeSnapshot(store: store, topology: topology, usage: usage, updatedAt: .now))
        requestReload()
    }

    public static func sync<Provider: RawRepresentable & Hashable, Usage>(
        store: WorkspaceStore, topology: WorkspaceTopology, usage: [Provider: Usage], projecting project: (Usage) -> QuotaUsage
    ) where Provider.RawValue == String {
        sync(store: store, topology: topology, usage: projectUsage(usage, projecting: project))
    }

    public static func quotaAlerts(usage: [MoshiWidgetQuotaItem.Provider: QuotaUsage], capabilities: [String],
                                   thresholdPercent: Int) -> [MoshiQuotaAlert] {
        let alternativeProviders: Set<String> = capabilities.contains("mobile:account-switch")
            ? Set(usage.compactMap { $0.value.hasAlternativeAccount ? $0.key.rawValue : nil })
            : []
        return MoshiQuotaAlertEvaluator.evaluate(
            quotas: quotaItems(from: usage, canResetCredit: capabilities.contains("mobile:codex-reset-credit"),
                               selectedWindow: mostUsedWindow),
            alternativeAccountProviders: alternativeProviders,
            thresholdPercent: thresholdPercent
        )
    }

    public static func quotaAlerts<Provider: RawRepresentable & Hashable, Usage>(
        usage: [Provider: Usage], capabilities: [String], thresholdPercent: Int, projecting project: (Usage) -> QuotaUsage
    ) -> [MoshiQuotaAlert] where Provider.RawValue == String {
        quotaAlerts(usage: projectUsage(usage, projecting: project), capabilities: capabilities, thresholdPercent: thresholdPercent)
    }

    static func makeSnapshot(store: WorkspaceStore, topology: WorkspaceTopology,
                             usage: [MoshiWidgetQuotaItem.Provider: QuotaUsage], updatedAt: Date) -> MoshiWidgetSnapshot {
        guard let client = store.macClient else {
            return MoshiWidgetSnapshot(updatedAt: updatedAt, macName: "Mac", connected: false,
                                       waitingCount: 0, runningCount: 0, sessions: [], quotas: [])
        }

        let connected = store.lastSyncedAt != nil && store.connectionError == nil
        let scheme = Bundle.main.object(forInfoDictionaryKey: "MoshiURLScheme") as? String ?? "moshi"
        let sessions = topology.sessions.map { resolved in
            let session = resolved.session
            let activityDate = session.lastActivityAt.flatMap { value in
                (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
                    ?? (try? Date.ISO8601FormatStyle().parse(value))
            }
            var link = URLComponents()
            link.scheme = scheme
            link.host = "session"
            link.queryItems = [URLQueryItem(name: "id", value: session.id),
                               URLQueryItem(name: "mac", value: client.credentials.fingerprint)]
            return MoshiWidgetSessionItem(id: session.id, name: session.name,
                                          hostName: resolved.host?.name ?? "主机待确认",
                                          agentType: session.agentType,
                                          status: connected ? widgetStatus(for: resolved.status) : .offline,
                                          subtitle: resolved.summaryText, deepLinkURL: link.url,
                                          updatedAt: activityDate ?? resolved.task?.updatedAt)
        }
        return MoshiWidgetSnapshot(
            updatedAt: updatedAt, macName: store.macName, connected: connected,
            waitingCount: sessions.count { $0.status == .waiting },
            runningCount: sessions.count { $0.status == .running }, sessions: sessions,
            quotas: quotaItems(from: usage, canResetCredit: connected && store.capabilities.contains("mobile:codex-reset-credit"),
                               now: updatedAt)
        )
    }

    private static func widgetStatus(for status: SessionListStatus) -> MoshiWidgetSessionItem.Status {
        switch status {
        case .waiting: .waiting
        case .working: .running
        case .idle, .ready: .idle
        case .completed: .done
        case .failed: .failed
        case .connecting, .offline: .offline
        }
    }

    private static func mostUsedWindow(for usage: QuotaUsage) -> (usedPercent: Double?, resetsAt: Date?) {
        let windows = [(usage.fiveHourUsedPercent, usage.fiveHourResetsAt), (usage.weeklyUsedPercent, usage.weeklyResetsAt)]
        let knownWindows = windows.compactMap { percent, reset -> (usedPercent: Double, resetsAt: Date?)? in
            guard let percent, percent.isFinite else { return nil }
            return (percent, reset)
        }
        guard let window = knownWindows.max(by: { $0.usedPercent < $1.usedPercent }) else {
            return (usage.usedPercent, usage.resetsAt)
        }
        return (window.usedPercent, window.resetsAt)
    }

    private static func clampedUsedPercent(_ percent: Double?) -> Int? {
        guard let percent, percent.isFinite else { return nil }
        return Int(min(100, max(0, percent)).rounded())
    }

    private static func quotaItems(
        from usage: [MoshiWidgetQuotaItem.Provider: QuotaUsage], canResetCredit: Bool, now: Date = .now,
        selectedWindow: (QuotaUsage) -> (usedPercent: Double?, resetsAt: Date?) = { ($0.usedPercent, $0.resetsAt) }
    ) -> [MoshiWidgetQuotaItem] {
        MoshiWidgetQuotaItem.Provider.allCases.compactMap { provider in
            guard let details = usage[provider] else { return nil }
            let displayName = switch provider {
            case .claude: "Claude Code"
            case .codex: "Codex"
            case .gemini: "Gemini"
            }
            let window = selectedWindow(details)
            return MoshiWidgetQuotaItem(
                provider: provider, displayName: displayName, accountLabel: details.accountLabel ?? "当前账号",
                remainingPercent: clampedUsedPercent(window.usedPercent).map { 100 - $0 },
                resetLabel: window.resetsAt?.formatted(date: .abbreviated, time: .shortened),
                canResetCredit: provider == .codex && canResetCredit && details.resetCredits.map { $0.isFinite && $0 > 0 } == true,
                fiveHourUsedPercent: clampedUsedPercent(details.fiveHourUsedPercent),
                fiveHourResetShort: MoshiWidgetQuotaFormatter.compactCountdown(until: details.fiveHourResetsAt, now: now),
                fiveHourResetAt: details.fiveHourResetsAt,
                weeklyUsedPercent: clampedUsedPercent(details.weeklyUsedPercent),
                weeklyResetShort: MoshiWidgetQuotaFormatter.compactCountdown(until: details.weeklyResetsAt, now: now),
                weeklyResetAt: details.weeklyResetsAt,
                resetCreditsCount: details.resetCredits.flatMap { Int(exactly: $0.rounded()) }
            )
        }
    }

    private static func requestReload() {
        let now = clock.now
        if let deadline = lastReload?.advanced(by: reloadInterval), now < deadline {
            guard scheduledReload == nil else { return }
            // The delayed reload picks up the newest saved snapshot after a burst of changes.
            scheduledReload = Task {
                try? await clock.sleep(until: deadline)
                guard !Task.isCancelled else { return }
                scheduledReload = nil
                lastReload = clock.now
                MoshiWidgetStore.reloadWidgets()
            }
        } else {
            scheduledReload?.cancel()
            scheduledReload = nil
            lastReload = now
            MoshiWidgetStore.reloadWidgets()
        }
    }
}
