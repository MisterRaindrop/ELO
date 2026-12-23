import Foundation

public struct TerminalShortcut: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var title: String
    /// Comma-separated physical key chords. Never an executable shell command.
    public var sequence: String
    public init(id: String = UUID().uuidString, title: String, sequence: String) {
        self.id = id; self.title = title; self.sequence = sequence
    }
    public static let defaults = [
        TerminalShortcut(id: "escape", title: "Esc", sequence: "escape"),
        TerminalShortcut(id: "tab", title: "Tab", sequence: "tab"),
        TerminalShortcut(id: "interrupt", title: "Ctrl-C", sequence: "ctrl+c"),
    ]
    public struct Chord: Equatable, Sendable { public let key: String; public let modifiers: [String] }
    private static let keys = Set(["escape", "tab", "enter", "backspace", "delete", "home", "end", "pageup", "pagedown",
                        "up", "down", "left", "right", "space", "[", "]"] +
            (97...122).compactMap { UnicodeScalar($0).map(String.init) } +
            (0...9).map(String.init) + (1...12).map { "f\($0)" })

    public func chords() throws -> [Chord] {
        let parts = sequence.lowercased().split(separator: ",", omittingEmptySubsequences: false)
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, title.count <= 20,
              (1...8).contains(parts.count) else { throw MacError.server("快捷键需有名称，最多包含 8 个按键。") }
        return try parts.map { part in
            let pieces = part.split(separator: "+", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
            guard let key = pieces.last, Self.keys.contains(key), pieces.dropLast().allSatisfy({ ["ctrl", "alt", "shift", "cmd"].contains($0) }),
                  Set(pieces.dropLast()).count == pieces.count - 1 else { throw MacError.server("按键格式如 ctrl+b,[ 或 alt+left。") }
            return Chord(key: key, modifiers: Array(pieces.dropLast()))
        }
    }
    public static func quotedPath(_ path: String) throws -> String {
        guard path.hasPrefix("/"), !path.unicodeScalars.contains(where: { $0.value < 32 || (127...159).contains($0.value) }) else {
            throw MacError.server("附件路径包含无法安全粘贴的字符。")
        }
        return "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
