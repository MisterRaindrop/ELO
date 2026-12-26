import Foundation
import MoshiCore
import Observation

struct PromptStashEntry: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let text: String
    let createdAt: TimeInterval

    var preview: String {
        let compact = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let prefix = compact.prefix(60)
        guard prefix.endIndex != compact.endIndex else { return compact }
        return trimmedPrefix(prefix, limit: 59) + "…"
    }
}

@MainActor @Observable final class PromptStashStore {
    static let shared = PromptStashStore()

    static let maxDraftCharacters = 8_000
    private static let capacity = 10

    private static let storagePrefix = "moshi.chat.prompt-stash.v1."
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    static func canStash(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed.count <= maxDraftCharacters
    }

    func entries(for sessionKey: String) -> [PromptStashEntry] {
        self[sessionKey]
    }

    struct Recovery: Identifiable, Equatable {
        let id: String
        let destination: ConversationScope
        let entries: [PromptStashEntry]
    }

    /// The original key had no host. Never infer one or expose entries from
    /// another pairing. A v1 scoped stash must also match the original host.
    func recoveries(for scope: ConversationScope) -> [Recovery] {
        guard scope.isAgent else { return [] }
        let legacy = "\(scope.pairingKey):\(scope.sessionID)"
        return defaults.dictionaryRepresentation().keys.compactMap { key -> Recovery? in
            guard key.hasPrefix(Self.storagePrefix) else { return nil }
            let source = String(key.dropFirst(Self.storagePrefix.count))
            guard source != scope.storageKey, source == legacy || scope.matchesLegacyStorageKey(source) else { return nil }
            let entries = self[source]
            return entries.isEmpty ? nil : Recovery(id: source, destination: scope, entries: entries)
        }.sorted { $0.id < $1.id }
    }

    /// Only move entries that fit. A crash between writes leaves both copies
    /// and a subsequent recovery deduplicates them by their original IDs.
    func recover(_ source: Recovery, into scope: ConversationScope) throws {
        guard scope == source.destination, recoveries(for: scope).contains(source) else {
            throw MacError.server("暂存内容或目标会话已变化，请重新核对。")
        }
        let target = scope.storageKey
        var merged = self[target]
        if merged.isEmpty, defaults.object(forKey: Self.storagePrefix + target) != nil {
            throw MacError.server("当前暂存内容无法读取，已保留原暂存。")
        }
        var remaining: [PromptStashEntry] = []
        for entry in source.entries {
            if let existing = merged.first(where: { $0.id == entry.id }) {
                guard existing == entry else { throw MacError.server("暂存条目冲突，已保留原暂存。") }
            } else if merged.count < Self.capacity {
                merged.append(entry)
            } else {
                remaining.append(entry)
            }
        }
        guard remaining.count < source.entries.count else {
            throw MacError.server("当前暂存已满，请先腾出位置再恢复。")
        }
        self[target] = merged
        guard self[target] == merged else { throw MacError.server("暂存写入失败，已保留原暂存。") }
        self[source.id] = remaining
    }

    @discardableResult func stash(_ text: String, for sessionKey: String) -> PromptStashEntry? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let bounded = trimmedPrefix(trimmed, limit: Self.maxDraftCharacters)
        guard !bounded.isEmpty else { return nil }

        var entries = self[sessionKey]
        let entry = stashEntry(bounded, in: &entries)
        self[sessionKey] = Array(entries.prefix(Self.capacity))
        return entry
    }

    func restore(id: String, replacing draft: String, for sessionKey: String) -> String? {
        let replacement = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard replacement.count <= Self.maxDraftCharacters else { return nil }

        var entries = self[sessionKey]
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return nil }
        let restored = entries.remove(at: index)
        if !replacement.isEmpty { _ = stashEntry(replacement, in: &entries) }
        self[sessionKey] = entries
        return restored.text
    }

    private func stashEntry(_ text: String, in entries: inout [PromptStashEntry]) -> PromptStashEntry {
        let entry: PromptStashEntry
        if let index = entries.firstIndex(where: { $0.text == text }) {
            entry = entries.remove(at: index)
        } else {
            entry = PromptStashEntry(id: UUID().uuidString, text: text, createdAt: Date().timeIntervalSince1970)
        }
        entries.insert(entry, at: 0)
        return entry
    }

    func pop(id: String, for sessionKey: String) -> String? {
        var entries = self[sessionKey]
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return nil }
        let entry = entries.remove(at: index)
        self[sessionKey] = entries
        return entry.text
    }

    func remove(id: String, for sessionKey: String) {
        _ = pop(id: id, for: sessionKey)
    }

    func clear(for sessionKey: String) {
        self[sessionKey] = []
    }

    // Track reads and writes per session while keeping UserDefaults as the source of truth.
    private subscript(sessionKey: String) -> [PromptStashEntry] {
        get {
            access(keyPath: \.[sessionKey])
            let key = Self.storagePrefix + sessionKey
            guard let data = defaults.data(forKey: key) else { return [] }
            return (try? JSONDecoder().decode([PromptStashEntry].self, from: data)) ?? []
        }
        set {
            let key = Self.storagePrefix + sessionKey
            if newValue.isEmpty {
                withMutation(keyPath: \.[sessionKey]) { defaults.removeObject(forKey: key) }
            } else if let data = try? JSONEncoder().encode(newValue) {
                withMutation(keyPath: \.[sessionKey]) { defaults.set(data, forKey: key) }
            }
        }
    }
}

struct MessageCitation: Equatable, Identifiable, Sendable {
    let id: String
    let role: String
    let roleLabel: String
    let excerpt: String
    let fullText: String

    init(id: String = UUID().uuidString, role: String, roleLabel: String, text: String) {
        self.id = id
        self.role = role
        self.roleLabel = roleLabel

        let cleaned = stripCitationInvisibleCharacters(text)
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: #"\n(?:[^\S\n]*\n)+"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        fullText = trimmedPrefix(cleaned, limit: 1_200)
        let compact = fullText.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        excerpt = trimmedPrefix(compact, limit: 160)
    }
}

@MainActor @Observable final class CitationComposerState {
    private(set) var citations: [MessageCitation] = []

    init() {}

    func add(role: String, roleLabel: String, text: String) {
        guard citations.count < 6 else { return }
        let citation = MessageCitation(role: role, roleLabel: roleLabel, text: text)
        guard !citation.fullText.isEmpty,
              !citations.contains(where: { $0.fullText == citation.fullText }) else { return }
        citations.append(citation)
    }

    func remove(id: String) {
        citations.removeAll { $0.id == id }
    }

    func clear() {
        citations.removeAll()
    }

    func composePrompt(with draft: String) -> String {
        guard !citations.isEmpty else { return draft }

        var blocks = citations.map { citation in
            let label = stripCitationInvisibleCharacters(citation.roleLabel)
                .split(whereSeparator: \.isWhitespace).joined(separator: " ")
            let escapedLabel = label.replacingOccurrences(of: #"([\\*_`\[\]<>~&])"#, with: #"\\$1"#, options: .regularExpression)
            let lines = citation.fullText.components(separatedBy: "\n")
            let firstLine = label.isEmpty ? "> \(lines[0])" : "> **\(escapedLabel)**: \(lines[0])"
            let remainingLines = lines.dropFirst().map { $0.isEmpty ? ">" : "> \($0)" }
            return ([firstLine] + remainingLines).joined(separator: "\n")
        }
        if !draft.isEmpty {
            blocks.append(draft)
        }
        return blocks.joined(separator: "\n\n")
    }
}

private func trimmedPrefix<S: StringProtocol>(_ text: S, limit: Int) -> String {
    String(text.prefix(limit)).trimmingCharacters(in: .whitespacesAndNewlines)
}

private func stripCitationInvisibleCharacters(_ text: String) -> String {
    String(text.unicodeScalars.filter { scalar in
        switch scalar.value {
        case 0x200B...0x200F, 0x202A...0x202E, 0x2060...0x206F, 0xFEFF, 0xE0000...0xE007F:
            return false
        default:
            return true
        }
    })
}
