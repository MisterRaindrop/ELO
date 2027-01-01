import Foundation

public struct RemoteChatHostHealth: Codable, Equatable, Sendable {
    public let available: Bool
    public let running: Bool?
    public let scriptPresent: Bool?
    public let nodeVersion: String?
    public let version: String?
    public let chatCount: Int?
    public let busyCount: Int?
    public let reason: String?
}

public struct RemoteChatSummary: Codable, Identifiable, Equatable, Sendable {
    /// A list entry has only the prompt header. Answers always use the full snapshot prompt.
    public struct Prompt: Codable, Equatable, Sendable {
        public let id: String
        public let kind: String
        public let title: String
    }

    public let id: String
    public let hostId: String
    public let cwd: String
    public let agent: String
    public let agentSessionId: String?
    public let title: String
    public let createdAt: String?
    public let updatedAt: String?
    public let model: String?
    public let effort: String?
    public let permission: String?
    public let status: String
    public let archived: Bool?
    public let pinned: Bool?
    public let reason: String?
    public let prompt: Prompt?
    public let lastTurn: ChatTurnResultModel?
    public let recovery: ChatRecoveryModel?
    public let preview: String?

    /// Match the bridge's workspace projection. hostId on a direct Core is its wire ID.
    public func asTerminalSession(hostID: String) -> TerminalSession {
        let sessionID = "chat:" + id
        let name = title.isEmpty ? (cwd as NSString).lastPathComponent : title
        let state: String = switch status {
        case "starting", "working": "running"
        case "waiting", "unavailable", "failed": status
        default: lastTurn?.status == "failed" ? "failed" : "done"
        }
        return TerminalSession(
            id: sessionID, hostID: hostID, name: name, kind: .structuredChat, directory: cwd,
            chatID: id, remoteSessionID: sessionID, state: state, agentType: agent,
            agentSessionID: agentSessionId, attentionType: prompt?.kind, pendingTool: prompt?.title,
            preview: preview, lastActivityAt: updatedAt ?? createdAt, title: name
        )
    }
}

public typealias RemoteChatQueuedMessage = ChatQueuedMessageModel

public struct RemoteChatModelOption: Codable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let group: String?
    public let supportedEfforts: [String]?
    public let variants: [String: String]?

    public init(id: String, label: String, group: String? = nil, supportedEfforts: [String]? = nil,
                variants: [String: String]? = nil) {
        self.id = id
        self.label = label
        self.group = group
        self.supportedEfforts = supportedEfforts
        self.variants = variants
    }
}

public struct RemoteChatLiveOptions: Codable, Equatable, Sendable {
    public let models: [RemoteChatModelOption]?
    public let efforts: [String]?
    public let modelConfigId: String?
    public let effortConfigId: String?
}

public struct RemoteChatSnapshotPayload: Codable, Equatable, Sendable {
    public struct OptionState: Codable, Equatable, Sendable {
        public let model: String?
        public let effort: String?
    }

    public struct ContextUsage: Codable, Equatable, Sendable {
        public let usedTokens: Int
        public let maxTokens: Int?
        public let inputTokens: Int?
        public let outputTokens: Int?
        public let cachedInputTokens: Int?
        public let reasoningTokens: Int?
    }

    public let agent: String
    public let model: String?
    public let effort: String?
    public let permission: String?
    public let permissionPendingRestart: Bool?
    public let liveOptions: RemoteChatLiveOptions?
    public let optionState: OptionState?
    public let plan: [ChatPlanStepModel]?
    public let contextUsage: ContextUsage?
    public let stopReason: String?
    public let status: String
    public let reason: String?
    public let cannotSend: String?
    public let resumable: Bool?
    public let recovery: ChatRecoveryModel?
    public let lastTurn: ChatTurnResultModel?
    public let activeTurn: ChatActiveTurnModel?
    public let events: [DailyChatEvent]
    public let hasEarlier: Bool
    public let prompt: DailyChatPrompt?
    public let pendingPromptCount: Int?
    public let queuedMessages: [RemoteChatQueuedMessage]?
    public let queuePaused: Bool?
    public let queuePauseReason: String?
}

public struct RemoteChatSnapshotResponse: Codable, Equatable, Sendable {
    public let unchanged: Bool?
    public let chatId: String
    public let version: Int
    public let chat: RemoteChatSummary?
    public let snapshot: RemoteChatSnapshotPayload?
}

public struct RemoteChatCreateResponse: Codable, Equatable, Sendable {
    public let chat: RemoteChatSummary
    public let sendError: String?
    public let deliveryPending: Bool?
}

public struct RemoteChatAgentOption: Codable, Equatable, Sendable {
    public let id: String
    public let available: Bool
    public let label: String
    public let defaultModel: String?
    public let models: [RemoteChatModelOption]?
}

public struct RemoteChatModelsResponse: Codable, Equatable, Sendable {
    public let agents: [RemoteChatAgentOption]
    public var discoveryPending: Bool?
}

extension WorkspaceStore {
    public func readRemoteChatModelSnapshots(targetHostID: String, refresh: Bool,
                                             receive: (RemoteChatModelsResponse) -> Void) async throws {
        guard let owner = client(forHostID: targetHostID) else { throw WorkspaceError.offlineHost }
        try await readModelSnapshots { first in
            guard client(forHostID: targetHostID) === owner else { return false }
            let value = try await command("remote-chat:models", input: ["refresh": .bool(first && refresh)],
                                          targetHostID: targetHostID, as: RemoteChatModelsResponse.self)
            guard !Task.isCancelled else { return false }
            receive(value)
            return value.discoveryPending == true
        }
    }
}

extension MacPushEvent {
    var isRemoteChatEvent: Bool {
        type == "remote-chat" || type == "structured-chat" || type == "chat" ||
            type.hasPrefix("remote-chat:") || type.hasPrefix("chat.")
    }
}

extension WorkspaceSnapshot {
    /// Fold transcript aliases before the federation builder assigns canonical IDs
    /// and resolves task links. Two hosts can legitimately have the same native ID.
    func projectingStructuredChats() -> Self {
        guard sessions.contains(where: \.isStructuredChat) else { return self }
        var result = self
        var chats: [String: TerminalSession] = [:]
        var conversations: [String: [String: String]] = [:]
        for var session in sessions where session.isStructuredChat {
            session.kind = .structuredChat
            session.chatID = session.resolvedChatID
            if let existing = chats[session.id], (existing.activityDate ?? .distantPast) > (session.activityDate ?? .distantPast) {
                continue
            }
            chats[session.id] = session
        }
        for chat in chats.values {
            guard let key = chat.conversationKey else { continue }
            if let id = conversations[chat.hostID]?[key], let previous = chats[id],
               (previous.activityDate ?? .distantPast, previous.id) >= (chat.activityDate ?? .distantPast, chat.id) { continue }
            conversations[chat.hostID, default: [:]][key] = chat.id
        }

        var seen = Set<String>()
        var aliases: [String: String] = [:]
        result.sessions = sessions.compactMap { row in
            let session = chats[row.id] ?? row
            if let key = session.conversationKey, let id = conversations[session.hostID]?[key], id != session.id {
                aliases[session.id] = id
                return nil
            }
            guard seen.insert(session.id).inserted else { return nil }
            return session
        }
        if !aliases.isEmpty {
            for index in result.tasks.indices {
                if let id = tasks[index].sessionID, let chatID = aliases[id] {
                    result.tasks[index].sessionID = chatID
                }
                if let ids = tasks[index].sessionIds {
                    var unique = Set<String>()
                    result.tasks[index].sessionIds = ids.map { aliases[$0] ?? $0 }.filter { unique.insert($0).inserted }
                }
            }
        }
        return result
    }
}
