import Foundation
import MoshiCore
import Observation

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
        let model = formattedModelName(rawLabel: option.label, modelID: option.launchModelID, provider: provider)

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
            let model = formattedModelName(rawLabel: agent.model, modelID: agent.model, provider: provider)
            result.append(MinimalAgentOption(
                id: "installed:\(agent.id):\(agent.model)", brand: brand, provider: provider,
                model: model, shortLabel: shortLabel(provider: provider, modelLabel: model),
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

    static func formattedModelName(rawLabel: String, modelID: String, provider: String) -> String {
        if modelID.isEmpty { return "默认" }
        let label = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw = label.isEmpty ? modelID : label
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
