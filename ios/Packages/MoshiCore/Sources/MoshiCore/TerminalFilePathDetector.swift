import Foundation

public enum TerminalLinkTarget: Equatable, Hashable, Sendable {
    case file(String, line: Int?)
    case url(URL)
}

/// Extracts clickable local file paths (Markdown, source code, config files)
/// from terminal viewport text or tool call output, and resolves relative paths
/// against the session's working directory using pure POSIX path normalization.
public enum TerminalFilePathDetector {
    private static let textExtensions: Set<String> = [
        "md", "markdown", "mdx", "txt",
        "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs",
        "py", "rb", "go", "rs", "java", "kt", "c", "h", "cc", "cpp", "hpp", "m", "mm",
        "json", "yml", "yaml", "toml", "xml", "html", "htm", "css", "scss", "sql", "sh", "zsh", "bash",
        "svg", "csv", "tsv", "log", "ini", "conf", "cfg", "env"
    ]
    private static let supportedExtensions = textExtensions.union(["pdf", "png", "jpg", "jpeg", "webp", "gif", "heic", "heif"])

    private static var linkTokens: Regex<Substring> {
        /(?i)[a-z][a-z0-9+.\-]*:\/\/[^\s<>"'`{}|│]+|[^\s<>"'`()\[\]{},;=|│，。；！？]+/
    }
    private static let tokenSeparators = CharacterSet.whitespacesAndNewlines
    private static let wrapperChars = CharacterSet(charactersIn: "\"'`()[]{}<>,;│|")

    public static func isMarkdown(_ path: String) -> Bool {
        let ext = pathExtension(of: path).lowercased()
        return ext == "md" || ext == "markdown" || ext == "mdx"
    }

    public static func isHTML(_ path: String) -> Bool {
        ["html", "htm"].contains(pathExtension(of: stripLineNumber(path)).lowercased())
    }

    public static func terminalCellWidth(of character: Character) -> Int {
        for scalar in character.unicodeScalars {
            if scalar.properties.isEmojiPresentation || scalar.value == 0xfe0f || scalar.value == 0x20e3 { return 2 }
            switch scalar.value {
            case 0x1100...0x115f, 0x231a...0x231b, 0x2329...0x232a, 0x2e80...0x303e,
                 0x3040...0xa4cf, 0xac00...0xd7a3, 0xf900...0xfaff, 0xfe10...0xfe19,
                 0xfe30...0xfe6f, 0xff01...0xff60, 0xffe0...0xffe6, 0x16fe0...0x18dff,
                 0x1aff0...0x1b2ff, 0x20000...0x3fffd: return 2
            default: break
            }
        }
        return 1
    }

    public static func detectLink(
        inViewportLines lines: [String], row: Int, column: Int?, softWraps: [Bool]? = nil
    ) -> TerminalLinkTarget? {
        guard lines.indices.contains(row) else { return nil }
        var first = row, last = row
        while first > 0, wraps(lines[first - 1], onto: lines[first], row: first - 1, softWraps: softWraps) { first -= 1 }
        while last + 1 < lines.count, wraps(lines[last], onto: lines[last + 1], row: last, softWraps: softWraps) { last += 1 }

        func find(in text: String, offset: Int, width: Int) -> TerminalLinkTarget? {
            var cursor = text.startIndex
            var hit: TerminalLinkTarget?
            var start = 0
            for match in text.matches(of: linkTokens) {
                start += text[cursor..<match.range.lowerBound].reduce(0) { $0 + terminalCellWidth(of: $1) }
                cursor = match.range.lowerBound
                guard start < offset + width else { break }
                let token = ChatLink.trimmingPunctuation(match.output)
                let end = start + token.reduce(0) { $0 + terminalCellWidth(of: $1) }
                guard end > offset, let link = linkTarget(token) else { continue }
                if let column {
                    if (start..<end).contains(offset + column) { return link }
                } else {
                    hit = link
                }
            }
            return hit
        }

        let line = lines[row]
        let width = line.reduce(0) { $0 + terminalCellWidth(of: $1) }
        if let column, !(0..<width).contains(column) { return nil }
        if first != last {
            let offset = lines[first..<row].joined().reduce(0) { $0 + terminalCellWidth(of: $1) }
            if let link = find(in: lines[first...last].joined(), offset: offset, width: width) { return link }
        }
        return find(in: line, offset: 0, width: width)
    }

    public static func extractLinks(from text: String, limit: Int = 16, softWraps: [Bool]? = nil) -> [TerminalLinkTarget] {
        guard limit > 0 else { return [] }
        var source = text
        if let softWraps {
            let rows = text.components(separatedBy: "\n")
            source = rows.indices.reduce(into: "") { result, index in
                if index > 0, !wraps(rows[index - 1], onto: rows[index], row: index - 1, softWraps: softWraps) { result += "\n" }
                result += rows[index]
            }
        }
        var links: [TerminalLinkTarget] = []
        var seen: Set<TerminalLinkTarget> = []
        for match in source.matches(of: linkTokens) {
            guard let link = linkTarget(ChatLink.trimmingPunctuation(match.output)), seen.insert(link).inserted else { continue }
            links.append(link)
            if links.count == limit { break }
        }
        return links
    }

    private static func wraps(_ left: String, onto right: String, row: Int, softWraps: [Bool]?) -> Bool {
        guard let softWraps, softWraps.indices.contains(row), softWraps[row] else { return false }
        return left.last?.isWhitespace == false && right.first?.isWhitespace == false
    }

    private static func linkTarget(_ token: String) -> TerminalLinkTarget? {
        if let citation = FileCitationParser.fileURLCitation(token) {
            return .file(citation.path, line: citation.startLine)
        }
        if token.contains("://") {
            guard let url = URL(string: token), let link = ChatLink(url: url) else { return nil }
            switch link {
            case .localWeb, .publicWeb: return .url(url)
            case .file: return nil
            }
        }
        var path = token
        var line: Int?
        if let anchor = path.firstMatch(of: /(?:#[Ll]|:)([0-9]+)(?:[-:][Ll]?[0-9]+)?$/) {
            line = Int(anchor.1).flatMap { $0 > 0 ? $0 : nil }
            path.removeSubrange(anchor.range)
        }
        guard !path.contains("@"), !path.contains(":"), !path.hasPrefix("//"), isSupportedFile(path) else { return nil }
        return .file(path, line: line)
    }

    public static func isSupportedFile(_ path: String) -> Bool {
        hasExtension(path, in: supportedExtensions)
    }

    static func isSupportedTextFile(_ path: String) -> Bool {
        hasExtension(path, in: textExtensions)
    }

    private static func hasExtension(_ path: String, in extensions: Set<String>) -> Bool {
        let cleaned = stripLineNumber(path.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !cleaned.isEmpty, cleaned.count <= 260 else { return false }
        if lastPathComponent(of: cleaned).lowercased() == ".env" { return extensions.contains("env") }
        return extensions.contains(pathExtension(of: cleaned).lowercased())
    }

    public static func extractPaths(from text: String, limit: Int = 8) -> [String] {
        guard !text.isEmpty, limit > 0 else { return [] }
        var seen = Set<String>()
        var results: [String] = []
        // Long-press usually needs one path near the end. Stop walking the
        // selection as soon as the limit is met, without tokenizing its prefix.
        var remaining = text.unicodeScalars[...]
        while !remaining.isEmpty {
            let start = remaining.lastIndex(where: tokenSeparators.contains)
            let token = remaining[(start.map { remaining.index(after: $0) } ?? remaining.startIndex)...]
            remaining = remaining[..<(start ?? remaining.startIndex)]
            guard !token.isEmpty, token.contains(".") else { continue }
            let rawToken = String(token)
            // Skip URLs and email addresses entirely before stripping wrappers.
            if rawToken.contains("://") || rawToken.prefix(7).lowercased() == "mailto:" { continue }
            for sub in splitDelimiters(rawToken) {
                guard !sub.contains("@") else { continue }
                let cleaned = stripLineNumber(sub)
                guard !cleaned.isEmpty, cleaned.count <= 260 else { continue }
                if cleaned == "." || cleaned == ".." || (cleaned.hasPrefix(".") && !cleaned.hasPrefix("./") && !cleaned.hasPrefix("../")) {
                    continue
                }
                let ext = pathExtension(of: cleaned).lowercased()
                guard textExtensions.contains(ext) else { continue }
                // Ensure the stem before the extension isn't empty (e.g. ".md")
                let baseName = lastPathComponent(of: cleaned)
                guard baseName.count > ext.count + 1 else { continue }
                if seen.insert(cleaned).inserted {
                    results.append(cleaned)
                    if results.count >= limit { return results }
                }
            }
        }
        return results
    }

    public static func resolvePath(_ rawPath: String, workingDirectory: String) -> String {
        let trimmed = stripLineNumber(rawPath.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !trimmed.isEmpty else { return workingDirectory }
        if trimmed == "~" || trimmed.hasPrefix("~/") {
            return normalizePOSIX(trimmed)
        }
        if trimmed.hasPrefix("/") {
            return normalizePOSIX(trimmed)
        }
        let base = workingDirectory.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !base.isEmpty else { return normalizePOSIX(trimmed) }
        let joined = base.hasSuffix("/") ? base + trimmed : base + "/" + trimmed
        return normalizePOSIX(joined)
    }

    /// Pure-string POSIX normalization that never touches the local iOS filesystem or expands `~`.
    private static func normalizePOSIX(_ path: String) -> String {
        let isAbsolute = path.hasPrefix("/")
        let isHomeRelative = path == "~" || path.hasPrefix("~/")
        let body = isHomeRelative ? String(path.dropFirst(1)) : path
        var stack: [String] = []
        for component in body.split(separator: "/", omittingEmptySubsequences: true) {
            let part = String(component)
            if part == "." { continue }
            if part == ".." {
                if let last = stack.last, last != ".." {
                    stack.removeLast()
                } else if !isAbsolute && !isHomeRelative {
                    stack.append("..")
                }
            } else {
                stack.append(part)
            }
        }
        if isHomeRelative {
            return stack.isEmpty ? "~" : "~/" + stack.joined(separator: "/")
        }
        if isAbsolute {
            return "/" + stack.joined(separator: "/")
        }
        return stack.isEmpty ? "." : stack.joined(separator: "/")
    }

    private static func splitDelimiters(_ token: String) -> [String] {
        // Split wrapped tokens like Edit(Moshi/Features/LiveTerminalView.swift:42) or key=docs/DESIGN.md
        var segments: [String] = []
        var current = ""
        for ch in token {
            if ch == "(" || ch == ")" || ch == "," || ch == "=" || ch == "\"" || ch == "'" || ch == "`" || ch == "<" || ch == ">" || ch == "{" || ch == "}" || ch == "│" {
                if !current.isEmpty { segments.append(current); current = "" }
            } else {
                current.append(ch)
            }
        }
        if !current.isEmpty { segments.append(current) }
        return segments.map {
            // A leading dot can be a relative component or a hidden file.
            var part = $0.trimmingCharacters(in: wrapperChars)
            while part.last == "." { part.removeLast() }
            return part
        }
    }

    private static func stripLineNumber(_ token: String) -> String {
        var result = token
        while let colon = result.lastIndex(of: ":") {
            let suffix = result[result.index(after: colon)...]
            if !suffix.isEmpty && suffix.allSatisfy(\.isNumber) {
                result = String(result[..<colon])
            } else {
                break
            }
        }
        return result
    }

    private static func lastPathComponent(of path: String) -> String {
        if let slash = path.lastIndex(of: "/") {
            return String(path[path.index(after: slash)...])
        }
        return path
    }

    private static func pathExtension(of path: String) -> String {
        let name = lastPathComponent(of: path)
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return "" }
        return String(name[name.index(after: dot)...])
    }
}
