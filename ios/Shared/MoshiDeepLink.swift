import Foundation

public enum MoshiDeepLink: Equatable, Sendable {
    case session(id: String)
    case pendingBoard
    case dailyChat(id: String?, prompt: String?)
    case newTask(hostID: String?, worktreePath: String?, prompt: String?)
    case usage
    case incomingShare(id: String?)
    case voicePrompt
    case triage
    case diagnostics
    case archived
    case fileCitation(hostID: String?, path: String, line: Int?)

    private static let schemes: Set<String> = ["moshi", "moshi-dev", "moshi-dev2", "moshi-dev3"]
    private static let pathSegmentCharacters = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )

    public static func parse(_ url: URL) -> MoshiDeepLink? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme?.lowercased(), schemes.contains(scheme),
              parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil,
              let route = parts.host?.lowercased() else { return nil }

        let path = parts.percentEncodedPath
        let id: String?
        if path.isEmpty || path == "/" {
            id = nil
        } else {
            let segment = path.dropFirst()
            guard path.hasPrefix("/"), !segment.contains("/"),
                  let decoded = segment.removingPercentEncoding, !decoded.isEmpty else { return nil }
            id = decoded
        }

        var query: [String: String] = [:]
        for item in parts.queryItems ?? [] {
            guard let value = item.value, query[item.name] == nil else { return nil }
            query[item.name] = value
        }

        switch route {
        case "session" where query.isEmpty:
            return id.map { .session(id: $0) }
        case "board" where id == "waiting" && query.isEmpty:
            return .pendingBoard
        case "chat" where query.keys.allSatisfy({ $0 == "prompt" }):
            return .dailyChat(id: id, prompt: query["prompt"])
        case "new" where id == nil && query.keys.allSatisfy({ ["host", "path", "prompt"].contains($0) }):
            return .newTask(hostID: query["host"], worktreePath: query["path"], prompt: query["prompt"])
        case "usage" where id == nil && query.isEmpty:
            return .usage
        case "share" where query.isEmpty:
            return .incomingShare(id: id)
        case "voice" where id == nil && query.isEmpty:
            return .voicePrompt
        case "triage" where id == nil && query.isEmpty:
            return .triage
        case "diagnostics" where id == nil && query.isEmpty:
            return .diagnostics
        case "archived" where id == nil && query.isEmpty:
            return .archived
        case "file" where id == nil && query.keys.allSatisfy({ ["host", "path", "line"].contains($0) }):
            guard let path = query["path"], !path.isEmpty else { return nil }
            var line: Int?
            if let value = query["line"] {
                guard let number = Int(value), number > 0 else { return nil }
                line = number
            }
            return .fileCitation(hostID: query["host"], path: path, line: line)
        default:
            return nil
        }
    }

    /// Unsupported scheme arguments use the scheme registered by this app.
    public func url(scheme: String = MoshiDeepLink.currentAppURLScheme()) -> URL {
        var parts = URLComponents()
        let scheme = scheme.lowercased()
        parts.scheme = Self.schemes.contains(scheme) ? scheme : Self.currentAppURLScheme()
        let id: String?
        var fields: [(String, String?)] = []
        switch self {
        case .session(let sessionID):
            parts.host = "session"
            id = sessionID
        case .pendingBoard:
            parts.host = "board"
            id = "waiting"
        case .dailyChat(let chatID, let prompt):
            parts.host = "chat"
            id = chatID
            fields = [("prompt", prompt)]
        case .newTask(let hostID, let worktreePath, let prompt):
            parts.host = "new"
            id = nil
            fields = [("host", hostID), ("path", worktreePath), ("prompt", prompt)]
        case .usage:
            parts.host = "usage"
            id = nil
        case .incomingShare(let shareID):
            parts.host = "share"
            id = shareID
        case .voicePrompt:
            parts.host = "voice"
            id = nil
        case .triage:
            parts.host = "triage"
            id = nil
        case .diagnostics:
            parts.host = "diagnostics"
            id = nil
        case .archived:
            parts.host = "archived"
            id = nil
        case .fileCitation(let hostID, let path, let line):
            parts.host = "file"
            id = nil
            fields = [("host", hostID), ("path", path), ("line", line.map(String.init))]
        }

        if let id, !id.isEmpty {
            let allowed = id == "." || id == ".."
                ? Self.pathSegmentCharacters.subtracting(CharacterSet(charactersIn: "."))
                : Self.pathSegmentCharacters
            parts.percentEncodedPath = "/" + id.addingPercentEncoding(withAllowedCharacters: allowed)!
        }
        let query = fields.compactMap { name, value in value.map { URLQueryItem(name: name, value: $0) } }
        if !query.isEmpty {
            parts.queryItems = query
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        // Hosts and schemes are fixed ASCII tokens and all user input is percent-encoded.
        return parts.url!
    }

    private static let registeredScheme = appURLScheme(
        from: Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]]
    )

    public static func currentAppURLScheme() -> String { registeredScheme }

    static func appURLScheme(from types: [[String: Any]]?) -> String {
        let registered = (types ?? []).flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
        return registered.lazy.map { $0.lowercased() }.first(where: schemes.contains) ?? "moshi-dev"
    }
}
