import Foundation

public enum Appearance: String, Codable, CaseIterable, Identifiable, Sendable {
    case glass, black, beige, white
    public var id: String { rawValue }
    public var title: String { localizedTitle(in: .zhHans) }
    public func localizedTitle(in language: ResolvedAppLanguage) -> String {
        switch self {
        case .glass: language.t("Glass", zh: "当前玻璃")
        case .black: language.t("Black", zh: "黑色")
        case .beige: language.t("Beige", zh: "米色")
        case .white: language.t("White", zh: "白色")
        }
    }
}

/// Light or dark, chosen by the user or following the system.
public enum ColorTheme: String, Codable, CaseIterable, Identifiable, Sendable {
    case light, dark, system
    public var id: String { rawValue }
    public var title: String { localizedTitle(in: .zhHans) }
    public func localizedTitle(in language: ResolvedAppLanguage) -> String {
        switch self {
        case .light: language.t("Light", zh: "浅色")
        case .dark: language.t("Dark", zh: "深色")
        case .system: language.t("System", zh: "跟随系统")
        }
    }
}

/// How the session chat and terminal are drawn: an app shell around the
/// terminal with native cards, or everything drawn like the Claude Code TUI.
public enum SessionStyle: String, Codable, CaseIterable, Identifiable, Sendable {
    case moshi, claude
    public var id: String { rawValue }
    public var title: String { localizedTitle(in: .zhHans) }
    public func localizedTitle(in language: ResolvedAppLanguage) -> String {
        switch self {
        case .moshi: language.t("Native Cards", zh: "原生卡片")
        case .claude: "Claude TUI"
        }
    }
}

/// Default presentation mode when opening an Agent session (configured in System settings).
public enum DefaultSessionView: String, Codable, CaseIterable, Identifiable, Sendable {
    case chat, terminal
    public var id: String { rawValue }
    public var title: String { localizedTitle(in: .zhHans) }
    public func localizedTitle(in language: ResolvedAppLanguage) -> String {
        switch self {
        case .chat: language.t("Native Chat", zh: "原生聊天")
        case .terminal: language.t("Ghostty Terminal", zh: "Ghostty 终端")
        }
    }
}

/// How the task home is grouped: by the Agent's status, or by the Mac's board lists.
public enum TaskGrouping: String, Codable, CaseIterable, Identifiable, Sendable {
    case status, stage
    public var id: String { rawValue }
    public var title: String { localizedTitle(in: .zhHans) }
    public func localizedTitle(in language: ResolvedAppLanguage) -> String {
        switch self {
        case .status: language.t("Status", zh: "状态")
        case .stage: language.t("List", zh: "列表")
        }
    }
}

public enum TerminalFont: String, Codable, CaseIterable, Identifiable, Sendable {
    case sfMono, menlo, courier
    public var id: String { rawValue }
    public var title: String {
        switch self { case .sfMono: "SF Mono"; case .menlo: "Menlo"; case .courier: "Courier" }
    }
}

public enum WorkspaceMode: String, Codable, CaseIterable, Sendable { case task = "Task", chat = "Chat" }
public enum LinkOpenMode: String, Codable, CaseIterable, Sendable { case inApp, external }

public struct Preferences: Codable, Equatable, Sendable {
    public var appearance: Appearance = .glass
    public var terminalFont: TerminalFont = .sfMono
    public var terminalSize: Int = 12
    public var terminalPredictiveEcho: Bool?
    public var focusedTaskIDs: [String] = ["v1", "v2", "dev1"]
    public var selectedStageID = "verify"
    public var selectedHostID: String?
    public var mode: WorkspaceMode = .task
    public var pendingTaskCreation: TaskCreationDraft?
    /// Conversation pinning is local to this iPhone. Optional keeps older
    /// persisted documents decodable without a migration step.
    public var pinnedConversationIDs: [String]?
    public var terminalShortcuts: [TerminalShortcut]?
    public var lastTerminalSessionID: String?
    public var lastTerminalMacFingerprint: String?
    public var liveActivityEnabled: Bool?
    /// Session chat messages waiting for the Agent's current turn, by session ID.
    public var agentMessageQueues: [String: AgentMessageQueue]?
    /// Nil until the user picks one; older documents fall back to `appearance`.
    public var theme: ColorTheme?
    /// Keeps the terminal dark while the rest of the app is light.
    public var terminalAlwaysDark: Bool?
    public var sessionStyle: SessionStyle?
    /// The terminal key row, as `TerminalToolbarKey` ids or custom shortcut ids.
    public var terminalToolbar: [String]?
    public var taskGrouping: TaskGrouping?
    /// Nil means on: a Bot that finishes or waits for you posts a notification.
    public var botNotificationsEnabled: Bool?
    /// Default view for Agent sessions: native chat or Ghostty terminal.
    public var defaultSessionView: DefaultSessionView?
    /// Preferred connection path label shown in System -> Pairing & Connection.
    public var preferredConnectionPath: String?
    /// Per-node preferred connection path keyed by `PairedNode.id` ("Auto", "LAN", "Tailscale", "Relay").
    public var preferredConnectionPathsByNodeID: [String: String]?
    /// Multi-selected server IDs on the server-first home; nil means all servers.
    public var selectedServerIDs: [String]?
    /// Manual same-host Worktree associations keyed by session ID; preserves original reported directory.
    public var manualSessionWorktrees: [String: SessionWorktreeLink]?
    /// User-defined vertical ordering of hosts (shared across Home and Drawer).
    public var hostOrder: [String]?
    /// User-defined vertical ordering of derived project IDs per host ID.
    public var folderOrderByHost: [String: [String]]?
    /// User-defined vertical ordering of derived worktree IDs per project ID.
    public var worktreeOrderByProject: [String: [String]]?
    /// User-created folders and worktrees added from the mobile Workspace creation flow.
    public var customWorktrees: [SessionWorktreeLink]?
    public var publicLinkOpenMode: LinkOpenMode?
    /// Optional in-app UI language override; nil follows the system language.
    public var appLanguage: AppLanguage?
    /// User-selected icons keyed by derived project ID.
    public var projectIcons: [String: ProjectIconOverride]?
    /// Triage snooze deadlines keyed by session ID.
    public var snoozedSessionUntil: [String: Date]?
    public var quotaAlertThresholdPercent: Int?
    public init() {}

    public var resolvedTheme: ColorTheme {
        theme ?? { switch appearance { case .black: .dark; case .glass: .system; case .white, .beige: .light } }()
    }
    public var resolvedSessionStyle: SessionStyle { sessionStyle ?? .moshi }
    public var resolvedTerminalPredictiveEcho: Bool { terminalPredictiveEcho ?? false }
    public var resolvedTaskGrouping: TaskGrouping { taskGrouping ?? .status }
    public var resolvedDefaultSessionView: DefaultSessionView { defaultSessionView ?? .chat }
    public var resolvedConnectionPath: String { preferredConnectionPath ?? "Tailscale" }

    /// Resolves the preferred connection route string for a specific paired node, falling back to the legacy global path or `"Auto"`.
    public func resolvedConnectionPath(forNodeID nodeID: String?) -> String {
        if let nodeID, let value = preferredConnectionPathsByNodeID?[nodeID]?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
            return value
        }
        if let global = preferredConnectionPath?.trimmingCharacters(in: .whitespacesAndNewlines), !global.isEmpty {
            return global
        }
        return "Auto"
    }

    public mutating func setConnectionPath(_ path: String?, forNodeID nodeID: String) {
        var map = preferredConnectionPathsByNodeID ?? [:]
        let trimmed = path?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed, !trimmed.isEmpty, trimmed != "Auto" {
            map[nodeID] = trimmed
        } else {
            map.removeValue(forKey: nodeID)
        }
        preferredConnectionPathsByNodeID = map.isEmpty ? nil : map
    }
    public var resolvedLinkOpenMode: LinkOpenMode { publicLinkOpenMode ?? .inApp }
    public var resolvedAppLanguage: AppLanguage { appLanguage ?? .system }
    public var resolvedQuotaAlertThresholdPercent: Int { quotaAlertThresholdPercent ?? 15 }
}

public struct Host: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var address: String
    public var username: String
    public var port: Int
    public var online: Bool
    public var runtimeState: String? = nil
    public var authKind: String? = nil
    public var preferredTransport: String? = nil
    public var isLocal: Bool? = nil
    public var environmentKind: String? = nil
    public var provider: String? = nil
    public var hibernated: Bool? = nil
    public var uplinkHostID: String? = nil
    public var alwaysOn: Bool? = nil
}

public struct BoardStage: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var title: String
}

public struct WorkTask: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var stageID: String
    public var sessionID: String?
    public var assistant: String
    public var updatedAt: Date
    public var note: String
    public var needsAttention: Bool = false
    public var completed: Bool? = nil
    public var priority: String? = nil
    public var checklist: [TaskChecklist]? = nil
    public var repo: String? = nil
    public var editRevision: String? = nil
    public var directory: String? = nil
    public var hostID: String? = nil
    public var sessionIds: [String]? = nil
}
public struct TaskChecklist: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var done: Bool
    public init(id: String = UUID().uuidString, title: String, done: Bool = false) { self.id = id; self.title = title; self.done = done }
}

public struct SessionWorktreeLink: Codable, Equatable, Hashable, Sendable {
    public var hostID: String
    public var projectName: String
    public var worktreeName: String
    public var branch: String
    public var path: String

    public init(hostID: String, projectName: String, worktreeName: String, branch: String, path: String) {
        self.hostID = hostID
        self.projectName = projectName
        self.worktreeName = worktreeName
        self.branch = branch
        self.path = path
    }
}

public struct CloudProjectRecord: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let repo: String
    public let codexEnvId: String?
    public let agyProject: String?
    public let localDirectory: String?
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String, name: String, repo: String, codexEnvId: String? = nil,
        agyProject: String? = nil, localDirectory: String? = nil, createdAt: String, updatedAt: String
    ) {
        self.id = id
        self.name = name
        self.repo = repo
        self.codexEnvId = codexEnvId
        self.agyProject = agyProject
        self.localDirectory = localDirectory
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public enum SessionKind: String, Codable, Sendable {
    case tmux, shell, structuredChat = "structured_chat"

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .tmux
    }
}

public struct TerminalSession: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var hostID: String
    public var name: String
    public var kind: SessionKind
    public var directory: String
    public var chatID: String? = nil
    public var remoteSessionID: String? = nil
    public var state: String? = nil
    public var agentType: String? = nil
    public var agentSessionID: String? = nil
    public var attentionType: String? = nil
    public var pendingTool: String? = nil
    public var preview: String? = nil
    public var lastActivityAt: String? = nil
    public var subagentCount: Int? = nil
    public var programStatusState: String? = nil
    public var programStatusKind: String? = nil
    public var programStatusLabel: String? = nil
    public var hookEvent: String? = nil
    public var environmentKind: String? = nil
    public var hibernated: Bool? = nil
    public var hibernatedAt: String? = nil
    /// Concise semantic title resolved from the conversation (custom / native / AI / opening prompt summary).
    public var title: String? = nil
    public let cloudProvider: String?
    public let cloudEnvId: String?
    public let cloudProject: String?
    public let cloudProjectId: String?
    public let cloudProjectName: String?
    public let cloudRepo: String?

    // Keep defaults on the initializer so synthesized Decodable can populate the immutable fields.
    public init(
        id: String, hostID: String, name: String, kind: SessionKind, directory: String,
        chatID: String? = nil, remoteSessionID: String? = nil, state: String? = nil,
        agentType: String? = nil, agentSessionID: String? = nil,
        attentionType: String? = nil, pendingTool: String? = nil, preview: String? = nil,
        lastActivityAt: String? = nil, subagentCount: Int? = nil,
        programStatusState: String? = nil, programStatusKind: String? = nil, programStatusLabel: String? = nil,
        hookEvent: String? = nil, environmentKind: String? = nil, hibernated: Bool? = nil,
        hibernatedAt: String? = nil, title: String? = nil,
        cloudProvider: String? = nil, cloudEnvId: String? = nil, cloudProject: String? = nil,
        cloudProjectId: String? = nil, cloudProjectName: String? = nil, cloudRepo: String? = nil
    ) {
        self.id = id
        self.hostID = hostID
        self.name = name
        self.kind = kind
        self.directory = directory
        self.chatID = chatID
        self.remoteSessionID = remoteSessionID
        self.state = state
        self.agentType = agentType
        self.agentSessionID = agentSessionID
        self.attentionType = attentionType
        self.pendingTool = pendingTool
        self.preview = preview
        self.lastActivityAt = lastActivityAt
        self.subagentCount = subagentCount
        self.programStatusState = programStatusState
        self.programStatusKind = programStatusKind
        self.programStatusLabel = programStatusLabel
        self.hookEvent = hookEvent
        self.environmentKind = environmentKind
        self.hibernated = hibernated
        self.hibernatedAt = hibernatedAt
        self.title = title
        self.cloudProvider = cloudProvider
        self.cloudEnvId = cloudEnvId
        self.cloudProject = cloudProject
        self.cloudProjectId = cloudProjectId
        self.cloudProjectName = cloudProjectName
        self.cloudRepo = cloudRepo
    }

    public var isStructuredChat: Bool { kind == .structuredChat || chatID != nil || id.hasPrefix("chat:") }

    public var resolvedChatID: String? {
        if let chatID, !chatID.isEmpty { return chatID }
        if id.hasPrefix("chat:") { return String(id.dropFirst(5)) }
        return nil
    }

    /// Stable across Hub session records, direct tmux panes and transcript-only rows.
    /// This is a title lookup key, never a command routing ID.
    public var conversationKey: String? {
        guard let agent = agentType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !agent.isEmpty,
              let native = agentSessionID?.trimmingCharacters(in: .whitespacesAndNewlines), !native.isEmpty else { return nil }
        return "\(agent):\(native)"
    }

    private static let placeholderTitles: Set<String> = [
        "无标题", "新会话", "新对话", "新聊天",
        "untitled", "untitled chat", "untitled conversation", "untitled session",
        "new chat", "new conversation", "new session",
    ]

    public static func semanticTitle(_ raw: String?, agentSessionID: String? = nil) -> String? {
        guard let raw else { return nil }
        let title = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !title.isEmpty, !placeholderTitles.contains(title.lowercased()) else { return nil }
        // Older Cores can return a generated transcript label in the title field.
        if let dot = title.firstIndex(of: "·") {
            let agent = title[..<dot].trimmingCharacters(in: .whitespaces).lowercased()
            let suffix = title[title.index(after: dot)...].trimmingCharacters(in: .whitespaces)
            if suffix == agentSessionID?.trimmingCharacters(in: .whitespacesAndNewlines)
                || (["claude", "codex", "antigravity"].contains(agent) &&
                    (UUID(uuidString: suffix) != nil || suffix.lowercased() == "<uuid>" ||
                     (suffix.count >= 8 && suffix.allSatisfy(\.isHexDigit)))) {
                return nil
            }
        }
        return title
    }

    public var semanticTitle: String? { Self.semanticTitle(title, agentSessionID: agentSessionID) }
    public var displayTitle: String { semanticTitle ?? name }
}

public struct Bot: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var symbol: String
    public var responsibility: String
    public var runHostID: String?
    public var hostIDs: [String]
}

public enum MessageAuthor: String, Codable, Sendable { case user, bot, system }
public struct ChatMessage: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var botID: String
    public var author: MessageAuthor
    public var text: String
    public var createdAt: Date
}

/// A display model. The Mac API must sanitize its own records before mapping to this model.
/// SSH secrets and Mac keychain references are deliberately absent.
public struct WorkspaceSnapshot: Codable, Equatable, Sendable {
    public var hosts: [Host]
    public var stages: [BoardStage]
    public var tasks: [WorkTask]
    public var sessions: [TerminalSession]
    public var bots: [Bot]
    public var messages: [ChatMessage]
    public var cloudProjects: [CloudProjectRecord]? = nil
}

public struct WorkspaceDocument: Codable, Equatable, Sendable {
    public var version = 1
    public var snapshot: WorkspaceSnapshot
    public var preferences: Preferences
    public init(snapshot: WorkspaceSnapshot, preferences: Preferences = Preferences()) {
        self.snapshot = snapshot
        self.preferences = preferences
    }
}

public enum WorkspaceError: LocalizedError, Equatable {
    case invalidHost, duplicateHost, offlineHost, invalidSession, duplicateSession, missingSession
    case emptyName, missingHost, emptyMessage, incompatibleDocument
    public var errorDescription: String? {
        switch self {
        case .invalidHost: "请填写主机名称、地址和 SSH 用户，端口须为 1–65535。地址和用户名不能包含空白。"
        case .duplicateHost: "这台主机已存在。"
        case .offlineHost: "主机当前离线，暂时无法打开会话。"
        case .invalidSession: "会话名请使用 1–64 位字母、数字、短横线或下划线；目录须为绝对路径。"
        case .duplicateSession: "这台主机已有同名 tmux 会话。"
        case .missingSession: "此任务还没有关联终端会话，请从连接菜单选择主机。"
        case .emptyName: "请输入名称。"
        case .missingHost: "主机已移除，请重新选择。"
        case .emptyMessage: "请输入消息。"
        case .incompatibleDocument: "本地数据版本无法读取，原文件已保留。"
        }
    }
}
