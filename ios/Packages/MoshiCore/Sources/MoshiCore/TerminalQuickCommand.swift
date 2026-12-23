import Foundation

public struct TerminalQuickCommand: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let command: String
    public let appendNewline: Bool
    public let isBuiltIn: Bool

    public init(
        id: String = UUID().uuidString, label: String, command: String,
        appendNewline: Bool = true, isBuiltIn: Bool = false
    ) {
        self.id = id
        self.label = label
        self.command = command
        self.appendNewline = appendNewline
        self.isBuiltIn = isBuiltIn
    }
}

public struct TerminalQuickCommandStore: Sendable {
    private static let key = "moshi.terminalQuickCommands.v1"

    public static let builtIns: [TerminalQuickCommand] = [
        preset("git-status", "git status"),
        preset("git-diff-stat", "git diff --stat"),
        preset("npm-test", "npm test"),
        preset("swift-test", "swift test"),
        preset("ls-la", "ls -la"),
        preset("clear", "clear"),
    ]

    public static func loadCustom(from defaults: UserDefaults = .standard) -> [TerminalQuickCommand] {
        guard let data = defaults.data(forKey: key),
              let items = try? JSONDecoder().decode([TerminalQuickCommand].self, from: data) else { return [] }
        return customItems(items)
    }

    public static func saveCustom(_ items: [TerminalQuickCommand], to defaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(customItems(items)) else { return }
        defaults.set(data, forKey: key)
    }

    public static func allCommands(defaults: UserDefaults = .standard) -> [TerminalQuickCommand] {
        builtIns + loadCustom(from: defaults)
    }

    private static func preset(_ id: String, _ command: String) -> TerminalQuickCommand {
        TerminalQuickCommand(id: "builtin.\(id)", label: command, command: command, isBuiltIn: true)
    }

    private static func customItems(_ items: [TerminalQuickCommand]) -> [TerminalQuickCommand] {
        var seen = Set(builtIns.map(\.id))
        return items.filter { !$0.isBuiltIn && !$0.command.allSatisfy(\.isWhitespace) && seen.insert($0.id).inserted }
    }
}

public enum TerminalLineSplitter {
    private static let escapeCodes = try! NSRegularExpression(pattern: #"""
        (?:\x1B\]|\x9D)[^\x07\x1B\x9C]*(?:\x07|\x1B\\|\x9C|$)
        | (?:\x1B[P^_X]|[\x90\x98\x9E\x9F])[^\x1B\x9C]*(?:\x1B\\|\x9C|$)
        | (?:\x1B\[|\x9B)[0-?]*[\x20-\x2F]*[@-~]
        | \x1BO[0-?]*[@-~]
        | \x1B[\x20-\x2F]*[\x30-\x7E]
        | [\x00-\x08\x0E-\x1F\x7F-\x9F]
        """#, options: .allowCommentsAndWhitespace)

    public static func extractCopyableLines(from text: String, maxLines: Int = 200) -> [String] {
        guard maxLines > 0 else { return [] }
        let clean = escapeCodes.stringByReplacingMatches(
            in: text, range: NSRange(text.startIndex..., in: text), withTemplate: ""
        )
        let recent = clean.split(whereSeparator: \.isNewline).reversed().lazy.compactMap { line -> String? in
            guard let end = line.lastIndex(where: { !$0.isWhitespace }) else { return nil }
            return String(line[...end])
        }.prefix(maxLines)
        return Array(recent.reversed())
    }
}
