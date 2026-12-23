import Foundation

public struct FileSearchMatch: Equatable, Sendable {
    public let path: String
    public let score: Int

    public init(path: String, score: Int) {
        self.path = path
        self.score = score
    }
}

public enum FileSearchMatcher {
    /// Scores case-insensitively. An empty or whitespace-only query matches every path with a score of zero.
    public static func score(path: String, query: String) -> Int? {
        score(path: path, normalizedQuery: normalize(query.trimmingCharacters(in: .whitespacesAndNewlines)))
    }

    /// Keeps input order for equal scores, including when the query is empty.
    public static func rank(_ paths: [String], query: String, limit: Int = 50) -> [String] {
        guard limit > 0 else { return [] }
        let query = normalize(query.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !query.isEmpty else { return Array(paths.prefix(limit)) }

        let matches: [FileSearchMatch] = paths.compactMap { path in
            score(path: path, normalizedQuery: query).map { FileSearchMatch(path: path, score: $0) }
        }
        return matches.sorted { $0.score > $1.score }.prefix(limit).map(\.path)
    }

    private static func score(path: String, normalizedQuery query: String) -> Int? {
        guard !query.isEmpty else { return 0 }
        let path = normalize(path)
        let nameStart = path.lastIndex(of: "/").map { path.index(after: $0) } ?? path.startIndex
        let filename = path[nameStart...]

        if filename == query { return 500 }
        if filename.hasPrefix(query) { return 400 }
        if filename.contains(query) { return 300 }
        if path.contains(query) { return 200 }

        var next = query.startIndex
        for character in path where character == query[next] {
            query.formIndex(after: &next)
            if next == query.endIndex { return 100 }
        }
        return nil
    }

    private static func normalize(_ text: String) -> String {
        text.replacingOccurrences(of: "\\", with: "/").lowercased().precomposedStringWithCanonicalMapping
    }
}
