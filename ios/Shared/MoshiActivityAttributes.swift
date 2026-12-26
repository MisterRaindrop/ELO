import ActivityKit
import Foundation

struct MoshiActivityAttributes: ActivityAttributes, Sendable {
    struct ContentState: Codable, Hashable, Sendable {
        var status: String
        var state: String
        var updatedAt: Double
        /// What to act on or what was done: the pending command or question, or the
        /// Agent's last words of the turn. Absent in pushes from older Macs.
        var detail: String?
        /// Metadata shown when the activity has no separate host or worktree fields.
        var context: String?
        /// The big line: what the Agent just said, or the command waiting for you.
        /// The Mac's pushes leave it out; the card then shows `detail`.
        var headline: String?
        /// Steps done and planned, for a Bot task split into steps.
        var step: Int?
        var steps: Int?
        /// When the work started, for a running clock when there are no steps.
        var startedAt: Double?
        /// The request the card's 批准 / 拒绝 answer; absent when only the app can answer it.
        var approval: ActivityApproval?
    }
    var sessionID: String
    var hostID: String
    var title: String
    var macFingerprint: String
    var scheme: String
    /// "bot" for a Bot task; absent for a terminal session.
    var kind: String?
    var conversationID: String?
    /// The Bot's avatar: an emoji or initials, or an SF Symbol, on two gradient colors with an ink color (0xRRGGBB).
    var avatarText: String?
    var avatarSymbol: String?
    var tint: [UInt32]?
    /// Agent brand identifier ("claude", "codex", "gemini", "antigravity", etc.) for authentic brand icons.
    var agentType: String? = nil
    /// Short host display name (e.g. "local", "mac-mini") shown in the card metadata footer.
    var hostName: String? = nil
    /// Short directory or worktree label shown in the card metadata footer.
    var branch: String? = nil
    var isBot: Bool { kind == "bot" }
    var agentBrand: AgentBrand { AgentBrand(agentType: agentType, title: title) }
    var url: URL? {
        var parts = URLComponents()
        parts.scheme = scheme
        if isBot, let conversationID {
            parts.host = "bot"
            parts.queryItems = [URLQueryItem(name: "id", value: conversationID), URLQueryItem(name: "mac", value: macFingerprint)]
        } else {
            parts.host = "session"
            parts.queryItems = [URLQueryItem(name: "id", value: sessionID), URLQueryItem(name: "mac", value: macFingerprint)]
        }
        return parts.url
    }
}

enum AgentBrand: Equatable {
    case antigravity, claude, codex, gemini, generic

    init(agentType: String?, title: String) {
        let explicit = agentType?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let words = (explicit.isEmpty ? title : explicit).lowercased()
            .split { !$0.isLetter && !$0.isNumber }
        if words.contains("antigravity") || words.contains("agy") { self = .antigravity }
        else if words.contains("claude") { self = .claude }
        else if words.contains("codex") || words.contains("openai") || words.contains("gpt") { self = .codex }
        else if words.contains("gemini") { self = .gemini }
        else { self = .generic }
    }

    var assetName: String? {
        switch self {
        case .antigravity: "agent-antigravity-color"
        case .claude: "agent-claude"
        case .codex: "agent-codex"
        case .gemini: "agent-gemini"
        case .generic: nil
        }
    }
}

/// One permission request a card can answer: a Bot task's approval on the Mac,
/// or the prompt open in a terminal session, which the Mac answers by pressing its key.
struct ActivityApproval: Codable, Hashable, Sendable {
    var kind: String
    var executionID: String?
    var approvalID: String?
    var hostID: String?
    var sessionID: String?
    var permissionSeq: Double?

    static func bot(executionID: String, approvalID: String) -> Self {
        .init(kind: "bot", executionID: executionID, approvalID: approvalID)
    }
    static func session(hostID: String, sessionID: String, permissionSeq: Double) -> Self {
        .init(kind: "session", hostID: hostID, sessionID: sessionID, permissionSeq: permissionSeq)
    }

    /// Stable identifier binding a lock-screen tap to this exact approval request so a
    /// newer request arriving during Face ID unlock cannot be approved by mistake.
    var token: String {
        let seqText = permissionSeq.map { value in
            Int64(exactly: value).map { String($0) } ?? String(value)
        } ?? ""
        return "\(kind)|\(executionID ?? "")|\(approvalID ?? "")|\(hostID ?? "")|\(sessionID ?? "")|\(seqText)"
    }
}
