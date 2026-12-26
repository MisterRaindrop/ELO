import Foundation

/// Local addressing only. No token or new fields are sent to the bridge.
public struct ConversationScope: Hashable, Codable, Sendable {
    public let pairingKey: String
    public let hostID: String
    public let sessionID: String
    public let transcriptIdentity: String?

    public init(pairingKey: String, hostID: String, sessionID: String, transcriptIdentity: String? = nil) {
        self.pairingKey = pairingKey
        self.hostID = hostID
        self.sessionID = sessionID
        self.transcriptIdentity = transcriptIdentity?.isEmpty == false ? transcriptIdentity : nil
    }

    /// Lengths prevent collisions even if a remote identifier contains separators.
    public var storageKey: String {
        "scope-v1/" + [pairingKey, hostID, sessionID, transcriptIdentity ?? ""]
            .map { "\($0.utf8.count):\($0)" }.joined()
    }

    public var session: Self {
        Self(pairingKey: pairingKey, hostID: hostID, sessionID: sessionID)
    }

    public var isAgent: Bool {
        !pairingKey.isEmpty && !hostID.isEmpty && !sessionID.isEmpty && transcriptIdentity?.isEmpty == false
    }
}

@MainActor public extension WorkspaceStore {
    func conversationScope(_ sessionID: String, transcriptIdentity: String? = nil) -> ConversationScope? {
        guard let client = macClient, let session = session(sessionID) else { return nil }
        return ConversationScope(pairingKey: client.pairingCacheKey, hostID: session.hostID,
                                 sessionID: sessionID, transcriptIdentity: transcriptIdentity)
    }

    /// Daily chats belong to the paired hub, independent of Work's host filter.
    func dailyScope(_ id: String?) -> ConversationScope {
        ConversationScope(pairingKey: macClient?.pairingCacheKey ?? "local",
                          hostID: "daily", sessionID: id.map { "chat/\($0)" } ?? "new")
    }
}
