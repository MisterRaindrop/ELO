import Foundation

/// Local addressing only. No token or new fields are sent to the bridge.
public struct ConversationScope: Hashable, Codable, Sendable {
    public let pairingKey: String
    public let hostID: String
    public let sessionID: String
    /// A live log checksum, required for delivery but not a durable address.
    public let transcriptIdentity: String?
    public let agentSessionID: String?

    public init(pairingKey: String, hostID: String, sessionID: String, transcriptIdentity: String? = nil,
                agentSessionID: String? = nil) {
        self.pairingKey = pairingKey
        self.hostID = hostID
        self.sessionID = sessionID
        self.agentSessionID = agentSessionID?.isEmpty == false ? agentSessionID : nil
        self.transcriptIdentity = transcriptIdentity?.isEmpty == false ? transcriptIdentity : nil
    }

    /// Lengths prevent collisions even if a remote identifier contains separators.
    public var storageKey: String {
        let prefix = agentSessionID == nil ? "scope-v1/" : "scope-v2/"
        return prefix + address + Self.component(agentSessionID ?? transcriptIdentity ?? "")
    }

    private static func component(_ value: String) -> String { "\(value.utf8.count):\(value)" }
    private var address: String { [pairingKey, hostID, sessionID].map(Self.component).joined() }

    public func matchesLegacyStorageKey(_ key: String) -> Bool {
        let prefix = "scope-v1/" + address
        guard key.hasPrefix(prefix) else { return false }
        let suffix = key.dropFirst(prefix.count)
        guard let colon = suffix.firstIndex(of: ":") else { return false }
        return Int(suffix[..<colon]) == suffix[suffix.index(after: colon)...].utf8.count
    }

    /// Never use a canonicalized address to authorize a send.
    public var persistenceScope: Self {
        guard let agentSessionID else { return self }
        return Self(pairingKey: pairingKey, hostID: hostID, sessionID: sessionID, agentSessionID: agentSessionID)
    }

    public var session: Self {
        Self(pairingKey: pairingKey, hostID: hostID, sessionID: sessionID)
    }

    public var isAgent: Bool {
        !pairingKey.isEmpty && !hostID.isEmpty && !sessionID.isEmpty && transcriptIdentity?.isEmpty == false
    }
}

@MainActor public extension WorkspaceStore {
    func conversationScope(_ sessionID: String, transcriptIdentity: String? = nil, agentSessionID: String? = nil) -> ConversationScope? {
        guard let client = client(forSessionID: sessionID), let session = session(sessionID) else { return nil }
        return ConversationScope(pairingKey: client.pairingCacheKey, hostID: session.hostID,
                                 sessionID: sessionID, transcriptIdentity: transcriptIdentity, agentSessionID: agentSessionID)
    }

    /// Daily chats belong to the paired hub, independent of Work's host filter.
    func dailyScope(_ id: String?) -> ConversationScope {
        ConversationScope(pairingKey: macClient?.pairingCacheKey ?? "local",
                          hostID: "daily", sessionID: id.map { "chat/\($0)" } ?? "new")
    }
}
