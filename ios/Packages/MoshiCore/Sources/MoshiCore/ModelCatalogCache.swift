import Foundation

/// One cache per pairing shared by Chat, Work and agent settings. A phone receives
/// snapshots, not Electron pushes, so only pending sources need bounded follow-ups.
@MainActor public final class ModelCatalogCache {
    public static let shared = ModelCatalogCache()
    public static let defaultTTL: TimeInterval = 600
    private static let storageKey = "elo.modelCatalogCache.v1"
    private static let capacity = 8

    public struct Entry: Codable, Equatable, Sendable {
        public let dailyModels: [DailyChatModelOption]
        public let agentDefaults: MobileAgentDefaultsSnapshot?
        public let fetchedAt: Date
        // Optional for compatibility with the first v1 cache.
        let defaultsFetchedAt: Date?
        let discoveryPending: Bool?

        fileprivate var lastUpdate: Date { max(fetchedAt, defaultsFetchedAt ?? .distantPast) }
    }

    private let defaults: UserDefaults
    private let ttl: TimeInterval
    private let now: () -> Date
    private lazy var entries: [String: Entry] = {
        guard let data = defaults.data(forKey: Self.storageKey),
              let saved = try? JSONDecoder().decode([String: Entry].self, from: data) else { return [:] }
        return saved.filter { key, entry in
            !key.isEmpty && entry.dailyModels.allSatisfy { $0.cacheable } && entry.agentDefaults?.cacheable != false
        }
    }()

    public init(defaults: UserDefaults = .standard, ttl: TimeInterval = ModelCatalogCache.defaultTTL,
                now: @escaping () -> Date = Date.init) {
        self.defaults = defaults
        self.ttl = ttl
        self.now = now
    }

    public func cached(for macKey: String) -> Entry? {
        guard !macKey.isEmpty else { return nil }
        return entries[macKey]
    }

    public func isFresh(for macKey: String, includeAgentDefaults: Bool = false) -> Bool {
        guard let entry = cached(for: macKey), !entry.dailyModels.isEmpty, entry.discoveryPending != true else { return false }
        let instant = now()
        if includeAgentDefaults {
            guard let settings = entry.agentDefaults, !settings.awaitingInstallations,
                  (0..<ttl).contains(instant.timeIntervalSince(entry.defaultsFetchedAt ?? entry.fetchedAt)) else { return false }
        }
        return (0..<ttl).contains(instant.timeIntervalSince(entry.fetchedAt))
    }

    public func save(dailyModels: [DailyChatModelOption], agentDefaults: MobileAgentDefaultsSnapshot?, for macKey: String) {
        guard !macKey.isEmpty else { return }
        // A completed settings edit takes precedence over an earlier GET.
        if agentDefaults != nil { inFlight.removeValue(forKey: Request(macKey: macKey, source: .defaults))?.task.cancel() }
        if !dailyModels.isEmpty { inFlight.removeValue(forKey: Request(macKey: macKey, source: .models))?.task.cancel() }
        merge(dailyModels, agentDefaults, for: macKey)
    }

    private func merge(_ models: [DailyChatModelOption], _ settings: MobileAgentDefaultsSnapshot?,
                       for macKey: String, pending: Bool = false) {
        let previous = entries[macKey]
        let rows = models.filter { $0.cacheable }
        let emptyOverride = settings?.agents.isEmpty == true && previous?.agentDefaults?.agents.isEmpty == false
        let accepted = emptyOverride || settings?.cacheable == false ? nil : settings
        guard !rows.isEmpty || accepted != nil else { return }
        if previous == nil, entries.count >= Self.capacity,
           let oldest = entries.min(by: { ($0.value.lastUpdate, $0.key) < ($1.value.lastUpdate, $1.key) }) {
            entries[oldest.key] = nil
        }
        let instant = now()
        entries[macKey] = Entry(
            dailyModels: rows.isEmpty ? previous?.dailyModels ?? [] : rows,
            agentDefaults: accepted ?? previous?.agentDefaults,
            fetchedAt: rows.isEmpty ? previous?.fetchedAt ?? .distantPast : instant,
            defaultsFetchedAt: accepted != nil ? instant : previous?.defaultsFetchedAt ?? previous?.fetchedAt,
            discoveryPending: rows.isEmpty ? previous?.discoveryPending : pending
        )
        persist()
    }

    public func clear(for macKey: String) {
        guard !macKey.isEmpty else { return }
        for key in inFlight.keys.filter({ $0.macKey == macKey }) {
            inFlight.removeValue(forKey: key)?.task.cancel()
        }
        if entries.removeValue(forKey: macKey) != nil { persist() }
    }

    private func persist() {
        guard let data = try? JSONEncoder().encode(entries) else { return }
        defaults.set(data, forKey: Self.storageKey)
        for field in ["defaultAgent", "defaultWorktreeMode", "snapshot", "pairedSnapshot"] {
            defaults.removeObject(forKey: "moshi.agentDefaults." + field)
        }
    }

    private enum Source { case models, defaults }
    private struct Request: Hashable {
        let macKey: String
        let source: Source
    }
    private struct Flight {
        let connection: UUID
        let refresh: Bool
        let task: Task<Bool, Error>
    }
    private struct ModelsPayload: Decodable, Sendable {
        let models: [DailyChatModelOption]
        let discoveryPending: Bool?
    }
    private var inFlight: [Request: Flight] = [:]

    public func revalidate(for macKey: String, store: WorkspaceStore, refresh: Bool, includeAgentDefaults: Bool,
                           receive: (Entry) -> Void = { _ in }) async -> Entry? {
        try? await readSnapshots(for: macKey, store: store, refresh: refresh, includeAgentDefaults: includeAgentDefaults,
                                 receive: receive)
    }

    @discardableResult
    public func readSnapshots(for macKey: String, store: WorkspaceStore, refresh: Bool, includeAgentDefaults: Bool = false,
                              receive: (Entry) -> Void) async throws -> Entry? {
        guard !macKey.isEmpty, !Task.isCancelled, store.macClient?.pairingCacheKey == macKey else { return nil }
        let connection = store.connectionGeneration
        var needModels = !includeAgentDefaults || store.capabilities.contains("daily-chat:models")
        var needSettings = includeAgentDefaults && store.capabilities.contains("mobile:agent-defaults-get")
        try await store.readModelSnapshots { first in
            guard store.macClient?.pairingCacheKey == macKey else { return false }
            let models = needModels ? start(.models, for: macKey, store: store, refresh: first && refresh) : nil
            let settings = needSettings ? start(.defaults, for: macKey, store: store, refresh: false) : nil
            do { needModels = try await models?.value ?? false }
            catch {
                if !includeAgentDefaults { throw error }
                needModels = false
            }
            needSettings = (try? await settings?.value) == true
            guard !Task.isCancelled, store.connectionGeneration == connection,
                  store.macClient?.pairingCacheKey == macKey else { return false }
            if let entry = cached(for: macKey) { receive(entry) }
            return needModels || needSettings
        }
        guard !Task.isCancelled, store.connectionGeneration == connection,
              store.macClient?.pairingCacheKey == macKey else { return nil }
        return cached(for: macKey)
    }

    public func fetchDefaults(store: WorkspaceStore) async throws -> MobileAgentDefaultsSnapshot {
        guard let key = store.macClient?.pairingCacheKey, !key.isEmpty else { throw MacError.disconnected }
        let connection = store.connectionGeneration
        _ = try await start(.defaults, for: key, store: store, refresh: false).value
        guard !Task.isCancelled, store.connectionGeneration == connection, store.macClient?.pairingCacheKey == key,
              let snapshot = cached(for: key)?.agentDefaults else { throw CancellationError() }
        return snapshot
    }

    private func start(_ source: Source, for macKey: String, store: WorkspaceStore, refresh: Bool) -> Task<Bool, Error> {
        let request = Request(macKey: macKey, source: source)
        let connection = store.connectionGeneration
        if let current = inFlight[request] {
            if current.connection == connection && (!refresh || current.refresh) { return current.task }
            current.task.cancel()
        }
        let task = Task {
            defer { if !Task.isCancelled { inFlight[request] = nil } }
            guard !Task.isCancelled, store.connectionGeneration == connection else { return false }
            let payload: ModelsPayload?
            let settings: MobileAgentDefaultsSnapshot?
            switch source {
            case .models:
                payload = try await store.command("daily-chat:models", input: ["refresh": .bool(refresh)], as: ModelsPayload.self)
                settings = nil
            case .defaults:
                payload = nil
                settings = try await store.fetchMobileAgentDefaults()
            }
            guard !Task.isCancelled, store.connectionGeneration == connection,
                  store.macClient?.pairingCacheKey == macKey else { return false }
            merge(payload?.models ?? [], settings, for: macKey, pending: payload?.discoveryPending == true)
            return payload?.discoveryPending == true || settings?.awaitingInstallations == true
        }
        inFlight[request] = Flight(connection: connection, refresh: refresh, task: task)
        return task
    }
}

private extension DailyChatModelOption {
    /// The binding is the only untyped part of a model. Never serialize arbitrary
    /// command fields, launch environments or provider credentials from the wire.
    var cacheable: Bool {
        guard case let .object(fields) = binding else { return false }
        let keys: Set<String> = ["kind", "provider", "model", "accountId", "accountLabel", "endpointHost", "endpointFingerprint", "effort"]
        let text = [id, driver, providerLabel, label, status, unavailableReason ?? "", model ?? ""]
        guard text.allSatisfy(catalogText), capabilities.supportedEfforts.allSatisfy(catalogText),
              variants?.allSatisfy({ catalogText($0.key) && catalogText($0.value) }) != false else { return false }
        return fields.allSatisfy { key, value in
            keys.contains(key) && (value == .null || value.string.map(catalogText) == true)
        }
    }
}

private extension MobileAgentDefaultsSnapshot {
    var cacheable: Bool {
        catalogText(defaultAgent) && agents.allSatisfy {
            [$0.id, $0.label, $0.model, $0.reasoningEffort, $0.permissionMode].allSatisfy(catalogText)
        }
    }
}

// Keep free-form display text from older hosts subject to the same restrictions as desktop.
private let unsafeCatalogText = try! NSRegularExpression(
    pattern: #"[\p{Cc}]|://|(?:^|\s)--\w|\b[a-z_]\w*=|\bBearer\s+\S|\b(?:sk-(?:proj-|svcacct-)|sk-[\w-]{16,}|gh[pousr]_|glpat-|github_pat_|xox[abprs]-|AIza[\w-]{30,})|(?:token|api[_ -]?key|secret|password|密钥|令牌|密码)\s*[:：=]"#,
    options: .caseInsensitive
)

private func catalogText(_ text: String) -> Bool {
    text.utf8.count <= 2048 && unsafeCatalogText.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) == nil
}
