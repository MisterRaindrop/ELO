import Foundation
import MoshiCore
import Observation

enum MinimalComposerModelCatalog {
    static func options(from dailyModels: [DailyChatModelOption]) -> [MinimalAgentOption] {
        guard !dailyModels.isEmpty else { return MinimalAgentOption.defaults }

        return dailyModels.map { option in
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
                shortLabel: shortLabel(provider: brand, modelLabel: model),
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
        if brand == "gemini" { return "Gemini" }

        let label = modelLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = label.lowercased()
        if let family = lower.firstMatch(of: /\b(opus|sonnet|haiku|neon)\b/) {
            return family.1.capitalized
        }
        if let gpt = lower.firstMatch(of: /\bgpt[- ]?(\d+(?:\.\d+)?[a-z]?)/) {
            return "GPT-\(gpt.1)"
        }

        let token = label.prefix { !$0.isWhitespace && $0 != "（" && $0 != "(" }
        if !token.isEmpty { return String(token.prefix(10)) }
        return MinimalAgentOption.defaults.first { $0.brand == brand }?.provider ?? provider
    }

    private static func modelName(for option: DailyChatModelOption, provider: String) -> String {
        let label = option.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw = label.isEmpty ? option.binding["model"].string ?? "" : label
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
