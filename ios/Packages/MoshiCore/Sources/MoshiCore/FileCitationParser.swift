import Foundation

public struct FileCitation: Identifiable, Hashable, Sendable {
    public var id: String
    public let rawText: String
    public let path: String
    public let startLine: Int?
    public let endLine: Int?
    fileprivate let normalizedPath: String
    fileprivate let column: Int?

    public var displayLabel: String {
        let name = path.split(separator: "/").last.map(String.init) ?? path
        return name + lineSuffix
    }

    fileprivate init(rawText: String, path: String, startLine: Int?, endLine: Int?, column: Int?) {
        self.rawText = rawText
        self.path = path
        self.startLine = startLine
        self.endLine = endLine
        self.column = column
        self.normalizedPath = TerminalFilePathDetector.resolvePath(path, workingDirectory: "")
        let suffix = Self.lineSuffix(start: startLine, end: endLine)
        let columnSuffix = column.map { ":\($0)" } ?? ""
        self.id = "\(normalizedPath.utf8.count):\(normalizedPath)\(suffix)\(columnSuffix)"
    }

    private var lineSuffix: String { Self.lineSuffix(start: startLine, end: endLine) }

    private static func lineSuffix(start: Int?, end: Int?) -> String {
        guard let start else { return "" }
        return ":\(start)" + (end.map { "-\($0)" } ?? "")
    }
}

public enum FileCitationParser {
    private static let inlineCode = #"(?<!`)(`+)([^`\r\n]+)\1(?!`)"#
    private static let markdownDestination = #"(?<=\]\()(?:<((?i:file://)[^<>\r\n]+)>|((?i:file://)[^<>\r\n()]+?))(?=[ \t]*\)|[ \t]+[\"'])"#
    private static let markdownFileLinks = try! NSRegularExpression(pattern: inlineCode + "|" + markdownDestination)

    // Consume complete URLs before looking for local paths so a URL's path or
    // query cannot become a citation by itself.
    private static let tokens = try! NSRegularExpression(pattern: #"""
        \#(inlineCode)
        | \#(markdownDestination)
        | (?i:file://)[^\s`<>"'()\[\]{}|，。；！？]+
        | (?i:(?!file://)[a-z][a-z0-9+.\-]*://)[^\s`<>"'，。；！？]+
        | (?<![\p{L}\p{N}_./~%@+\-:\x23])
          [\p{L}\p{N}_./~%+\-]*
          (?:\.[\p{L}][\p{L}\p{N}]*|\b(?:README|LICENSE|Makefile|Dockerfile|Gemfile|Podfile|Rakefile|Brewfile))
          (?::[0-9]+(?:[-:][0-9]+)?|\x23[Ll][0-9]+(?:-[Ll]?[0-9]+)?)?
          (?![\p{L}\p{N}_/~%@+\-:\x23]|\.[\p{L}\p{N}_])
        """#, options: .allowCommentsAndWhitespace)

    private static let commonNames: Set<String> = [
        "README", "LICENSE", "Makefile", "Dockerfile", "Gemfile", "Podfile", "Rakefile", "Brewfile"
    ]
    private static let urlTrailingPunctuation = CharacterSet(charactersIn: ".,;!?*")

    static func fileURLCitation(_ source: String) -> FileCitation? {
        guard source.lowercased().hasPrefix("file://") else { return nil }
        return parse(source)
    }

    public static func linkedCitation(for url: URL) -> FileCitation? {
        if let citation = fileURLCitation(url.absoluteString), citation.startLine != nil { return citation }
        guard case .file(let path) = ChatLink(url: url), let line = ChatLink.fileLine(in: url) else { return nil }
        return FileCitation(rawText: url.absoluteString, path: path, startLine: line, endLine: nil, column: nil)
    }

    static func encodingMarkdownFileDestinations(in source: String) -> String {
        guard source.range(of: "file://", options: .caseInsensitive) != nil else { return source }
        let result = NSMutableString(string: source)
        for match in markdownFileLinks.matches(in: source, range: NSRange(source.startIndex..., in: source)).reversed() {
            guard let destination = markdownDestination(in: match, source: source) else { continue }
            let replacementURL: URL?
            if let citation = fileURLCitation(destination) {
                replacementURL = ChatLink.fileURL(citation.path, line: citation.startLine)
            } else if let rawURL = URL(string: destination), case .file(let path) = ChatLink(url: rawURL) {
                replacementURL = ChatLink.fileURL(path, line: ChatLink.fileLine(in: rawURL))
            } else {
                replacementURL = nil
            }
            guard let url = replacementURL else { continue }
            let escaped = url.absoluteString
                .replacingOccurrences(of: "(", with: "%28")
                .replacingOccurrences(of: ")", with: "%29")
            result.replaceCharacters(in: match.range, with: escaped)
        }
        return result as String
    }

    private static func markdownDestination(in match: NSTextCheckingResult, source: String) -> String? {
        for group in 3...4 {
            if let range = Range(match.range(at: group), in: source) { return String(source[range]) }
        }
        return nil
    }

    public static func extract(from markdown: String) -> [FileCitation] {
        let citations = scan(markdown)
        let citationsByLabel = Dictionary(grouping: citations, by: \.displayLabel).mapValues { group in
            group.sorted { pathSpecificity($0.normalizedPath) > pathSpecificity($1.normalizedPath) }
        }
        var seen = Set<String>()
        return citations.compactMap { citation in
            let preferred = citationsByLabel[citation.displayLabel]?.first { candidate in
                candidate.column == citation.column && (candidate.id == citation.id
                    || isMoreSpecific(candidate.normalizedPath, than: citation.normalizedPath))
            } ?? citation
            return seen.insert(preferred.id).inserted ? preferred : nil
        }
    }

    private static func pathSpecificity(_ path: String) -> Int {
        if path.hasPrefix("/") { return 2 }
        return path.contains("/") ? 1 : 0
    }

    private static func isMoreSpecific(_ candidate: String, than path: String) -> Bool {
        guard !path.hasPrefix("~/"), pathSpecificity(candidate) > pathSpecificity(path) else { return false }
        return candidate.hasSuffix("/\(path)")
    }

    private static func scan(_ text: String) -> [FileCitation] {
        tokens.matches(in: text, range: NSRange(text.startIndex..., in: text)).flatMap { match -> [FileCitation] in
            guard let range = Range(match.range, in: text) else { return [] }
            if let codeRange = Range(match.range(at: 2), in: text) {
                let code = text[codeRange].trimmingCharacters(in: .whitespaces)
                if let citation = parse(code, allowSpaces: true) { return [citation] }
                // The inline-code capture excludes backticks, so this scan cannot nest.
                return scan(code)
            }
            if let destination = markdownDestination(in: match, source: text) {
                return fileURLCitation(destination).map { [$0] } ?? []
            }
            let token = String(text[range])
            let rawText = token.lowercased().hasPrefix("file://")
                ? token.trimmingCharacters(in: urlTrailingPunctuation) : token
            return parse(rawText).map { [$0] } ?? []
        }
    }

    private static func parse(_ rawText: String, allowSpaces: Bool = false) -> FileCitation? {
        let isFileURL = rawText.lowercased().hasPrefix("file://")
        guard isFileURL || !rawText.contains("://") else { return nil }
        var path = rawText
        var start: Int?
        var end: Int?
        var column: Int?

        if let anchor = path.firstMatch(of: /#[Ll]([0-9]+)(?:-[Ll]?([0-9]+))?$/) {
            start = Int(anchor.1)
            end = anchor.2.flatMap { Int($0) }
            guard let start, start > 0, anchor.2 == nil || (end ?? 0) >= start else { return nil }
            path.removeSubrange(anchor.range)
        }

        if start == nil, let lines = path.firstMatch(of: /:([0-9]+)(?:-([0-9]+)|:([0-9]+))?$/) {
            start = Int(lines.1)
            end = lines.2.flatMap { Int($0) }
            column = lines.3.flatMap { Int($0) }
            guard let start, start > 0, lines.2 == nil || (end ?? 0) >= start,
                  lines.3 == nil || column != nil else { return nil }
            path.removeSubrange(lines.range)
        }

        if isFileURL {
            // Decode the path as written. Foundation may re-encode existing
            // escapes when the same URL also contains literal Unicode.
            let location = path.dropFirst("file://".count)
            guard let slash = location.firstIndex(of: "/"),
                  ["", "localhost"].contains(location[..<slash].lowercased()),
                  !location.contains("?"), !location.contains("#"),
                  let decoded = location[slash...].removingPercentEncoding,
                  decoded != "/", !decoded.contains(where: \.isNewline), !decoded.contains("\0")
            else { return nil }
            path = decoded
        } else {
            guard path.wholeMatch(of: /[\p{L}\p{N}_.\/~%+ \-]+/) != nil,
                  !path.hasPrefix("//"), !path.hasSuffix("/"),
                  allowSpaces || !path.contains(" ") else { return nil }
            let name = path.split(separator: "/").last ?? ""
            let hasExtension = name.wholeMatch(of: /.+\.[\p{L}][\p{L}\p{N}]*/) != nil
            guard commonNames.contains(String(name))
                || (hasExtension && (start != nil || path.contains("/") || TerminalFilePathDetector.isSupportedFile(path)))
            else { return nil }
        }
        return FileCitation(rawText: rawText, path: path, startLine: start, endLine: end, column: column)
    }
}
