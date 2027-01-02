import Foundation
import CryptoKit
import Security
import Network

public enum JSONValue: Codable, Hashable, Sendable {
    case object([String: JSONValue]), array([JSONValue]), string(String), number(Double), bool(Bool), null
    public init(from decoder: any Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let item = try? value.decode(Bool.self) { self = .bool(item) }
        else if let item = try? value.decode(Double.self) { self = .number(item) }
        else if let item = try? value.decode(String.self) { self = .string(item) }
        else if let item = try? value.decode([JSONValue].self) { self = .array(item) }
        else { self = .object(try value.decode([String: JSONValue].self)) }
    }
    public func encode(to encoder: any Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .object(let item): try value.encode(item)
        case .array(let item): try value.encode(item)
        case .string(let item): try value.encode(item)
        case .number(let item): try value.encode(item)
        case .bool(let item): try value.encode(item)
        case .null: try value.encodeNil()
        }
    }
    public subscript(_ key: String) -> JSONValue { if case .object(let value) = self { value[key] ?? .null } else { .null } }
    public var string: String? { if case .string(let value) = self { value } else { nil } }
    public var array: [JSONValue] { if case .array(let value) = self { value } else { [] } }
    public var bool: Bool { if case .bool(let value) = self { value } else { false } }
    public var number: Double? { if case .number(let value) = self { value } else { nil } }
}
extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral, ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral, ExpressibleByNilLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(Dictionary(uniqueKeysWithValues: elements)) }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    public init(nilLiteral: ()) { self = .null }
}

public struct RelayEndpointConfig: Codable, Equatable, Sendable {
    public let serverID: String
    public let macPublicKey: String
    public let relayURL: URL
    public let relayFingerprint: String?
    public let relayAccessToken: String

    public init(serverID: String, macPublicKey: String, relayURL: URL, relayFingerprint: String?, relayAccessToken: String) {
        self.serverID = serverID
        self.macPublicKey = macPublicKey
        self.relayURL = relayURL
        self.relayFingerprint = relayFingerprint
        self.relayAccessToken = relayAccessToken
    }

    static func publicKey(_ encoded: String) -> Data? {
        guard encoded.utf8.count == 43, encoded.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil,
              let key = Data(base64Encoded: encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="),
              key.count == 32, NoiseNK.isUsablePublicKey(key) else { return nil }
        return key
    }

    static func validAccessToken(_ token: String) -> Bool {
        (1...512).contains(token.utf8.count) && token.utf8.allSatisfy { (33...126).contains($0) }
    }

    func validate() throws -> Data {
        guard serverID.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil,
              let key = Self.publicKey(macPublicKey), Self.validAccessToken(relayAccessToken),
              let parts = URLComponents(url: relayURL, resolvingAgainstBaseURL: false),
              parts.scheme == "wss", let host = parts.host, !host.isEmpty, !host.contains(where: \.isWhitespace),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              (1...65535).contains(parts.port ?? 443) else { throw MacError.invalidInvitation }
        if let relayFingerprint {
            guard PinnedHTTPTransport.validFingerprint(relayFingerprint) else {
                throw MacError.invalidInvitation
            }
        } else if IPv4Address(host) != nil || host.contains(":") {
            throw MacError.invalidInvitation
        }
        return key
    }
}

public struct PairingInvitation: Equatable, Sendable {
    public let baseURL: URL
    public let fingerprint: String
    public let code: String
    public let relay: RelayEndpointConfig?
    public init(_ text: String) throws {
        guard let parts = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), parts.scheme == "moshi", parts.host == "pair" else { throw MacError.invalidInvitation }
        let items = parts.queryItems ?? []
        func item(_ name: String) -> String? { let matches = items.filter { $0.name == name }; return matches.count == 1 ? matches.first?.value : nil }
        if items.contains(where: { $0.name == "v" && $0.value == "2" }) {
            guard Set(items.map(\.name)).count == items.count,
                  let serverID = item("id"), let publicKey = item("pk"),
                  let relayText = item("relay"), let relayURL = URL(string: relayText), relayText.utf8.count <= 2048,
                  let token = item("ra"), !items.contains(where: { $0.name == "rf" && $0.value == nil }),
                  let code = item("code"), code.range(of: "^[A-Za-z0-9_-]{32,100}$", options: .regularExpression) != nil else {
                throw MacError.invalidInvitation
            }
            let relay = RelayEndpointConfig(serverID: serverID, macPublicKey: publicKey, relayURL: relayURL,
                                            relayFingerprint: item("rf"), relayAccessToken: token)
            let key = try relay.validate()
            self.baseURL = URL(string: "https://moshi.local")!
            self.fingerprint = SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined()
            self.code = code
            self.relay = relay
            return
        }
        guard let urlText = item("url"), let url = URL(string: urlText), url.scheme == "https", let host = url.host,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/",
              let fingerprint = item("fingerprint"), PinnedHTTPTransport.validFingerprint(fingerprint),
              let code = item("code"), code.range(of: "^[A-Za-z0-9_-]{32,100}$", options: .regularExpression) != nil else { throw MacError.invalidInvitation }
        let partsOfHost = host.split(separator: ".", omittingEmptySubsequences: false)
        let octets = partsOfHost.compactMap { Int($0) }
        let tailnet = partsOfHost.count == 4 && octets.count == 4 && octets[0] == 100 && (64...127).contains(octets[1]) && octets.allSatisfy { (0...255).contains($0) }
        guard tailnet || host.hasSuffix(".ts.net") || host == "127.0.0.1" else { throw MacError.invalidInvitation }
        self.baseURL = url; self.fingerprint = fingerprint; self.code = code
        self.relay = nil
    }
}
public enum MacError: LocalizedError, Equatable {
    case invalidInvitation, server(String), disconnected, protocolMismatch, invalidResponse, keychain(Int32)
    case http(statusCode: Int, code: String?, message: String)

    public var statusCode: Int? {
        if case .http(let status, _, _) = self { return status }
        return nil
    }
    public var code: String? {
        if case .http(_, let code, _) = self { return code }
        return nil
    }
    public var errorDescription: String? {
        switch self {
        case .invalidInvitation: "配对信息不完整。请在 Mac 端 ELO 的“手机连接”菜单复制新的配对信息。"
        case .server(let message), .http(_, _, let message): message
        case .disconnected: "尚未连接 Mac，请先配对。"
        case .protocolMismatch: "两端版本不兼容，请更新 ELO 和 iOS 应用。"
        case .invalidResponse: "Mac 返回的数据无法读取，请更新两端应用。"
        case .keychain: "无法保存设备授权，请解锁手机后重试。"
        }
    }
}
public struct PairedMac: Codable, Equatable, Sendable {
    public let baseURL: URL
    public let fingerprint: String
    public let token: String
    public let name: String
    public let deviceID: String
    public var relay: RelayEndpointConfig? = nil

    public var pairingCacheKey: String {
        let identity = "\(fingerprint.utf8.count):\(fingerprint)\(deviceID)"
        return SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    public init(baseURL: URL, fingerprint: String, token: String, name: String, deviceID: String, relay: RelayEndpointConfig? = nil) {
        self.baseURL = baseURL
        self.fingerprint = fingerprint
        self.token = token
        self.name = name
        self.deviceID = deviceID
        self.relay = relay
    }
}
/// Both pairings use generic-password records, but only the Uplink catalog
/// may be read in the background after the first unlock.
enum PairingKeychainItem {
    case mac, catalog

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: self == .mac ? "com.misterraindrop.moshi.ios.mac" : "com.misterraindrop.moshi.ios.uplink",
         kSecAttrAccount as String: self == .mac ? "paired-mac" : "node-catalog"]
    }

    func read(copy: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = SecItemCopyMatching) throws -> Data? {
        var lookup = query
        lookup[kSecReturnData as String] = true
        var data: CFTypeRef?
        let status = copy(lookup as CFDictionary, &data)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = data as? Data else { throw MacError.keychain(status) }
        return data
    }

    func write(_ data: Data, update: (CFDictionary, CFDictionary) -> OSStatus = SecItemUpdate,
               add: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = SecItemAdd) throws {
        var values: [String: Any] = [kSecValueData as String: data]
        // Leave an existing Mac credential's access control intact on updates.
        if self == .catalog { values[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly }
        var status = update(query as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            if self == .mac { values[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly }
            status = add(query.merging(values) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw MacError.keychain(status) }
    }

    func remove() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw MacError.keychain(status) }
    }
}

public actor MacCredentials {
    public static let shared = MacCredentials()

    // The catalog reads this on its own actor while resolving a selection.
    static func readMac() throws -> PairedMac? {
        try PairingKeychainItem.mac.read().map { try JSONDecoder().decode(PairedMac.self, from: $0) }
    }
    public func load() throws -> PairedMac? { try Self.readMac() }
    public func save(_ value: PairedMac) throws {
        try PairingKeychainItem.mac.write(JSONEncoder().encode(value))
    }
    public func remove() throws { try PairingKeychainItem.mac.remove() }
}

public struct MacWorkspaceStamp: Decodable, Equatable, Sendable {
    public let instanceID: String
    public let revision: UInt64
}

private func decodeMinimumProtocol(from decoder: any Decoder) throws -> Int? {
    enum Keys: String, CodingKey { case minCompatibleProtocol, minCompatibleVersion }
    let fields = try decoder.container(keyedBy: Keys.self)
    return try fields.decodeIfPresent(Int.self, forKey: .minCompatibleProtocol)
        ?? fields.decodeIfPresent(Int.self, forKey: .minCompatibleVersion)
}

public struct MacSnapshotResponse: Decodable, Sendable {
    public internal(set) var workspace: WorkspaceSnapshot
    public let name: String
    public let version: String
    public let `protocol`: Int
    public let capabilities: [String]
    public var minCompatibleVersion: Int? = nil
    public var sync: MacWorkspaceStamp? = nil
    public let directEndpoints: [DirectEndpoint]?

    public init(
        workspace: WorkspaceSnapshot, name: String, version: String, protocol: Int, capabilities: [String],
        sync: MacWorkspaceStamp? = nil, directEndpoints: [DirectEndpoint]? = nil
    ) {
        self.workspace = workspace
        self.name = name
        self.version = version
        self.protocol = `protocol`
        self.capabilities = capabilities
        self.sync = sync
        self.directEndpoints = directEndpoints
    }

    private enum CodingKeys: String, CodingKey {
        case workspace, name, version, `protocol`, capabilities, sync, directEndpoints
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            workspace: try fields.decode(WorkspaceSnapshot.self, forKey: .workspace),
            name: try fields.decode(String.self, forKey: .name),
            version: try fields.decode(String.self, forKey: .version),
            protocol: try fields.decode(Int.self, forKey: .protocol),
            capabilities: try fields.decode([String].self, forKey: .capabilities),
            sync: try fields.decodeIfPresent(MacWorkspaceStamp.self, forKey: .sync),
            directEndpoints: try fields.decodeIfPresent([DirectEndpoint].self, forKey: .directEndpoints)
        )
        minCompatibleVersion = try decodeMinimumProtocol(from: decoder)
    }
}

public struct ServerInfo: Decodable, Equatable, Sendable {
    public let chatHost: RemoteChatHostHealth?
}

public struct MacPushEvent: Decodable, Equatable, Sendable {
    public let type: String
    public let chatId: String?
    public let revision: Int?
    public let ts: Double?
}

public enum MacSnapshotFetchResult: Sendable {
    case unchanged
    case updated(MacSnapshotResponse, etag: String?)
}

public typealias WorkspaceSync = MacWorkspaceStamp

protocol WorkspaceCommandResponse {
    var workspace: WorkspaceSnapshot { get }
    var sync: WorkspaceSync? { get }
}

public struct MacCommandResponse: Decodable, Sendable, WorkspaceCommandResponse {
    public let result: JSONValue
    public let workspace: WorkspaceSnapshot
    public var sync: MacWorkspaceStamp? = nil
}

public struct MacTypedCommandResponse<Result: Decodable & Sendable>: Decodable, Sendable, WorkspaceCommandResponse {
    public let result: Result
    public let workspace: WorkspaceSnapshot
    public let sync: WorkspaceSync?
}
public struct TerminalOpened: Decodable, Sendable {
    public let connectionId: String
    public let transport: String
    public var initialOutput: TerminalOutput?
    public var attachmentId: String?
    public var generation: String?
    public var resumed: Bool

    public init(
        connectionId: String,
        transport: String,
        initialOutput: TerminalOutput? = nil,
        attachmentId: String? = nil,
        generation: String? = nil,
        resumed: Bool = false
    ) {
        self.connectionId = connectionId
        self.transport = transport
        self.initialOutput = initialOutput
        self.attachmentId = attachmentId
        self.generation = generation
        self.resumed = resumed
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            connectionId: try fields.decode(String.self, forKey: .connectionId),
            transport: try fields.decode(String.self, forKey: .transport),
            initialOutput: try fields.decodeIfPresent(TerminalOutput.self, forKey: .initialOutput),
            attachmentId: try fields.decodeIfPresent(String.self, forKey: .attachmentId),
            generation: try fields.decodeIfPresent(String.self, forKey: .generation),
            resumed: try fields.decodeIfPresent(Bool.self, forKey: .resumed) ?? false
        )
    }

    private enum CodingKeys: String, CodingKey { case connectionId, transport, initialOutput, attachmentId, generation, resumed }
}
public struct TerminalOutput: Decodable, Sendable {
    public let cursor: Int
    public let data: String
    public let exitCode: Int?
    public let reset: Bool
    public let truncated: Bool

    public init(cursor: Int, data: String, exitCode: Int? = nil, reset: Bool = false, truncated: Bool = false) {
        self.cursor = cursor
        self.data = data
        self.exitCode = exitCode
        self.reset = reset
        self.truncated = truncated
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(cursor: try fields.decode(Int.self, forKey: .cursor), data: try fields.decode(String.self, forKey: .data),
                  exitCode: try fields.decodeIfPresent(Int.self, forKey: .exitCode),
                  reset: try fields.decodeIfPresent(Bool.self, forKey: .reset) ?? false,
                  truncated: try fields.decodeIfPresent(Bool.self, forKey: .truncated) ?? false)
    }

    private enum CodingKeys: String, CodingKey { case cursor, data, exitCode, reset, truncated }
}

public enum TerminalConnectionState: Equatable, Sendable {
    case connecting
    case connected(transport: String)
    case resyncing
    case reconnecting(delaySeconds: Int)
    case failed(String)
    case exited(Int)
}
public enum MobileFeature: String, Sendable {
    case notificationStatus = "/v1/notifications/status"
    case notificationRegister = "/v1/notifications/register"
    case notificationRemove = "/v1/notifications/remove"
    case previewOpen = "/v1/preview/open"
    case previewConnect = "/v1/preview/connect"
    case previewWrite = "/v1/preview/write"
    case previewPoll = "/v1/preview/poll"
    case previewClose = "/v1/preview/close"
    case previewKeepalive = "/v1/preview/keepalive"
    case simulatorList = "/v1/simulator/list"
    case simulatorOpen = "/v1/simulator/open"
    case simulatorKeepalive = "/v1/simulator/keepalive"
    case simulatorClose = "/v1/simulator/close"
    case simulatorInput = "/v1/simulator/input"
    case simulatorInspect = "/v1/simulator/inspect"
}

public final class MacClient: Sendable {
    public let credentials: PairedMac
    public let pairingCacheKey: String
    private let session: PinnedHTTPTransport
    private let requestTimeout: TimeInterval
    private let dualPath: DualPathController?
    let initialRouteStatus: TransportRouteStatus

    // Mirrors mobileReadCommands in the Mac protocol. Other command retries
    // keep their existing requestId receipt semantics.
    private static let readCommands: Set<String> = [
        "cloud-projects:list",
        "mobile:server-info", "remote-chat:list", "remote-chat:models", "remote-chat:snapshot",
        "daily-chat:list", "daily-chat:models", "daily-chat:snapshot", "daily-chat:promote-preview",
        "mobile:usage", "mobile:usage-stats", "mobile:inbox", "mobile:autopilot-summary", "mobile:session-chat", "mobile:session-chat-prompt", "mobile:session-approval", "mobile:agent-history",
        "mobile:activity-preview", "mobile:ai-settings-get", "mobile:plugin-model-catalog",
        "mobile:agent-defaults-get", "mobile:worktree-cleanup-scan", "mobile:notification-prefs-get",
        "mobile:bot-control-get", "mobile:git-defaults-get", "mobile:knowledge-status",
        "mobile:knowledge-pending", "mobile:knowledge-search", "mobile:knowledge-entry", "mobile:knowledge-list", "mobile:plugins-list",
        "mobile:session-image-thumb", "mobile:checkpoint-list",
        "mobile:global-search", "mobile:thread-summary", "mobile:project-scripts",
        "mobile:tracker-sources", "mobile:tracker-items",
        "mobile:artifacts-list", "mobile:notes-list", "mobile:cli-status", "mobile:env-doctor",
        "mobile:secret-requests", "mobile:pr-watch-list", "mobile:pr-mr-list", "mobile:runtime-controls-get",
        "mobile:bot-snapshot", "mobile:bot-messages", "mobile:bot-image", "mobile:bot-model-options",
        "mobile:bot-threads", "mobile:bot-schedule-list", "mobile:bot-needs-you", "mobile:bot-items",
        "mobile:bot-item", "mobile:bot-repo-rules", "mobile:bot-soul", "mobile:bot-memory",
        "mobile:bot-memory-history", "mobile:bot-journal", "mobile:bot-skills", "mobile:bot-skill",
        "mobile:bot-group-approvals", "mobile:bot-connectors", "mobile:bot-webhook-calls", "mobile:bot-access-requests",
        "mobile:bot-chat-connectors", "mobile:bot-chat-tree", "mobile:bot-activity", "mobile:bot-up-next",
        "mobile:bot-sharing", "mobile:bot-computer", "mobile:task-read", "mobile:project-directories",
        "mobile:voice-library", "mobile:voice-runtime-status", "mobile:discussion-queue", "mobile:discussion-options",
        "mobile:discussion-status", "mobile:approvals", "tmux:list", "tmux:capture-history",
        "remote-directory:list", "remote-file:read", "remote-git:inspect", "remote-git-diff:read",
        "remote-git-commit:read", "remote-git:branches", "remote-git:pr-list", "remote-files:search",
        "remote-git:worktrees", "remote-git:issues", "remote-git:pr-comments",
        "remote-mcp:list", "mobile:mcp-list", "remote-preview:ports", "mobile:diagnostics", "mobile:uplink-space-status",
        "voice:list", "voice:config", "voice:codex-models",
    ]
    public convenience init(credentials: PairedMac, requestTimeout: TimeInterval = 30) {
        var transport = PinnedHTTPTransport(origin: credentials.baseURL, fingerprint: credentials.fingerprint)
        if let relay = credentials.relay {
            transport.relay = RelaySessionManager(endpoint: relay, deviceID: credentials.deviceID, pool: transport.pool)
        }
        self.init(credentials: credentials, requestTimeout: requestTimeout, transport: transport)
    }
    init(
        credentials: PairedMac, requestTimeout: TimeInterval = 30, transport: PinnedHTTPTransport,
        dualPath: DualPathController? = nil
    ) {
        self.credentials = credentials
        self.pairingCacheKey = credentials.pairingCacheKey
        self.requestTimeout = requestTimeout
        session = transport
        initialRouteStatus = transport.relay?.isUplink == true ? .init(kind: .relay) : TransportRouteStatus(credentials: credentials)
        self.dualPath = credentials.relay == nil ? nil : (dualPath ?? DualPathController())
    }

    public var routeStatus: TransportRouteStatus {
        get async { await dualPath?.routeStatus ?? initialRouteStatus }
    }

    public func routeStatusUpdates() async -> AsyncStream<TransportRouteStatus> {
        if let dualPath { return await dualPath.routeStatusUpdates() }
        return AsyncStream { continuation in
            continuation.yield(initialRouteStatus)
            continuation.finish()
        }
    }

    public func updateDirectEndpoints(_ endpoints: [DirectEndpoint]) async {
        await dualPath?.updateCandidates(endpoints)
    }

    public func setPreferredRoute(_ route: PreferredConnectionRoute) async {
        await dualPath?.setPreferredRoute(route)
    }

    public func probeDirectNow() async {
        await dualPath?.probeNow()
    }

    public func uplinkSpaceStatus() async throws -> MacUplinkSpaceStatus {
        try await command("mobile:uplink-space-status", as: MacUplinkSpaceStatus.self).result
    }

    public func requestUplinkSpacePairing(deviceName: String) async throws -> MacUplinkSpacePairing {
        try await command("mobile:uplink-space-pair", input: ["deviceName": .string(deviceName)],
                          as: MacUplinkSpacePairing.self).result
    }

    public func pollUplinkSpacePairing(sessionID: String) async throws -> MacUplinkSpacePollResult {
        try await command("mobile:uplink-space-poll", input: ["sessionId": .string(sessionID)],
                          as: MacUplinkSpacePollResult.self).result
    }

    public var isUplink: Bool { session.relay?.isUplink == true }

    /// Stable catalog identifier (`mac/<key>` or `uplink/<spaceID>/<hostID>`) for per-node preferences.
    public var pairedNodeID: String {
        if !isUplink { return PairedNode(mac: credentials).id }
        let parts = credentials.deviceID.split(separator: "/", omittingEmptySubsequences: false)
        if parts.count >= 3, parts[0] == "uplink" {
            return parts.prefix(3).joined(separator: "/")
        }
        return credentials.deviceID
    }

    public func resumeForeground() async throws {
        if isUplink { try await session.relay?.resumeForeground() }
        else { await probeDirectNow() }
    }

    public func protocolCompatibility() async throws -> ProtocolVersionGate {
        struct Health: Decodable {
            let version, minimum: Int?

            init(from decoder: any Decoder) throws {
                enum Keys: String, CodingKey { case protocolVersion, `protocol` }
                let fields = try decoder.container(keyedBy: Keys.self)
                version = try fields.decodeIfPresent(Int.self, forKey: .protocolVersion)
                    ?? fields.decodeIfPresent(Int.self, forKey: .protocol)
                minimum = try decodeMinimumProtocol(from: decoder)
            }
        }
        let health: Health = try await request("/v1/health", replaySafe: true)
        guard let remote = health.version else { throw MacError.invalidResponse }
        return .evaluate(localProtocolVersion: 1, remoteProtocolVersion: remote,
                         remoteMinCompatibleVersion: health.minimum ?? remote)
    }
    public static func pair(_ invitation: PairingInvitation, deviceName: String) async throws -> MacClient {
        try await pair(invitation, deviceName: deviceName) { MacClient(credentials: $0) }
    }

    static func pair(_ invitation: PairingInvitation, deviceName: String,
                     makeClient: (PairedMac) -> MacClient) async throws -> MacClient {
        let provisional = PairedMac(baseURL: invitation.baseURL, fingerprint: invitation.fingerprint, token: "", name: "", deviceID: "", relay: invitation.relay)
        let client = makeClient(provisional)
        struct Result: Decodable, Sendable {
            let token: String
            let name: String
            let deviceId: String
            let `protocol`: Int
            let relayAccessToken: String?
            let macFingerprint: String?
        }
        let response: Result = try await client.request("/v1/pair", body: ["code": .string(invitation.code), "name": .string(deviceName)])
        guard response.protocol == 1 else { throw MacError.protocolMismatch }
        var relay: RelayEndpointConfig?
        if let endpoint = invitation.relay {
            guard let access = response.relayAccessToken, RelayEndpointConfig.validAccessToken(access),
                  access != endpoint.relayAccessToken, response.macFingerprint == invitation.fingerprint else { throw MacError.invalidResponse }
            relay = RelayEndpointConfig(serverID: endpoint.serverID, macPublicKey: endpoint.macPublicKey, relayURL: endpoint.relayURL,
                                        relayFingerprint: endpoint.relayFingerprint, relayAccessToken: access)
        }
        return MacClient(credentials: PairedMac(baseURL: invitation.baseURL, fingerprint: invitation.fingerprint,
                                                token: response.token, name: response.name, deviceID: response.deviceId, relay: relay))
    }

    private func validateProtocol(_ snapshot: MacSnapshotResponse) throws {
        if isUplink {
            let gate = ProtocolVersionGate.evaluate(localProtocolVersion: 1, remoteProtocolVersion: snapshot.protocol,
                                                    remoteMinCompatibleVersion: snapshot.minCompatibleVersion ?? snapshot.protocol)
            if gate != .compatible { throw gate }
        } else if snapshot.protocol != 1 {
            throw MacError.protocolMismatch
        }
    }

    public func snapshot() async throws -> MacSnapshotResponse {
        let result: MacSnapshotResponse = try await request("/v1/snapshot", replaySafe: true)
        try validateProtocol(result)
        return result
    }
    public func snapshotIfModified(etag: String?) async throws -> MacSnapshotFetchResult {
        let (data, response) = try await requestData("/v1/snapshot", body: nil, replaySafe: true,
                                                     ifNoneMatch: etag, acceptsNotModified: true)
        if response.statusCode == 304 { return .unchanged }
        guard response.statusCode == 200 else { throw MacError.invalidResponse }
        let result = try Self.decodeResponse(MacSnapshotResponse.self, from: data)
        try validateProtocol(result)
        return .updated(result, etag: response.value(forHTTPHeaderField: "ETag"))
    }
    public func mobileFeature(_ feature: MobileFeature, input: JSONValue = [:]) async throws -> JSONValue {
        let replaySafe: Bool = switch feature {
        case .previewOpen, .previewConnect, .simulatorOpen, .simulatorInput:
            input["requestId"].string?.isEmpty == false
        case .previewWrite, .previewPoll, .previewKeepalive, .previewClose,
             .simulatorList, .simulatorKeepalive, .simulatorClose, .simulatorInspect:
            true
        case .notificationStatus, .notificationRegister, .notificationRemove:
            false
        }
        let (data, response) = try await requestData(feature.rawValue, body: input, replaySafe: replaySafe,
                                                        isIdempotentRead: [.simulatorList, .simulatorInspect, .notificationStatus].contains(feature))
        if feature == .simulatorInput, response.statusCode == 204 { return .null }
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }
    public func openSimulatorStream(simulatorID: String, codec: String = "h264",
                                    preservingHTTPStatus: Bool = false) async throws -> PinnedHTTPStream {
        guard !simulatorID.isEmpty, ["h264", "mjpeg"].contains(codec), isUplink || !credentials.token.isEmpty,
              var url = URLComponents(url: credentials.baseURL.appending(path: "/v1/simulator/stream"),
                                      resolvingAgainstBaseURL: false) else { throw MacError.invalidResponse }
        url.queryItems = [URLQueryItem(name: "simulatorID", value: simulatorID), URLQueryItem(name: "codec", value: codec)]
        guard let target = url.url else { throw MacError.invalidResponse }
        var request = URLRequest(url: target, timeoutInterval: requestTimeout)
        authorizeMac(&request)
        do {
            return try await openStream(for: request)
        } catch MacError.http(_, _, let message) where !preservingHTTPStatus {
            // Keep the existing error contract for callers outside the player.
            throw MacError.server(message)
        }
    }

    public func openEventStream() async throws -> AsyncThrowingStream<MacPushEvent, any Error> {
        try await openEventStream(observe: nil)
    }

    func openEventStream(
        observe: (@Sendable (MacPushEvent) async -> Void)?
    ) async throws -> AsyncThrowingStream<MacPushEvent, any Error> {
        guard isUplink || !credentials.token.isEmpty else { throw MacError.disconnected }
        var request = URLRequest(url: credentials.baseURL.appending(path: "/v1/events"), timeoutInterval: requestTimeout)
        authorizeMac(&request)
        request.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
        // The Mac sends a heartbeat every 25 seconds.
        let stream = try await openStream(for: request, readTimeout: 40)
        let mimeType = stream.contentType.split(separator: ";", maxSplits: 1).first?
            .trimmingCharacters(in: .whitespaces).lowercased()
        guard mimeType == "application/x-ndjson" else {
            stream.cancel()
            throw MacError.invalidResponse
        }
        let reader = MacPushEventReader(stream: stream)
        return AsyncThrowingStream(unfolding: {
            guard let event = try await reader.next() else { return nil }
            await observe?(event)
            return event
        })
    }

    private func openStream(for request: URLRequest, readTimeout: TimeInterval? = nil) async throws -> PinnedHTTPStream {
        try await withRoute(for: request, canReplay: true) { transport, request in
            try await transport.openStream(for: request, readTimeout: readTimeout) { [dualPath] error in
                // Once the stream has been delivered, its consumer reconnects
                // from the start using the current route.
                if PinnedHTTPTransport.isNetworkFailure(error) {
                    await dualPath?.demoteDirect(endpoint: transport.origin, transport: transport)
                }
            }
        }
    }
    public func command(_ command: String, input: JSONValue = [:], requestID: String = UUID().uuidString) async throws -> MacCommandResponse {
        try await requestCommand(command, input: input, requestID: requestID)
    }
    public func command<Result: Decodable & Sendable>(
        _ command: String, input: JSONValue = [:], requestID: String = UUID().uuidString,
        as type: Result.Type = Result.self
    ) async throws -> MacTypedCommandResponse<Result> {
        try await requestCommand(command, input: input, requestID: requestID)
    }

    private struct ReadResponse<Result: Decodable & Sendable>: Decodable, Sendable {
        let result: Result
    }

    /// Avoid rebuilding the whole workspace for an unchanged chat poll. Both
    /// transports accept an opt-in envelope and legacy full replies also decode.
    func chatRead<Result: Decodable & Sendable>(
        _ command: String, input: JSONValue, requestID: String, core: Bool, as type: Result.Type
    ) async throws -> Result {
        guard Self.readCommands.contains(command) else { throw MacError.invalidResponse }
        var body: [String: JSONValue] = [
            "command": .string(command), "input": input, "requestId": .string(requestID)
        ]
        if core { body["resultOnly"] = true }
        else { body["responseMode"] = "result-only" }
        let response: ReadResponse<Result> = try await request(
            "/v1/command", body: .object(body), replaySafe: true, isIdempotentRead: true
        )
        return response.result
    }

    /// Sends a raw HTTP request (such as `/v1/guest/...` REST endpoints) through the
    /// paired Mac's pinned TLS / relay transport without auto-throwing on non-2xx statuses.
    public func sendRawRequest(_ request: URLRequest, replaySafe: Bool = false) async throws -> (Data, HTTPURLResponse) {
        var prepared = request
        if prepared.timeoutInterval <= 0 {
            prepared.timeoutInterval = requestTimeout
        }
        if !credentials.token.isEmpty && prepared.value(forHTTPHeaderField: "Authorization") == nil {
            prepared.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization")
        }
        let isRead = (prepared.httpMethod ?? "GET") == "GET"
        let (data, response) = try await withRoute(for: prepared, canReplay: isRead || replaySafe) { transport, routed in
            try await transport.data(for: routed, replaySafe: replaySafe || isRead, isIdempotentRead: isRead)
        }
        guard let http = response as? HTTPURLResponse else { throw MacError.invalidResponse }
        return (data, http)
    }
    private func requestCommand<Response: Decodable & Sendable>(
        _ command: String, input: JSONValue, requestID: String
    ) async throws -> Response {
        // A real assistant turn may wait for tools or human approval for minutes.
        // Keep ordinary reads responsive without timing out an active reply.
        // The Mac runs each requestId once and answers a repeat with the same result.
        let timeout: TimeInterval? = switch command {
        case "mobile:discussion-send", "voice:chat": 900
        case "mobile:session-handoff", "mobile:issue-thread-launch", "mobile:cli-update": 130
        case "mobile:session-start", "remote-git:worktree-create", "remote-chat:create": 130
        // Checks and deletes a whole checkout, after any deletion already running in that repository.
        case "remote-git:worktree-remove": 330
        case "mobile:knowledge-generate-report", "mobile:knowledge-review": 130
        case "mobile:tracker-sources": 35
        case "mobile:tracker-items": 50
        default: nil
        }
        return try await request("/v1/command", body: ["command": .string(command), "input": input, "requestId": .string(requestID)], timeout: timeout, replaySafe: true, isIdempotentRead: Self.readCommands.contains(command))
    }
    // Keep the original signature for callers that use it as a protocol requirement.
    public func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened {
        try await openTerminal(hostID: hostID, sessionID: sessionID, columns: columns, rows: rows, requestID: UUID().uuidString)
    }

    public func openTerminal(
        hostID: String,
        sessionID: String,
        columns: Int,
        rows: Int,
        requestID: String = UUID().uuidString,
        attachmentId: String? = nil,
        lastCursor: Int? = nil,
        generation: String? = nil
    ) async throws -> TerminalOpened {
        // A restored terminal shortcut can point at a projected chat row.
        guard !sessionID.hasPrefix("chat:") else { throw WorkspaceError.invalidSession }
        var body: [String: JSONValue] = [
            "requestId": .string(requestID),
            "hostID": .string(hostID),
            "sessionID": .string(sessionID),
            "columns": .number(Double(columns)),
            "rows": .number(Double(rows)),
            "initialOutput": 1,
        ]
        if let attachmentId { body["attachmentId"] = .string(attachmentId) }
        if let lastCursor { body["lastCursor"] = .number(Double(lastCursor)) }
        if let generation { body["generation"] = .string(generation) }
        return try await request("/v1/terminal/open", body: .object(body), retryOnConnectionReset: true)
    }
    public func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput {
        try await pollTerminal(connectionID, cursor: cursor, immediate: false)
    }

    public func pollTerminal(_ connectionID: String, cursor: Int, immediate: Bool = false) async throws -> TerminalOutput {
        var body: [String: JSONValue] = ["connectionID": .string(connectionID), "cursor": .number(Double(cursor)), "resync": 1]
        if immediate { body["immediate"] = 1 }
        return try await request("/v1/terminal/poll", body: .object(body), replaySafe: true, isIdempotentRead: true)
    }

    public func openTerminalStream(
        _ connectionID: String,
        cursor: Int,
        resync: Bool = true,
        preserveBytes: Bool = false
    ) async throws -> AsyncThrowingStream<TerminalStreamEvent, any Error> {
        guard isUplink || !credentials.token.isEmpty else { throw MacError.disconnected }
        guard !connectionID.isEmpty, cursor >= 0,
              var url = URLComponents(url: credentials.baseURL.appending(path: "/v1/terminal/stream"),
                                      resolvingAgainstBaseURL: false) else { throw MacError.invalidResponse }
        url.queryItems = [
            URLQueryItem(name: "connectionID", value: connectionID),
            URLQueryItem(name: "cursor", value: String(cursor)),
        ]
        if resync { url.queryItems?.append(URLQueryItem(name: "resync", value: "1")) }
        // URLSearchParams on the Mac interprets an unescaped plus as a space.
        url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let target = url.url else { throw MacError.invalidResponse }
        var request = URLRequest(url: target, timeoutInterval: requestTimeout)
        authorizeMac(&request)
        request.setValue("application/octet-stream", forHTTPHeaderField: "Accept")

        // The Mac sends a heartbeat every 20 seconds.
        let stream = try await openStream(for: request, readTimeout: 45)
        let mimeType = stream.contentType.split(separator: ";", maxSplits: 1).first?
            .trimmingCharacters(in: .whitespaces).lowercased()
        guard mimeType == "application/octet-stream" else {
            stream.cancel()
            throw MacError.invalidResponse
        }
        let reader = TerminalStreamReader(stream: stream, preserveBytes: preserveBytes)
        return AsyncThrowingStream(unfolding: { try await reader.next() })
    }

    // Successful terminal mutations return JSON, but the caller needs no
    // fields. Validate the document without materializing a JSONValue tree.
    private struct Acknowledgement: Decodable {
        init(from decoder: any Decoder) throws {}
    }

    public func writeTerminal(_ connectionID: String, data: String) async throws {
        let _: Acknowledgement = try await request("/v1/terminal/write", body: ["requestId": .string(UUID().uuidString), "connectionID": .string(connectionID), "data": .string(data)], replaySafe: true)
    }
    public func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws {
        let _: Acknowledgement = try await request("/v1/terminal/resize", body: ["connectionID": .string(connectionID), "columns": .number(Double(columns)), "rows": .number(Double(rows))], replaySafe: true)
    }
    public func closeTerminal(_ connectionID: String) async {
        let _: Acknowledgement? = try? await request("/v1/terminal/close", body: ["connectionID": .string(connectionID)], replaySafe: true)
    }
    public func uploadFile(_ file: URL, hostID: String, directory: String, remoteName: String? = nil) async throws {
        try Task.checkCancellation()
        let size = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard size.isRegularFile == true, let bytes = size.fileSize, bytes <= 64 * 1024 * 1024 else { throw MacError.server("请选择 64 MB 以内的单个文件。") }
        let name = remoteName ?? file.lastPathComponent
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"), !name.contains("\0")
        else { throw MacError.invalidResponse }
        var request = URLRequest(url: try transferURL("upload", items: ["hostId": hostID, "directory": directory, "name": name]))
        request.httpMethod = "POST"; request.timeoutInterval = 900
        authorizeMac(&request)
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await withRoute(for: request, canReplay: false) { transport, request in
            try await transport.upload(for: request, fromFile: file)
        }
        try Task.checkCancellation()
        try validate(response, data: data)
    }
    public func downloadFile(hostID: String, path: String) async throws -> URL {
        let name = try downloadName(path)
        var request = URLRequest(url: try transferURL("download", items: ["hostId": hostID, "path": path]))
        request.timeoutInterval = 900
        authorizeMac(&request)
        let (file, response) = try await withRoute(for: request, canReplay: true) { transport, request in
            try await transport.download(for: request)
        }
        defer { try? FileManager.default.removeItem(at: file) }
        try validateDownload(response, file: file)
        try Task.checkCancellation()
        let directory = FileManager.default.temporaryDirectory.appending(path: "Moshi-\(UUID().uuidString)")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let destination = directory.appending(path: name)
            try FileManager.default.moveItem(at: file, to: destination)
            return destination
        } catch { try? FileManager.default.removeItem(at: directory); throw error }
    }
    public func uploadFolder(_ directory: URL, hostID: String, destination: String) async throws {
        try Task.checkCancellation()
        let temporary = FileManager.default.temporaryDirectory.appending(path: "Moshi-folder-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: temporary) }
        let bundle = temporary.appending(path: "upload.bundle")
        let preparation = Task.detached { try FolderBundle.pack(directory, to: bundle) }
        try await withTaskCancellationHandler { try await preparation.value } onCancel: { preparation.cancel() }
        try Task.checkCancellation()
        var request = URLRequest(url: try transferURL("upload", items: ["hostId": hostID, "directory": destination, "name": directory.lastPathComponent, "kind": "directory"]))
        request.httpMethod = "POST"; request.timeoutInterval = 900
        authorizeMac(&request)
        request.setValue(FolderBundle.contentType, forHTTPHeaderField: "Content-Type")
        let (data, response) = try await withRoute(for: request, canReplay: false) { transport, request in
            try await transport.upload(for: request, fromFile: bundle)
        }
        try Task.checkCancellation()
        try validate(response, data: data)
    }
    public func downloadFolder(hostID: String, path: String) async throws -> URL {
        let name = try downloadName(path)
        var request = URLRequest(url: try transferURL("download", items: ["hostId": hostID, "path": path, "kind": "directory"]))
        request.timeoutInterval = 900
        authorizeMac(&request)
        let (bundle, response) = try await withRoute(for: request, canReplay: true) { transport, request in
            try await transport.download(for: request)
        }
        defer { try? FileManager.default.removeItem(at: bundle) }
        try validateDownload(response, file: bundle)
        try Task.checkCancellation()
        guard response.mimeType == FolderBundle.contentType else { throw MacError.invalidResponse }
        let temporary = FileManager.default.temporaryDirectory.appending(path: "Moshi-folder-\(UUID().uuidString)")
        let result = temporary.appending(path: name)
        do {
            try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
            let extraction = Task.detached { try FolderBundle.unpack(bundle, to: result) }
            try await withTaskCancellationHandler { try await extraction.value } onCancel: { extraction.cancel() }
            try Task.checkCancellation()
            return result
        } catch { try? FileManager.default.removeItem(at: temporary); throw error }
    }
    private func downloadName(_ path: String) throws -> String {
        let name = URL(fileURLWithPath: path).lastPathComponent
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/") else { throw MacError.invalidResponse }
        return name
    }
    private func validateDownload(_ response: URLResponse, file: URL) throws {
        // Downloads request the complete resource, never a byte range. A 206
        // fragment or a 204 response must not become a successful local file.
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            try validate(response, data: try handle.read(upToCount: 64 * 1024) ?? Data())
            throw MacError.invalidResponse
        }
    }
    private func transferURL(_ action: String, items: [String: String]) throws -> URL {
        guard var parts = URLComponents(url: credentials.baseURL.appending(path: "/v1/files/\(action)"),
                                        resolvingAgainstBaseURL: false) else { throw MacError.invalidResponse }
        parts.queryItems = items.map { URLQueryItem(name: $0.key, value: $0.value) }
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = parts.url else { throw MacError.invalidResponse }
        return url
    }
    private struct ErrorEnvelope: Decodable {
        let error, code: String?
        init(from decoder: any Decoder) throws {
            enum Keys: String, CodingKey { case error, code }
            let fields = try decoder.container(keyedBy: Keys.self)
            error = try? fields.decode(String.self, forKey: .error)
            code = try? fields.decode(String.self, forKey: .code)
        }
    }

    @discardableResult private func validate(_ response: URLResponse, data: Data, includeStatus: Bool = false) throws -> HTTPURLResponse {
        guard let response = response as? HTTPURLResponse else { throw MacError.invalidResponse }
        guard (200..<300).contains(response.statusCode) else {
            let body = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
            let message = body?.error ?? "Mac 请求失败（\(response.statusCode)）"
            let code = body?.code
            if includeStatus || code != nil || response.statusCode == 409 {
                throw MacError.http(statusCode: response.statusCode, code: code, message: message)
            }
            throw MacError.server(message)
        }
        return response
    }
    private func request<T: Decodable & Sendable>(
        _ path: String, body: JSONValue? = nil, timeout: TimeInterval? = nil, replaySafe: Bool = false,
        isIdempotentRead: Bool = false, retryOnConnectionReset: Bool = false
    ) async throws -> T {
        let (data, _) = try await requestData(path, body: body, timeout: timeout, replaySafe: replaySafe,
                                              isIdempotentRead: isIdempotentRead, retryOnConnectionReset: retryOnConnectionReset)
        return try Self.decodeResponse(T.self, from: data)
    }
    private static func decodeResponse<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let decoder = JSONDecoder()
        // Hub snapshots use epoch seconds, while a Core host-task projection uses RFC 3339.
        decoder.dateDecodingStrategy = .custom { decoder in
            let value = try decoder.singleValueContainer()
            if let seconds = try? value.decode(Double.self) { return Date(timeIntervalSince1970: seconds) }
            if let date = mobileISODate(try value.decode(String.self)) { return date }
            throw DecodingError.dataCorruptedError(in: value, debugDescription: "Invalid workspace timestamp")
        }
        return try decoder.decode(type, from: data)
    }
    private func requestData(_ path: String, body: JSONValue?, timeout: TimeInterval? = nil,
                             replaySafe: Bool, isIdempotentRead: Bool = false,
                             retryOnConnectionReset: Bool = false, ifNoneMatch: String? = nil,
                             acceptsNotModified: Bool = false) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: credentials.baseURL.appending(path: path))
        request.timeoutInterval = timeout ?? requestTimeout
        request.httpMethod = body == nil ? "GET" : "POST"
        if !credentials.token.isEmpty { request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization") }
        if let body { request.setValue("application/json", forHTTPHeaderField: "Content-Type"); request.httpBody = try JSONEncoder().encode(body) }
        request.setValue(body?["requestId"].string ?? UUID().uuidString, forHTTPHeaderField: "X-Request-Id")
        if let ifNoneMatch, !ifNoneMatch.isEmpty { request.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match") }
        let canReplay = body == nil || replaySafe || isIdempotentRead || retryOnConnectionReset
        let (data, response) = try await withRoute(for: request, canReplay: canReplay) { transport, request in
            try await transport.data(for: request, replaySafe: replaySafe, isIdempotentRead: isIdempotentRead,
                                     retryOnConnectionReset: retryOnConnectionReset)
        }
        if acceptsNotModified, let response = response as? HTTPURLResponse, response.statusCode == 304 {
            return (data, response)
        }
        let includeStatus = isUplink || path == "/v1/terminal/open" || path == "/v1/terminal/poll" || path.hasPrefix("/v1/simulator/")
        return (data, try validate(response, data: data, includeStatus: includeStatus))
    }

    private func authorizeMac(_ request: inout URLRequest) {
        if !isUplink { request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization") }
    }

    private func withRoute<T: Sendable>(
        for request: URLRequest, canReplay: Bool,
        perform: (PinnedHTTPTransport, URLRequest) async throws -> T
    ) async throws -> T {
        if let dualPath, let (endpoint, transport) = await dualPath.activeDirectTransport(),
           let source = request.url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }),
           var target = URLComponents(url: endpoint.url, resolvingAgainstBaseURL: false) {
            target.percentEncodedPath = source.percentEncodedPath
            target.percentEncodedQuery = source.percentEncodedQuery
            guard let url = target.url else { throw MacError.invalidResponse }
            var directRequest = request
            directRequest.url = url
            do {
                return try await perform(transport, directRequest)
            } catch {
                try Task.checkCancellation()
                if source.path.hasPrefix("/v1/simulator/"), SimulatorRTCError.isTerminal(error) { throw error }
                guard PinnedHTTPTransport.isNetworkFailure(error) else { throw error }
                await dualPath.demoteDirect(endpoint: endpoint.url, transport: transport)
                let phase = (error as? MacTransportError)?.phase
                guard canReplay || phase == .connect || phase == .route else { throw error }
            }
        }
        return try await perform(session, request)
    }
}

/// Pulls frames from the socket only when the consumer is ready for more events.
private actor TerminalStreamReader {
    private let stream: PinnedHTTPStream
    private var decoder: TerminalStreamDecoder
    private var events = [TerminalStreamEvent]().makeIterator()
    private var finished = false

    init(stream: PinnedHTTPStream, preserveBytes: Bool) {
        self.stream = stream
        decoder = TerminalStreamDecoder(preserveBytes: preserveBytes)
    }

    deinit { stream.cancel() }

    func next() async throws -> TerminalStreamEvent? {
        guard !finished else { return nil }
        do {
            return try await withTaskCancellationHandler {
                while true {
                    try Task.checkCancellation()
                    if let event = events.next() { return event }
                    guard let chunk = try await stream.readChunk() else {
                        finished = true
                        stream.cancel()
                        guard !decoder.hasIncompleteFrame else { throw MacError.invalidResponse }
                        return nil
                    }
                    events = try decoder.append(chunk).makeIterator()
                }
            } onCancel: { [stream] in stream.cancel() }
        } catch {
            finished = true
            stream.cancel()
            throw error
        }
    }
}

/// Pulls a line at a time so backpressure extends to the pinned HTTP socket.
private actor MacPushEventReader {
    private static let maximumLineLength = 64 * 1024
    private let stream: PinnedHTTPStream
    private let decoder = JSONDecoder()
    private var chunk = Data()
    private var line = Data()
    private var finished = false

    init(stream: PinnedHTTPStream) {
        self.stream = stream
    }

    deinit { stream.cancel() }

    func next() async throws -> MacPushEvent? {
        guard !finished else { return nil }
        do {
            return try await withTaskCancellationHandler {
                try await readLine()
            } onCancel: { [stream] in stream.cancel() }
        } catch {
            finished = true
            stream.cancel()
            throw error
        }
    }

    private func readLine() async throws -> MacPushEvent? {
        while true {
            try Task.checkCancellation()
            if chunk.isEmpty {
                guard let data = try await stream.readChunk() else {
                    finished = true
                    stream.cancel()
                    guard line.isEmpty else { throw MacError.invalidResponse }
                    return nil
                }
                chunk = data
            }
            let end = chunk.firstIndex(of: 0x0a)
            let bytes = chunk.prefix(upTo: end ?? chunk.endIndex)
            guard bytes.count <= Self.maximumLineLength - line.count else { throw MacError.invalidResponse }
            chunk = end.map { chunk.suffix(from: chunk.index(after: $0)) } ?? Data()
            if line.isEmpty, end != nil {
                // The common case is one or more complete events per packet.
                let payload = bytes.last == 0x0d ? bytes.dropLast() : bytes
                if payload.isEmpty { continue }
                return try decoder.decode(MacPushEvent.self, from: payload)
            }
            line.append(bytes)
            if end != nil {
                if line.last == 0x0d { line.removeLast() }
                defer { line.removeAll(keepingCapacity: true) }
                if !line.isEmpty { return try decoder.decode(MacPushEvent.self, from: line) }
            }
        }
    }
}

extension MacClient: SimulatorRTCSignaling {
    public func supportsSimulatorRTC(capabilities: [String]) -> Bool {
        !isUplink && capabilities.contains("mobile:simulator-rtc")
    }

    public func openSimulatorRTC(simulatorID: String, preferredFPS: Int = 60,
                                 preferredCodec: SimulatorRTCCodec = .h264) async throws -> SimulatorRTCOffer {
        guard (1...120).contains(preferredFPS) else { throw MacError.invalidResponse }
        let data = try await simulatorSignal("open", id: simulatorID, fields: [
            "preferredFPS": .number(Double(preferredFPS)), "preferredCodec": .string(preferredCodec.rawValue)
        ])
        return try decodeOffer(data, id: simulatorID, after: 0)
    }

    public func restartSimulatorRTC(simulatorID: String, generation: Int) async throws -> SimulatorRTCOffer {
        let data = try await simulatorSignal("restart", id: simulatorID, generation: generation)
        return try decodeOffer(data, id: simulatorID, after: generation)
    }

    public func answerSimulatorRTC(simulatorID: String, generation: Int, sdpAnswer: String) async throws {
        guard !sdpAnswer.isEmpty else { throw MacError.invalidResponse }
        _ = try await simulatorSignal("answer", id: simulatorID, generation: generation, fields: ["sdpAnswer": .string(sdpAnswer)])
    }

    public func sendSimulatorICE(simulatorID: String, generation: Int, candidate: SimulatorICECandidate) async throws {
        let value = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(candidate))
        _ = try await simulatorSignal("ice", id: simulatorID, generation: generation, fields: ["candidate": value])
    }

    public func pollSimulatorRTC(simulatorID: String, generation: Int, cursor: Int) async throws -> SimulatorRTCPoll {
        guard cursor >= 0 else { throw MacError.invalidResponse }
        let data = try await simulatorSignal("poll", id: simulatorID, generation: generation, fields: ["cursor": .number(Double(cursor))])
        let poll = try Self.decodeResponse(SimulatorRTCPoll.self, from: data)
        guard (poll.simulatorID ?? simulatorID) == simulatorID, poll.generation == generation,
              poll.cursor >= cursor else { throw SimulatorRTCError.invalidBinding }
        return poll
    }

    public func closeSimulatorRTC(simulatorID: String, generation: Int, fallbackToL3: Bool = false) async throws {
        _ = try await simulatorSignal("close", id: simulatorID, generation: generation, fields: ["fallbackToL3": .bool(fallbackToL3)])
    }

    private func decodeOffer(_ data: Data, id: String, after: Int) throws -> SimulatorRTCOffer {
        let offer = try Self.decodeResponse(SimulatorRTCOffer.self, from: data)
        guard (offer.simulatorID ?? id) == id, offer.generation > after, !offer.sdpOffer.isEmpty else {
            throw SimulatorRTCError.invalidBinding
        }
        return offer
    }

    private struct SimulatorSignalReceipt: Decodable {
        let generation: Int
        let ok: Bool?
        let closed: Bool?
        let state: SimulatorRTCPhase?
    }

    // No /events, requestId receipts or automatic replay of SDP/ICE writes.
    private func simulatorSignal(_ operation: String, id: String, generation: Int? = nil,
                                 fields: [String: JSONValue] = [:]) async throws -> Data {
        guard !isUplink, !credentials.token.isEmpty, !id.isEmpty else { throw MacError.disconnected }
        var body = fields
        body["simulatorID"] = .string(id)
        if let generation {
            guard generation > 0 else { throw MacError.invalidResponse }
            body["generation"] = .number(Double(generation))
        }
        let (data, _) = try await requestData("/v1/simulator/rtc/" + operation, body: .object(body),
                                               timeout: operation == "poll" ? 35 : 5, replaySafe: false)
        if operation == "answer" || operation == "ice" || operation == "close" {
            let receipt = try JSONDecoder().decode(SimulatorSignalReceipt.self, from: data)
            guard receipt.generation == generation else { throw SimulatorRTCError.invalidBinding }
            if operation == "close" {
                let expected: SimulatorRTCPhase = fields["fallbackToL3"] == true ? .l3 : .closed
                guard receipt.closed == true, receipt.state == expected else { throw SimulatorRTCError.sessionClosed }
            } else if receipt.ok != true {
                throw SimulatorRTCError.invalidBinding
            }
        }
        return data
    }
}
