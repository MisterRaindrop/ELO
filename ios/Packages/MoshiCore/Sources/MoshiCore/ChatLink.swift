import Foundation
import Darwin

public enum ChatLink: Equatable, Sendable {
    case localWeb(URL, port: Int)
    case publicWeb(URL)
    case file(String)

    public init?(url: URL) {
        let scheme = url.scheme?.lowercased()
        if scheme == "moshi-chat-file" {
            guard url.host == "preview",
                  let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "path" })?.value,
                  !path.isEmpty else { return nil }
            self = .file(path)
        } else if scheme == "file" {
            if let citation = FileCitationParser.fileURLCitation(url.absoluteString) {
                self = .file(citation.path)
            } else {
                guard url.host == nil || ["", "localhost"].contains(url.host?.lowercased() ?? ""),
                      url.path.hasPrefix("/"), url.path != "/",
                      !url.path.contains(where: \.isNewline), !url.path.contains("\0") else { return nil }
                self = .file(url.path)
            }
        } else if scheme == "http" || scheme == "https" {
            guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  let host = parts.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")),
                  !host.isEmpty, parts.user == nil, parts.password == nil,
                  (1...65535).contains(parts.port ?? 80) else { return nil }
            if Self.isLoopbackHost(host) || (parts.port != nil && (host == "0.0.0.0" || host.hasSuffix(".local"))) {
                self = .localWeb(url, port: parts.port ?? (scheme == "https" ? 443 : 80))
            } else {
                self = .publicWeb(url)
            }
        } else if scheme == nil {
            let raw = url.absoluteString
            let path = raw.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
            guard let decoded = path.removingPercentEncoding,
                  decoded.hasPrefix("/") || decoded.hasPrefix("~/") || TerminalFilePathDetector.isSupportedFile(decoded),
                  !decoded.hasPrefix("//") else { return nil }
            self = .file(decoded)
        } else {
            return nil
        }
    }

    public static func isLoopbackHost(_ host: String) -> Bool {
        ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host.lowercased())
    }

    public func usesHostTunnel(selectedHost: String?) -> Bool {
        switch self {
        case .localWeb: return true
        case .publicWeb(let url):
            guard url.scheme?.lowercased() == "http",
                  let name = url.host(percentEncoded: false)?.lowercased() else { return false }
            let host = name.trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
            let selected = selectedHost?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
            return host == selected || Self.isPrivateOrIntranetHost(host)
        case .file: return false
        }
    }

    public static func isPrivateOrIntranetHost(_ host: String) -> Bool {
        let name = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let address = name.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !address.isEmpty else { return false }
        if address.contains(":") {
            var ipv6 = in6_addr()
            let unscoped = String(address.prefix { $0 != "%" })
            guard inet_pton(AF_INET6, unscoped, &ipv6) == 1 else { return false }
            return withUnsafeBytes(of: ipv6) { bytes in
                (bytes[0] & 0xfe) == 0xfc || (bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80)
            }
        }
        let octets = address.split(separator: ".", omittingEmptySubsequences: false).compactMap { UInt8($0) }
        if octets.count == 4, address.filter({ $0 == "." }).count == 3 {
            return octets[0] == 10 || (octets[0] == 172 && (16...31).contains(octets[1]))
                || (octets[0] == 192 && octets[1] == 168) || (octets[0] == 100 && (64...127).contains(octets[1]))
        }
        return !name.contains(".") || [".local", ".internal", ".lan"].contains { name.hasSuffix($0) }
    }

    public static func fileURL(_ path: String) -> URL? { fileURL(path, line: nil) }

    public static func fileURL(_ path: String, line: Int?) -> URL? {
        var components = URLComponents()
        components.scheme = "moshi-chat-file"
        components.host = "preview"
        components.queryItems = [.init(name: "path", value: path)]
        if let line { components.queryItems?.append(.init(name: "line", value: String(line))) }
        return components.url
    }

    public static func fileLine(in url: URL) -> Int? {
        if url.scheme?.lowercased() == "file" {
            return FileCitationParser.fileURLCitation(url.absoluteString)?.startLine
        }
        if url.scheme == "moshi-chat-file",
           let value = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "line" })?.value,
           let line = Int(value), line > 0 { return line }
        return nil
    }

    public static func browserURL(_ address: String) -> URL? {
        let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let expanded: String
        if let match = text.wholeMatch(of: /^(\d{1,5})([\/?#].*)?$/) {
            expanded = "http://localhost:" + match.1 + (match.2 ?? "")
        } else if text.contains("://") {
            expanded = text
        } else {
            expanded = "http://" + text
        }
        guard let url = URL(string: expanded), let target = ChatLink(url: url) else { return nil }
        switch target {
        case .localWeb, .publicWeb: return url
        case .file: return nil
        }
    }

    /// Preserve encoded slashes and query values when mapping a logical address to the tunnel.
    public static func replacingOrigin(of url: URL, with origin: URL) -> URL? {
        guard let address = URLComponents(url: url, resolvingAgainstBaseURL: false),
              var result = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        result.percentEncodedPath = address.percentEncodedPath.isEmpty ? "/" : address.percentEncodedPath
        result.percentEncodedQuery = address.percentEncodedQuery
        result.percentEncodedFragment = address.percentEncodedFragment
        return result.url
    }

    public static func markdownText(_ source: String) -> AttributedString {
        // Explicit links still use the Markdown parser for long replies. Bound only the bare token scan.
        let scanBareLinks = source.utf8.count <= 8_000
        let encoded = FileCitationParser.encodingMarkdownFileDestinations(in: source)
        let (normalized, sentinel) = normalizingCJKEmphasisBoundaries(in: encoded)
        var value = (try? AttributedString(markdown: normalized,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
        if let sentinel {
            stripSentinel(sentinel, from: &value)
        }
        let runs = value.runs.map { (range: $0.range, link: $0.link, code: $0.inlinePresentationIntent?.contains(.code) == true) }
        let tokens = /(?i)https?:\/\/(?:\[[0-9a-f:]+\]|[^\s<>\[\]"`])+(?:[^\s<>"`]*)|file:\/\/[^\s<>\[\]"`]+|[\p{L}\p{N}_.~\/\-]+\.[A-Za-z]{1,10}(?::[0-9]+(?::[0-9]+)?)?/
        for run in runs {
            if let link = run.link {
                if case .file(let path) = ChatLink(url: link) { value[run.range].link = ChatLink.fileURL(path, line: fileLine(in: link)) }
                continue
            }
            let text = String(value[run.range].characters)
            if run.code {
                if let url = previewLink(text, allowBareFiles: true) { value[run.range].link = url }
                continue
            }
            guard scanBareLinks else { continue }
            for match in text.matches(of: tokens) {
                let token = trimmingPunctuation(match.output)
                guard let link = previewLink(token, allowBareFiles: false) else { continue }
                let start = text.distance(from: text.startIndex, to: match.range.lowerBound)
                let lower = value.characters.index(run.range.lowerBound, offsetBy: start)
                let upper = value.characters.index(lower, offsetBy: token.count)
                value[lower..<upper].link = link
            }
        }
        return value
    }

    /// CommonMark right-flanking rules prevent closing `**` when preceded by punctuation
    /// (such as `）`, `”`, `」`) and immediately followed by a CJK/alphanumeric character.
    /// Insert a collision-free temporary marker only inside balanced `**` spans outside code/links,
    /// then strip the marker after Foundation parses inline presentation intents.
    private static func normalizingCJKEmphasisBoundaries(in input: String) -> (String, Character?) {
        guard input.contains("**") else { return (input, nil) }
        // Pick a private-use scalar absent from the input so stripping never alters user text.
        var chosen: Character?
        for scalarValue in UInt32(0xE000)...UInt32(0xE03F) {
            if let scalar = UnicodeScalar(scalarValue) {
                let candidate = Character(scalar)
                if !input.contains(candidate) { chosen = candidate; break }
            }
        }
        guard let sentinel = chosen else { return (input, nil) }

        let chars = Array(input)
        let count = chars.count
        var out = String()
        out.reserveCapacity(input.utf8.count + 8)
        var i = 0
        var inStrong = false
        var codeTickCount = 0
        var linkParenDepth = 0
        var modified = false

        func isClosingBoundary(before prev: Character, after next: Character) -> Bool {
            let prevIsPunct = prev.unicodeScalars.allSatisfy { CharacterSet.punctuationCharacters.contains($0) || CharacterSet.symbols.contains($0) }
            let nextIsSpaceOrPunct = next.isWhitespace || next.unicodeScalars.allSatisfy { CharacterSet.punctuationCharacters.contains($0) }
            return prevIsPunct && !nextIsSpaceOrPunct
        }

        func hasMatchingClose(from start: Int) -> Bool {
            var j = start
            var ticks = 0
            while j < count {
                let ch = chars[j]
                if ticks == 0 && ch == "\\" && j + 1 < count { j += 2; continue }
                if ch == "`" {
                    var run = 0
                    while j + run < count && chars[j + run] == "`" { run += 1 }
                    if ticks == 0 { ticks = run } else if ticks == run { ticks = 0 }
                    j += run
                    continue
                }
                if ticks == 0 && ch == "\n" && j + 1 < count && chars[j + 1] == "\n" { return false }
                if ticks == 0 && ch == "*" {
                    var run = 0
                    while j + run < count && chars[j + run] == "*" { run += 1 }
                    if run == 2 { return true }
                    j += run
                    continue
                }
                j += 1
            }
            return false
        }

        while i < count {
            let ch = chars[i]
            if codeTickCount == 0 && linkParenDepth == 0 && ch == "\\" && i + 1 < count {
                out.append(ch)
                out.append(chars[i + 1])
                i += 2
                continue
            }
            if linkParenDepth == 0 && ch == "`" {
                var run = 0
                while i + run < count && chars[i + run] == "`" { run += 1 }
                if codeTickCount == 0 { codeTickCount = run }
                else if codeTickCount == run { codeTickCount = 0 }
                for k in 0..<run { out.append(chars[i + k]) }
                i += run
                continue
            }
            if codeTickCount == 0 && ch == "]" && i + 1 < count && chars[i + 1] == "(" {
                out.append("]"); out.append("(")
                linkParenDepth = 1
                i += 2
                continue
            }
            if linkParenDepth > 0 {
                if ch == "(" { linkParenDepth += 1 }
                else if ch == ")" { linkParenDepth -= 1 }
                out.append(ch)
                i += 1
                continue
            }
            if codeTickCount == 0 && ch == "\n" && i + 1 < count && chars[i + 1] == "\n" {
                inStrong = false
                out.append(ch)
                i += 1
                continue
            }
            if codeTickCount == 0 && ch == "*" {
                var run = 0
                while i + run < count && chars[i + run] == "*" { run += 1 }
                if run == 2 {
                    if !inStrong {
                        // Opening `**` must have a matching close ahead and not be followed by whitespace.
                        if i + 2 < count && !chars[i + 2].isWhitespace && hasMatchingClose(from: i + 2) {
                            // Also handle opening `**` preceded by CJK/alphanumeric and followed by punctuation (`文字**（内容）**`).
                            if i > 0, isClosingBoundary(before: chars[i + 2], after: chars[i - 1]) {
                                out.append("**")
                                out.append(sentinel)
                                modified = true
                            } else {
                                out.append("**")
                            }
                            inStrong = true
                        } else {
                            out.append("**")
                        }
                    } else {
                        // Closing `**`: if preceded by punctuation and followed by a CJK/word char, insert sentinel before `**`.
                        if i > 0 && i + 2 < count && isClosingBoundary(before: chars[i - 1], after: chars[i + 2]) {
                            out.append(sentinel)
                            out.append("**")
                            modified = true
                        } else {
                            out.append("**")
                        }
                        inStrong = false
                    }
                    i += 2
                    continue
                }
                for k in 0..<run { out.append(chars[i + k]) }
                i += run
                continue
            }
            out.append(ch)
            i += 1
        }
        return (modified ? out : input, modified ? sentinel : nil)
    }

    private static func stripSentinel(_ sentinel: Character, from attributed: inout AttributedString) {
        let target = String(sentinel)
        while let range = attributed.range(of: target) {
            attributed.removeSubrange(range)
        }
    }

    // Count delimiters at most once, including pasted URLs with long
    // punctuation suffixes. Balanced parentheses and IPv6 brackets are data.
    static func trimmingPunctuation(_ token: Substring) -> String {
        var end = token.endIndex
        var parens = 0, brackets = 0, counted = false
        while end > token.startIndex {
            let last = token.index(before: end)
            let character = token[last]
            if character == ")" || character == "]" {
                if !counted {
                    for mark in token {
                        switch mark {
                        case "(": parens -= 1
                        case ")": parens += 1
                        case "[": brackets -= 1
                        case "]": brackets += 1
                        default: break
                        }
                    }
                    counted = true
                }
                if character == ")" {
                    guard parens > 0 else { break }
                    parens -= 1
                } else {
                    guard brackets > 0 else { break }
                    brackets -= 1
                }
            } else if !".,;!?，。；！？）】".contains(character) { break }
            end = last
        }
        return String(token[..<end])
    }

    private static func previewLink(_ token: String, allowBareFiles: Bool) -> URL? {
        if let citation = FileCitationParser.fileURLCitation(token) {
            return ChatLink.fileURL(citation.path, line: citation.startLine)
        }
        if token.contains("://"), let url = URL(string: token), let link = ChatLink(url: url) {
            if case .file(let path) = link { return ChatLink.fileURL(path) }
            return url
        }
        guard TerminalFilePathDetector.isSupportedFile(token),
              allowBareFiles || token.contains("/") || TerminalFilePathDetector.isMarkdown(token)
                || TerminalFilePathDetector.isHTML(token) else { return nil }
        return ChatLink.fileURL(token)
    }
}
