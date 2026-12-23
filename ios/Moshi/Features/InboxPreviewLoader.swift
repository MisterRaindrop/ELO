import Foundation
import Observation
import MoshiCore

/// Viewport-scoped preview & AI summary loader for native iOS Inbox cards.
///
/// Serves server-attached summaries immediately (0ms cache-first) and lazily enriches
/// visible cards via `WorkspaceStore.activityPreview(...)` with LRU eviction and
/// AI fallback retry cooldown matching desktop `activity-preview.ts`.
@MainActor
@Observable
final class InboxPreviewLoader {
    private struct RetryRecord {
        var count: Int
        var lastAt: ContinuousClock.Instant
    }

    private static let supportedAgents: Set<String> = ["claude", "codex", "antigravity"]
    private static let aiEligibleStates: Set<InboxItemState> = [.completed, .failed, .interrupted]

    private let maxEntries: Int
    private let maxAiFallbackRetries: Int
    private let aiFallbackRetryCooldown: Duration

    private struct Source: Equatable {
        let connection: UUID
        let instance: String?

        @MainActor init(_ store: WorkspaceStore) {
            connection = store.connectionGeneration
            instance = store.remoteInstanceID
        }
    }

    private struct Key: Hashable {
        let host, session: String?
        let thread, event: String

        init(_ item: MobileInboxItem) {
            host = item.hostId
            session = item.sessionId
            thread = item.threadKey
            event = item.eventId
        }
    }

    // Bound previews and retry metadata together, per event.
    private struct Entry {
        var rule: MobileActivityPreview?
        var ai: MobileActivityPreview?
        var pending: [Bool: Task<Void, Never>] = [:]
        var retryAfter: [Bool: ContinuousClock.Instant] = [:]
        var fallback: RetryRecord?
        var lastAccess: UInt64 = 0
    }

    @ObservationIgnored private var entries: [Key: Entry] = [:]
    @ObservationIgnored private var accessCount: UInt64 = 0
    @ObservationIgnored private weak var workspace: WorkspaceStore?
    @ObservationIgnored private var source: Source?

    // Track the indexed key path even on a miss. Touching LRU metadata
    // must not notify SwiftUI or allocate entries for offscreen rows.
    private subscript(key: Key) -> Entry? {
        get {
            access(keyPath: \.[key])
            if let source, workspace.map(Source.init) != source { return nil }
            if entries[key] != nil {
                accessCount &+= 1
                entries[key]?.lastAccess = accessCount
            }
            return entries[key]
        }
        set {
            withMutation(keyPath: \.[key]) {
                entries[key] = newValue
            }
        }
    }

    init(
        maxEntries: Int = 100,
        maxAiFallbackRetries: Int = 3,
        aiFallbackRetryCooldown: Duration = .seconds(15)
    ) {
        self.maxEntries = max(1, maxEntries)
        self.maxAiFallbackRetries = max(1, maxAiFallbackRetries)
        self.aiFallbackRetryCooldown = aiFallbackRetryCooldown
    }

    // MARK: - Eligibility

    static func isPreviewable(_ item: MobileInboxItem) -> Bool {
        guard item.source == .session,
              let sessionId = item.sessionId, !sessionId.isEmpty,
              let hostId = item.hostId, !hostId.isEmpty
        else { return false }
        let agent = item.agentType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return supportedAgents.contains(agent)
    }

    func isPreviewable(_ item: MobileInboxItem) -> Bool {
        Self.isPreviewable(item)
    }

    static func isAiEligible(_ item: MobileInboxItem) -> Bool {
        aiEligibleStates.contains(item.state)
    }

    func isAiEligible(_ item: MobileInboxItem) -> Bool {
        Self.isAiEligible(item)
    }

    // MARK: - Lookup & State

    func resolvedPreview(for item: MobileInboxItem, useAiSummary: Bool) -> MobileActivityPreview? {
        let entry = self[Key(item)]
        let wantAi = useAiSummary && Self.isAiEligible(item)
        if wantAi, let ai = entry?.ai { return ai }
        if !wantAi, let rule = entry?.rule { return rule }
        let inline = Self.synthesizedPreview(from: item)
        if wantAi {
            if inline?.summarySource == .llm { return inline }
            return entry?.rule ?? inline
        }
        return inline?.summarySource == .llm ? nil : inline
    }

    func isLoading(for item: MobileInboxItem, useAiSummary: Bool) -> Bool {
        let pending = self[Key(item)]?.pending
        return pending?[false] != nil || (useAiSummary && Self.isAiEligible(item) && pending?[true] != nil)
    }

    func loadIfNeeded(item: MobileInboxItem, store: WorkspaceStore, useAiSummary: Bool) async {
        guard let hostID = item.hostId, let sessionID = item.sessionId else { return }
        let useAi = useAiSummary && !MobileDataSaver.shared.shouldSuppressAutoAiSummary
        await loadIfNeeded(item: item, store: store, useAiSummary: useAi) { wantAi in
            try await store.activityPreview(hostID: hostID, sessionID: sessionID,
                                            eventID: item.eventId, useAiSummary: wantAi)
        }
    }

    func loadIfNeeded(item: MobileInboxItem, store: WorkspaceStore, useAiSummary: Bool,
                      fetch: @escaping @MainActor (Bool) async throws -> MobileActivityPreview) async {
        guard !Task.isCancelled, Self.isPreviewable(item) else { return }
        let current = Source(store)
        if current != source {
            clear()
            workspace = store
            source = current
        }

        let key = Key(item)
        let wantAi = useAiSummary && Self.isAiEligible(item)
        var entry = self[key] ?? Entry()
        if let pending = entry.pending[wantAi] {
            await pending.value
            return
        }
        if (wantAi ? entry.ai : entry.rule) != nil { return }
        if let inline = Self.synthesizedPreview(from: item), (inline.summarySource == .llm) == wantAi { return }
        if let until = entry.retryAfter[wantAi], until > .now { return }
        if wantAi, let retry = entry.fallback,
           retry.count >= maxAiFallbackRetries || retry.lastAt.duration(to: .now) < aiFallbackRetryCooldown { return }

        // A disappearing row cancels its own waiter, not the load another
        // visible row is joining. clear() cancels the producer itself.
        let request = Task { @MainActor [weak self] in
            guard !Task.isCancelled, Source(store) == current else { return }
            let preview = try? await fetch(wantAi)
            guard let self, !Task.isCancelled, self.source == current else { return }
            guard Source(store) == current else { self.clear(); return }
            self.finish(key, wantAi: wantAi, preview: preview)
        }
        entry.pending[wantAi] = request
        self[key] = entry
        await request.value
    }

    private func finish(_ key: Key, wantAi: Bool, preview: MobileActivityPreview?) {
        guard var entry = self[key] else { return }
        entry.pending[wantAi] = nil
        if let preview, preview.available {
            entry.retryAfter[wantAi] = nil
            if wantAi && preview.summarySource == .llm {
                entry.ai = preview
                entry.fallback = nil
            } else {
                entry.rule = preview
                if wantAi { entry.fallback = RetryRecord(count: (entry.fallback?.count ?? 0) + 1, lastAt: .now) }
            }
        } else {
            // Rapid scroll re-entry should not hammer an unavailable bridge.
            entry.retryAfter[wantAi] = .now + .seconds(3)
        }
        self[key] = entry
        while entries.count > maxEntries {
            guard let oldest = entries.lazy.filter({ $0.value.pending.isEmpty })
                .min(by: { $0.value.lastAccess < $1.value.lastAccess })?.key else { break }
            self[oldest] = nil
        }
    }

    func resetAiFallbackCooldowns() {
        for key in entries.keys where entries[key]?.fallback != nil { entries[key]?.fallback = nil }
    }

    func clear() {
        workspace = nil
        source = nil
        let keys = Array(entries.keys)
        for key in keys {
            if let pending = entries[key]?.pending.values {
                for task in pending { task.cancel() }
            }
            entries.removeValue(forKey: key)
        }
    }

    private static func synthesizedPreview(from item: MobileInboxItem) -> MobileActivityPreview? {
        let title = trimmedNonEmpty(item.summaryTitle)
        let text = trimmedNonEmpty(item.summaryText)
        guard title != nil || text != nil else { return nil }
        return MobileActivityPreview(
            available: true,
            text: text,
            at: nil,
            title: title,
            summary: text,
            model: trimmedNonEmpty(item.model),
            progress: trimmedNonEmpty(item.summaryProgress),
            summarySource: item.summarySource,
            reason: nil
        )
    }

    private static func trimmedNonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
