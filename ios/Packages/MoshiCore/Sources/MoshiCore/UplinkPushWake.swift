import Foundation

public enum UplinkPushEnvironment: String, Codable, Sendable {
    case production, sandbox
}

public enum UplinkPushWakeEvent: String, Codable, Equatable, Sendable {
    case approvalNeeded = "approval_needed"
    case agentCompleted = "agent_completed"
    case agentError = "agent_error"
}

/// A wake is only a routing hint. Session content comes from the authenticated node.
public struct UplinkPushWakePayload: Equatable, Sendable {
    public let spaceID: String
    public let hostID: String
    public let event: UplinkPushWakeEvent

    public init?(userInfo: [AnyHashable: Any]) {
        guard let wake = userInfo["elo_uplink"] as? [String: Any],
              let spaceID = wake["space_id"] as? String, NoiseIK.validID(spaceID),
              let hostID = wake["host_id"] as? String, NoiseIK.validID(hostID),
              let rawEvent = wake["event"] as? String, let event = UplinkPushWakeEvent(rawValue: rawEvent) else {
            return nil
        }
        self.spaceID = spaceID
        self.hostID = hostID
        self.event = event
    }
}

public struct UplinkPushClient: Sendable {
    private let request: UplinkHTTP.Request

    public init() { request = UplinkHTTP.send }

    init(request: @escaping UplinkHTTP.Request) { self.request = request }

    public func registerPushToken(_ deviceTokenHex: String, topic: String, environment: UplinkPushEnvironment,
                                  for account: SpaceAccount) async throws {
        guard deviceTokenHex.wholeMatch(of: /[0-9a-f]{64,256}/) != nil else { throw UplinkSpaceError.invalidPushToken }
        guard (1...256).contains(topic.count) else { throw UplinkSpaceError.invalidPushTopic }
        let body = try JSONEncoder().encode([
            "device_token": deviceTokenHex, "topic": topic, "environment": environment.rawValue
        ])
        try await send("PUT", body: body, for: account)
    }

    public func unregisterPushToken(for account: SpaceAccount) async throws {
        try await send("DELETE", for: account)
    }

    private func send(_ method: String, body: Data? = nil, for account: SpaceAccount) async throws {
        guard account.relayURL.scheme == "https", RelayEndpointConfig.validAccessToken(account.clientToken) else {
            throw UplinkSpaceError.invalidEnrollment
        }
        var req = URLRequest(url: account.relayURL.appending(path: "/api/v2/clients/self/push-token"), timeoutInterval: 15)
        req.httpMethod = method
        req.setValue("Bearer \(account.clientToken)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }
        let (_, status) = try await request(req, account.fingerprint)
        guard status == 200 || status == 204 else { throw UplinkSpaceError.http(status) }
    }
}
