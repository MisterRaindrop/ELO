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
        Projection(store: store, usage: usage, updatedAt: updatedAt).snapshot(topology)
    }

    struct Projection: Sendable {
        let updatedAt: Date
        let macName: String
        let connected: Bool
        let fingerprint: String?
        let scheme: String
        let quotas: [MoshiWidgetQuotaItem]

        @MainActor init(store: WorkspaceStore, usage: [MoshiWidgetQuotaItem.Provider: QuotaUsage], updatedAt: Date) {
            self.updatedAt = updatedAt
            fingerprint = store.macClient?.credentials.fingerprint
            connected = fingerprint != nil && store.lastSyncedAt != nil && store.connectionError == nil
            macName = fingerprint == nil ? "Mac" : store.macName
            scheme = Bundle.main.object(forInfoDictionaryKey: "MoshiURLScheme") as? String ?? "moshi"
            quotas = fingerprint == nil ? [] : quotaItems(from: usage,
                canResetCredit: connected && store.capabilities.contains("mobile:codex-reset-credit"), now: updatedAt)
        }

        nonisolated func snapshot(_ topology: WorkspaceTopology) -> MoshiWidgetSnapshot {
            var waiting = 0, running = 0
            let leading = MoshiWidgetSnapshot.leading(fingerprint == nil ? [] : topology.sessions) { resolved in
                let status = connected ? widgetStatus(for: resolved.status) : .offline
                if status == .waiting { waiting += 1 }
                if status == .running { running += 1 }
                let date = resolved.session.lastActivityAt.flatMap { value in
                    (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
                        ?? (try? Date.ISO8601FormatStyle().parse(value))
                }
                return .init(id: resolved.id, status: status, updatedAt: date ?? resolved.task?.updatedAt)
            }
            let items = leading.map { resolved, rank in
                let session = resolved.session
                var link = URLComponents()
                link.scheme = scheme
                link.host = "session"
                link.queryItems = [URLQueryItem(name: "id", value: session.id),
                                   URLQueryItem(name: "mac", value: fingerprint)]
                return MoshiWidgetSessionItem(id: session.id, name: session.name,
                    hostName: resolved.host?.name ?? "主机待确认", agentType: session.agentType,
                    status: rank.status, subtitle: resolved.summaryText, deepLinkURL: link.url, updatedAt: rank.updatedAt)
            }
            return MoshiWidgetSnapshot(updatedAt: updatedAt, macName: macName, connected: connected,
                waitingCount: waiting, runningCount: running, sessions: items, quotas: quotas)
        }
    }

    static func publish(_ snapshot: MoshiWidgetSnapshot) {
        MoshiWidgetStore.save(snapshot)
        requestReload()
    }

    nonisolated private static func widgetStatus(for status: SessionListStatus) -> MoshiWidgetSessionItem.Status {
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

/// Owned by the scene, independent of which phone or iPad tab is visible.
/// Coalesce before reading topology. Live Activity networking never delays
/// Widget or Spotlight, and a stale connection cannot publish a late result.
@MainActor final class WorkspaceProjectionPublisher {
    static let shared = WorkspaceProjectionPublisher()

    struct Revision: Equatable {
        let generation: UUID
        let topology: UInt64
        let connected: Bool
        let mac: String
        let live: Bool
        let supportsReset: Bool

        @MainActor init(_ store: WorkspaceStore) {
            generation = store.connectionGeneration
            topology = store.topologyRevision
            connected = store.lastSyncedAt != nil && store.connectionError == nil
            mac = store.macName
            live = store.systemPreferences.liveActivityEnabled == true
            supportsReset = store.capabilities.contains("mobile:codex-reset-credit")
        }
    }

    private var worker: Task<Void, Never>?
    private var botWorker: Task<Void, Never>?
    private var last: Revision?
    private var indexedAt: ContinuousClock.Instant?
    private var activityAt: ContinuousClock.Instant?
    private var quotaDirty = false
    private var botDirty = false
    private var pending = false

    func schedule(_ store: WorkspaceStore, quotaChanged: Bool = false) {
        pending = true
        quotaDirty = quotaDirty || quotaChanged
        guard worker == nil else { return }
        worker = Task {
            defer { worker = nil }
            while pending {
                try? await Task.sleep(for: .milliseconds(200))
                pending = false
                await publish(store)
            }
        }
    }

    func botChanged(_ store: WorkspaceStore) {
        botDirty = true
        guard botWorker == nil else { return }
        botWorker = Task {
            defer { botWorker = nil }
            while botDirty {
                try? await Task.sleep(for: .milliseconds(200))
                botDirty = false
                let monitor = BotMonitor.shared
                await BotActivity.shared.update(monitor.matches(store) ? monitor.snapshot : [:], store: store)
            }
        }
    }

    private func publish(_ store: WorkspaceStore) async {
        let revision = Revision(store)
        // Removal is independent of the live-activity switch and topology.
        if revision.connected, last?.connected != true || last?.generation != revision.generation {
            Task { await SessionActivity.shared.revocations.retry(using: store.macClient) }
        }
        let now = ContinuousClock.now
        let changed = last != revision
        let index = last?.generation != revision.generation || last?.topology != revision.topology
            || indexedAt.map { $0.duration(to: now) >= .seconds(60) } != false
        let refreshLive = revision.live && activityAt.map { $0.duration(to: now) >= .seconds(20) } != false
        guard changed || quotaDirty || index || refreshLive else { return }
        guard let topology = await store.topology(for: revision.topology), Revision(store) == revision else {
            pending = true
            return
        }
        if last?.generation != revision.generation || last?.live != revision.live { botChanged(store) }
        if changed || refreshLive {
            activityAt = now
            Task { await SessionActivity.shared.update(store) }
        }
        if changed || quotaDirty {
            quotaDirty = false
            let input = WidgetSnapshotSync.Projection(store: store, usage: QuotaAlertCenter.shared.usage(for: store), updatedAt: Date())
            let snapshot = await Task.detached(priority: .utility) { input.snapshot(topology) }.value
            guard Revision(store) == revision else { pending = true; quotaDirty = true; return }
            WidgetSnapshotSync.publish(snapshot)
        }
        if index {
            await MoshiSpotlightIndexer.index(sessions: store.isRemote ? store.sessions : [], topology: topology) {
                Revision(store) == revision
            }
            guard Revision(store) == revision else { pending = true; return }
            indexedAt = now
        }
        last = revision
    }
}
