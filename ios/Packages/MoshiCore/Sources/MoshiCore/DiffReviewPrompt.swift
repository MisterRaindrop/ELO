import Foundation

public struct DiffLineAnnotation: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public let filePath: String
    public let startLine: Int
    public let endLine: Int
    public let snippetLines: [String]
    public let comment: String

    public init(
        id: String = UUID().uuidString,
        filePath: String,
        startLine: Int,
        endLine: Int,
        snippetLines: [String],
        comment: String
    ) {
        self.id = id
        self.filePath = filePath
        self.startLine = startLine
        self.endLine = endLine
        self.snippetLines = snippetLines
        self.comment = comment
    }
}

public enum DiffReviewPromptBuilder {
    private static let maxSnippetLines = 24
    private static let maxSnippetBytes = 2_400
    private static let maxTotalSnippetBytes = 12_000

    /// Returns an empty string when there are no review comments to send.
    public static func buildPrompt(repository: String? = nil, annotations: [DiffLineAnnotation]) -> String {
        guard !annotations.isEmpty else { return "" }

        var prompt = "请逐条处理以下代码审查意见，并说明处理结果。"
        if let repository = repository?.trimmingCharacters(in: .whitespacesAndNewlines), !repository.isEmpty {
            prompt += "\n\n仓库：\(singleLine(repository))"
        }

        var remaining = maxTotalSnippetBytes
        for annotation in annotations {
            prompt += "\n\n### \(singleLine(annotation.filePath)):L\(annotation.startLine)"
            if annotation.startLine != annotation.endLine { prompt += "-L\(annotation.endLine)" }
            if !annotation.snippetLines.isEmpty {
                let snippet = compactSnippet(annotation.snippetLines, budget: min(remaining, maxSnippetBytes))
                if let fence = snippet.fence {
                    prompt += "\n\n\(fence)diff\n\(snippet.body)\n\(fence)"
                    remaining -= snippet.body.utf8.count
                }
                if snippet.truncated {
                    prompt += snippet.fence == nil ? "\n\n（diff 片段已省略）" : "\n\n（diff 片段已截断）"
                }
            }
            prompt += "\n\n审查意见：\n"
            prompt += annotation.comment
        }
        return prompt
    }

    private static func compactSnippet(_ source: [String], budget: Int) -> (body: String, fence: String?, truncated: Bool) {
        var body = ""
        var count = 0
        var backticks = 0
        var tildes = 0
        for line in source.prefix(maxSnippetLines) {
            let available = budget - body.utf8.count - (count == 0 ? 0 : 1)
            guard available > 0 else { break }
            let bytes = line.utf8
            let clipped = bytes.count > available
            var prefix = line
            if clipped {
                var end = bytes.index(bytes.startIndex, offsetBy: available)
                while bytes[end] & 0xc0 == 0x80 { end = bytes.index(before: end) }
                guard end != bytes.startIndex else { break }
                prefix = String(decoding: bytes[..<end], as: UTF8.self)
            }
            let clean = singleLine(prefix)
            let start = clean.utf8.drop { $0 == 32 || $0 == 9 }
            if start.first == 96 { backticks = max(backticks, start.prefix { $0 == 96 }.count) }
            if start.first == 126 { tildes = max(tildes, start.prefix { $0 == 126 }.count) }
            if count > 0 { body += "\n" }
            body += clean
            if clipped { break }
            count += 1
        }
        guard count > 0 || !body.isEmpty else { return ("", nil, true) }
        let fence = backticks <= tildes
            ? String(repeating: "`", count: max(3, backticks + 1))
            : String(repeating: "~", count: max(3, tildes + 1))
        return (body, fence, count < source.count)
    }

    private static func singleLine(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: CharacterSet.newlines.contains) else { return text }
        return text.components(separatedBy: .newlines).joined(separator: " ")
    }
}
