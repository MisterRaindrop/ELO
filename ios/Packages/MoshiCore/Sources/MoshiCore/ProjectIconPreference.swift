import Foundation

public enum ProjectIconOverride: Codable, Equatable, Hashable, Sendable {
    case symbol(name: String, color: ProjectIconColor)
    case emoji(String)
    case monogram(text: String, color: ProjectIconColor)
}

public enum ProjectIconColor: String, Codable, CaseIterable, Sendable {
    case graphite, orange, blue, green, teal, purple, indigo, red, amber, pink
}

public enum ProjectIconResolver {
    /// The symbol keys accepted by both the Mac avatar picker and iOS BotAvatar.
    public static let symbolKeys = [
        "terminal", "cpu", "server", "database", "cloud", "globe", "branch", "bug",
        "testtube", "hammer", "wrench", "gear", "shield", "lock", "key", "chart",
        "gauge", "doc", "folder", "book", "checklist", "calendar", "bell", "flag",
        "paperplane", "bolt", "sparkles", "wand", "eye", "cube", "leaf", "heart",
    ]

    public static func autoMonogram(for title: String) -> (text: String, color: ProjectIconColor) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let colors = ProjectIconColor.allCases
        let hash = title.utf16.reduce(UInt32(0)) { $0 &* 31 &+ UInt32($1) }
        let color = colors[Int(hash % UInt32(colors.count))]

        let initials = title.split { $0.isWhitespace || $0.isPunctuation }
            .compactMap { $0.first(where: \.isLetter) }
        guard let first = initials.first, isLatin(first) else {
            return (initials.first.map(String.init) ?? title.first.map(String.init) ?? "?", color)
        }
        let latinInitials = initials.lazy.filter(isLatin).prefix(2)
        let text = String(latinInitials.compactMap { $0.uppercased().first })
        return (text, color)
    }

    private static func isLatin(_ letter: Character) -> Bool {
        String(letter).range(of: #"^\p{Latin}"#, options: .regularExpression) != nil
    }
}
