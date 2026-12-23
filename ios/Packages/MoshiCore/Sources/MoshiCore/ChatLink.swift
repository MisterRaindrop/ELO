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
        var value = (try? AttributedString(markdown: encoded,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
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
