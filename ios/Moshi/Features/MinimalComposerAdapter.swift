import Foundation
import MoshiCore
import Observation

@MainActor final class ModelCatalogCache {
    static let shared = ModelCatalogCache()
    static let defaultTTL: TimeInterval = 600
    private static let storageKey = "elo.modelCatalogCache.v1"
    private static let capacity = 8

    struct Entry: Codable, Equatable, Sendable {
        let dailyModels: [DailyChatModelOption]
        let agentDefaults: MobileAgentDefaultsSnapshot?
        let fetchedAt: Date
    }

    private let defaults: UserDefaults
    private let ttl: TimeInterval
    private let now: () -> Date
    private lazy var entries: [String: Entry] = {
        guard let data = defaults.data(forKey: Self.storageKey) else { return [:] }
        return (try? JSONDecoder().decode([String: Entry].self, from: data)) ?? [:]
    }()

    init(defaults: UserDefaults = .standard, ttl: TimeInterval = ModelCatalogCache.defaultTTL,
         now: @escaping () -> Date = Date.init) {
        self.defaults = defaults
        self.ttl = ttl
        self.now = now
    }

    func cached(for macKey: String) -> Entry? {
        guard !macKey.isEmpty else { return nil }
        return entries[macKey]
    }

    func isFresh(for macKey: String) -> Bool {
        guard let entry = cached(for: macKey) else { return false }
        return now().timeIntervalSince(entry.fetchedAt) < ttl
    }

    func save(dailyModels: [DailyChatModelOption], agentDefaults: MobileAgentDefaultsSnapshot?, for macKey: String) {
        guard !macKey.isEmpty else { return }
        let previous = entries[macKey]
        if previous == nil, entries.count >= Self.capacity,
           let oldest = entries.min(by: { ($0.value.fetchedAt, $0.key) < ($1.value.fetchedAt, $1.key) }) {
            entries[oldest.key] = nil
        }
        // A defaults-only response leaves the model list intact. A successful catalog
        // response can explicitly replace the list with an empty one.
        let defaultsOnly = dailyModels.isEmpty && agentDefaults != nil
        entries[macKey] = Entry(dailyModels: defaultsOnly ? previous?.dailyModels ?? [] : dailyModels,
                                agentDefaults: agentDefaults ?? previous?.agentDefaults, fetchedAt: now())
        persist()
    }

    func clear(for macKey: String) {
        guard !macKey.isEmpty else { return }
        for key in inFlight.keys.filter({ $0.macKey == macKey }) {
            inFlight.removeValue(forKey: key)?.task.cancel()
        }
        if entries.removeValue(forKey: macKey) != nil { persist() }
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(entries) { defaults.set(data, forKey: Self.storageKey) }
    }

    // Work and Chat can share the model request without making Chat wait for agent settings.
    private enum Source { case models, defaults }
    private struct Request: Hashable {
        let macKey: String
        let source: Source
    }
    private struct Flight {
        let connection: UUID
        let refresh: Bool
        let task: Task<Void, Never>
    }
    private struct ModelsPayload: Decodable, Sendable {
        let models: [DailyChatModelOption]
    }
    private var inFlight: [Request: Flight] = [:]

    func revalidate(for macKey: String, store: WorkspaceStore, refresh: Bool, includeAgentDefaults: Bool) async -> Entry? {
        guard !macKey.isEmpty, !Task.isCancelled, store.macClient?.pairingCacheKey == macKey else { return nil }
        let connection = store.connectionGeneration
        let models = !includeAgentDefaults || store.capabilities.contains("daily-chat:models")
            ? start(.models, for: macKey, store: store, refresh: refresh) : nil
        let settings = includeAgentDefaults && store.capabilities.contains("mobile:agent-defaults-get")
            ? start(.defaults, for: macKey, store: store, refresh: false) : nil
        await models?.value
        await settings?.value
        guard !Task.isCancelled, store.connectionGeneration == connection,
              store.macClient?.pairingCacheKey == macKey else { return nil }
        return cached(for: macKey)
    }

    private func start(_ source: Source, for macKey: String, store: WorkspaceStore, refresh: Bool) -> Task<Void, Never> {
        let request = Request(macKey: macKey, source: source)
        let connection = store.connectionGeneration
        if let current = inFlight[request] {
            if current.connection == connection && (!refresh || current.refresh) { return current.task }
            current.task.cancel()
        }
        let task = Task {
            defer { if !Task.isCancelled { inFlight[request] = nil } }
            guard !Task.isCancelled, store.connectionGeneration == connection else { return }
            let models: [DailyChatModelOption]
            let settings: MobileAgentDefaultsSnapshot?
            do {
                switch source {
                case .models:
                    let payload = try await store.command("daily-chat:models", input: ["refresh": .bool(refresh)],
                                                          as: ModelsPayload.self)
                    models = payload.models
                    settings = nil
                case .defaults:
                    models = []
                    settings = try await store.fetchMobileAgentDefaults()
                }
            } catch {
                return // Leave the cached value and its timestamp untouched on failure.
            }
            guard !Task.isCancelled, store.connectionGeneration == connection,
                  store.macClient?.pairingCacheKey == macKey else { return }
            save(dailyModels: models, agentDefaults: settings, for: macKey)
        }
        inFlight[request] = Flight(connection: connection, refresh: refresh, task: task)
        return task
    }
}

enum MinimalComposerModelCatalog {
    static func options(from dailyModels: [DailyChatModelOption]) -> [MinimalAgentOption] {
        guard !dailyModels.isEmpty else { return MinimalAgentOption.defaults }
        return dailyModels.map(option(from:))
    }

    private static func option(from option: DailyChatModelOption) -> MinimalAgentOption {
        let boundProvider = option.binding["provider"].string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let brand = brandKey(for: boundProvider.isEmpty ? option.driver : boundProvider)
        let preset = MinimalAgentOption.defaults.first { $0.brand == brand }
        let provider = option.driver == "api" ? option.providerLabel : preset?.provider ?? option.providerLabel
        let model = modelName(for: option, provider: provider)

        return MinimalAgentOption(
            id: option.id,
            brand: brand,
            provider: provider,
            model: model,
            shortLabel: shortLabel(provider: option.driver == "api" ? brand : provider, modelLabel: model),
            isClaude: brand == "claude",
            agentCLI: preset?.agentCLI ?? brand,
            dailyChatModelID: option.id,
            launchModelID: option.launchModelID,
            supportedEfforts: option.capabilities.supportsEffort
                ? MinimalEffortLevel.allCases.filter { level in
                    level != .auto && option.capabilities.supportedEfforts.contains { MinimalEffortLevel(apiValue: $0) == level }
                } : [],
            variants: option.variants ?? [:]
        )
    }

    static func workCLIOptions(
        from dailyModels: [DailyChatModelOption], defaults: MobileAgentDefaultsSnapshot? = nil
    ) -> [MinimalAgentOption] {
        struct Key: Hashable {
            let brand: String
            let model: String
        }
        var result: [MinimalAgentOption] = []
        var winners: [Key: (index: Int, rank: Int)] = [:]

        // The host chooses the launch account. Keep each model's first position even
        // when a later account supplies a better entry.
        for daily in dailyModels where daily.binding["kind"].string == "cli" && daily.isSelectable {
            let option = option(from: daily)
            let key = Key(brand: option.brand, model: option.cliModel.lowercased())
            let account = daily.binding["accountId"].string ?? ""
            let accountRank = account == "system" ? 2 : (account == "default" || account.isEmpty ? 1 : 0)
            let rank = (daily.status == "ready" ? 3 : 0) + accountRank
            if let winner = winners[key] {
                guard rank > winner.rank else { continue }
                result[winner.index] = option
                winners[key] = (winner.index, rank)
            } else {
                winners[key] = (result.count, rank)
                result.append(option)
            }
        }

        for agent in defaults?.agents ?? [] where agent.installed {
            let brand = brandKey(for: agent.id)
            let existing = result.filter { $0.brand == brand }
            if !existing.isEmpty && (agent.model.isEmpty || configuredOption(for: agent.model, in: existing) != nil) {
                continue
            }
            let preset = MinimalAgentOption.defaults.first { $0.brand == brand }
            let provider = preset?.provider ?? agent.label
            result.append(MinimalAgentOption(
                id: "installed:\(agent.id):\(agent.model)", brand: brand, provider: provider,
                model: agent.model.isEmpty ? "默认" : AgentTranscript.shortModelName(agent.model),
                shortLabel: shortLabel(provider: provider, modelLabel: agent.model),
                isClaude: brand == "claude", agentCLI: agent.id, dailyChatModelID: nil,
                launchModelID: agent.model, supportedEfforts: preset?.supportedEfforts ?? []
            ))
        }
        return result.isEmpty ? MinimalAgentOption.defaults : result
    }

    /// Match a Mac default within one provider, including saved AGY effort variants.
    static func configuredOption(for model: String, in options: [MinimalAgentOption]) -> MinimalAgentOption? {
        options.first { $0.cliModel.caseInsensitiveCompare(model) == .orderedSame }
            ?? options.first { $0.variants.values.contains(model) }
    }

    static func brandKey(for rawProvider: String) -> String {
        let key = rawProvider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch key {
        case "claude", "anthropic", "claude-code": return "claude"
        case "codex", "openai": return "codex"
        case "gemini", "google": return "gemini"
        case "antigravity", "agy": return "antigravity"
        default: return key
        }
    }

    static func isClaudeBrand(_ rawProvider: String) -> Bool {
        brandKey(for: rawProvider) == "claude"
    }

    static func shortLabel(provider: String, modelLabel: String) -> String {
        let brand = brandKey(for: provider)
        let label = modelLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = label.lowercased()
        if label.isEmpty || label == "默认" || lower == "default" {
            return MinimalAgentOption.defaults.first { $0.brand == brand }?.provider ?? provider
        }
        if let gpt = lower.firstMatch(of: /\bgpt[- ]?(\d+(?:\.\d+)?[a-z]?)(?:[- ](astra|sol|terra)\b)?/) {
            return "GPT-\(gpt.1)" + (gpt.2.map { " \($0.capitalized)" } ?? "")
        }
        if let family = lower.firstMatch(of: /\b(opus|sonnet|haiku|neon|helium|carbon|hydrogen|fable|astra|sol|terra)\b/) {
            return family.1.capitalized
        }
        if brand == "gemini" { return "Gemini" }

        let token = label.prefix { !$0.isWhitespace && $0 != "（" && $0 != "(" }
        if !token.isEmpty { return String(token.prefix(10)) }
        return MinimalAgentOption.defaults.first { $0.brand == brand }?.provider ?? provider
    }

    private static func modelName(for option: DailyChatModelOption, provider: String) -> String {
        if option.binding["kind"].string == "cli" && option.launchModelID.isEmpty { return "默认" }
        let label = option.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw = label.isEmpty ? option.launchModelID : label
        let name = AgentTranscript.shortModelName(raw)
        // The transcript formatter drops GPT, but the model picker displays it after Codex.
        if raw.lowercased().hasPrefix("gpt-") { return "GPT-\(name)" }
        if let prefix = name.range(of: provider, options: [.anchored, .caseInsensitive]) {
            let suffix = name[prefix.upperBound...]
            if suffix.isEmpty || suffix.first?.isWhitespace == true || suffix.first == "（" {
                return suffix.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return name
    }
}

@Observable @MainActor final class MinimalComposerPreferences {
    static let shared = MinimalComposerPreferences()

    private enum Key {
        static let selectedAgentID = "moshi.minimalComposer.selectedAgentID"
        static let effort = "moshi.minimalComposer.effort"
        static let effortsByAgent = "moshi.minimalComposer.effortsByAgent"
        static let permission = "moshi.minimalComposer.permission"
    }

    private let defaults: UserDefaults

    var selectedAgentID: String {
        didSet { defaults.set(selectedAgentID, forKey: Key.selectedAgentID) }
    }

    private(set) var effortsByAgent: [String: MinimalEffortLevel] {
        didSet { defaults.set(effortsByAgent.mapValues(\.rawValue), forKey: Key.effortsByAgent) }
    }

    func effort(for option: MinimalAgentOption) -> MinimalEffortLevel {
        if let stored = effortsByAgent[option.id] { return option.validEffort(stored) }
        if let preset = MinimalAgentOption.defaults.first(where: { $0.id == selectedAgentID }),
           preset.brand == option.brand, preset.shortLabel == option.shortLabel {
            return option.validEffort(effort)
        }
        guard let parts = try? JSONDecoder().decode([String].self, from: Data(selectedAgentID.utf8)),
              let model = parts.last, let provider = parts.first,
              MinimalComposerModelCatalog.brandKey(for: provider) == option.brand,
              let level = option.variants.first(where: { $0.value == model })?.key else { return .auto }
        return option.validEffort(MinimalEffortLevel(apiValue: level))
    }

    func setEffort(_ level: MinimalEffortLevel, for option: MinimalAgentOption) {
        selectedAgentID = option.id
        effort = option.validEffort(level)
    }

    var effort: MinimalEffortLevel {
        get { effortsByAgent[selectedAgentID] ?? .auto }
        set { effortsByAgent[selectedAgentID] = newValue }
    }

    var permission: String {
        didSet { defaults.set(permission, forKey: Key.permission) }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        selectedAgentID = defaults.string(forKey: Key.selectedAgentID) ?? "claude-opus"
        let saved = defaults.dictionary(forKey: Key.effortsByAgent) as? [String: String] ?? [:]
        effortsByAgent = saved.mapValues { MinimalEffortLevel(apiValue: $0) }
        permission = defaults.string(forKey: Key.permission) ?? "自动"
        if let legacy = defaults.string(forKey: Key.effort) {
            if effortsByAgent[selectedAgentID] == nil { effort = MinimalEffortLevel(apiValue: legacy) }
            defaults.removeObject(forKey: Key.effort)
        }
    }

    func resolvedOption(in catalog: [MinimalAgentOption]) -> MinimalAgentOption {
        let options = catalog.isEmpty ? MinimalAgentOption.defaults : catalog
        if let exact = options.first(where: { $0.id == selectedAgentID }) { return exact }

        if let parts = try? JSONDecoder().decode([String].self, from: Data(selectedAgentID.utf8)),
           let model = parts.last, parts.count >= 3 {
            let provider = parts.count == 4 && parts[0] == "api" ? parts[1] : parts[0]
            let candidates = options.filter { $0.brand == MinimalComposerModelCatalog.brandKey(for: provider) }
            let account = candidates.filter { option in
                guard let live = try? JSONDecoder().decode([String].self, from: Data(option.id.utf8)) else { return false }
                return live.dropLast() == parts.dropLast()
            }
            for scope in [account, candidates] {
                if let exact = scope.first(where: { $0.cliModel == model }) { return exact }
                if let family = scope.first(where: { $0.variants.values.contains(model) }) { return family }
            }
            if let fallback = account.first ?? candidates.first { return fallback }
        }
        if let preset = MinimalAgentOption.defaults.first(where: { $0.id == selectedAgentID }) {
            let candidates = options.filter { $0.brand == preset.brand }
            if let match = candidates.first(where: { $0.shortLabel == preset.shortLabel }) ?? candidates.first {
                return match
            }
        }
        return options[0]
    }
}
