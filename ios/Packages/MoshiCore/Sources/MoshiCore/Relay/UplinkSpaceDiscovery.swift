import Foundation
import Network
import Security

/// Live host record advertised by `moshi-relay` v2 (`GET /api/v2/hosts` and `/ws/v2/client/events`).
public struct RelayDiscoveredHost: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let hostID: String
    public let name: String
    public let status: String
    public let online: Bool
    public let identityConflict: Bool
    public let capabilities: [String]

    public var id: String { hostID }

    /// `nil` when talking to an older `moshi-relay` that does not advertise capabilities yet.
    public var supportsCore: Bool? {
        capabilities.isEmpty ? nil : capabilities.contains("core")
    }

    public var isCoreReadyOnline: Bool {
        online && !identityConflict && status != "revoked" && (supportsCore ?? true)
    }

    public init(
        hostID: String,
        name: String,
        status: String = "active",
        online: Bool,
        identityConflict: Bool = false,
        capabilities: [String] = []
    ) {
        self.hostID = hostID
        self.name = name
        self.status = status
        self.online = online
        self.identityConflict = identityConflict
        self.capabilities = capabilities
    }

    enum CodingKeys: String, CodingKey {
        case hostID = "host_id"
        case name
        case status
        case online
        case identityConflict = "identity_conflict"
        case capabilities
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        hostID = try fields.decode(String.self, forKey: .hostID)
        name = try fields.decodeIfPresent(String.self, forKey: .name) ?? ""
        status = try fields.decodeIfPresent(String.self, forKey: .status) ?? "active"
        online = try fields.decodeIfPresent(Bool.self, forKey: .online) ?? false
        identityConflict = try fields.decodeIfPresent(Bool.self, forKey: .identityConflict) ?? false
        capabilities = try fields.decodeIfPresent([String].self, forKey: .capabilities) ?? []
    }
}

public enum SpaceDiscoveryEvent: Equatable, Sendable {
    case hostsSnapshot([RelayDiscoveredHost], snapshotSeq: UInt64)
    case hostOnline(RelayDiscoveredHost, snapshotSeq: UInt64)
    case hostOffline(RelayDiscoveredHost, snapshotSeq: UInt64)
    case hostConflict(RelayDiscoveredHost, snapshotSeq: UInt64)
    case hostRevoked(hostID: String, snapshotSeq: UInt64)
    case rosterUpdated(version: UInt64, rootEpoch: UInt64)
}

public struct SpaceDiscoverySnapshot: Equatable, Sendable {
    public var connected: Bool
    public var hostsByID: [String: RelayDiscoveredHost]
    public var latestRosterVersion: UInt64?
    public var lastSnapshotSeq: UInt64?
    public var lastError: String?

    public init(
        connected: Bool = false,
        hostsByID: [String: RelayDiscoveredHost] = [:],
        latestRosterVersion: UInt64? = nil,
        lastSnapshotSeq: UInt64? = nil,
        lastError: String? = nil
    ) {
        self.connected = connected
        self.hostsByID = hostsByID
        self.latestRosterVersion = latestRosterVersion
        self.lastSnapshotSeq = lastSnapshotSeq
        self.lastError = lastError
    }

    public mutating func apply(_ event: SpaceDiscoveryEvent) {
        lastError = nil
        switch event {
        case .hostsSnapshot(let hosts, let seq):
            connected = true
            lastSnapshotSeq = seq
            hostsByID = Dictionary(hosts.map { ($0.hostID, $0) }, uniquingKeysWith: { _, latest in latest })
        case .hostOnline(let host, let seq), .hostOffline(let host, let seq), .hostConflict(let host, let seq):
            connected = true
            if let last = lastSnapshotSeq, seq < last { return }
            lastSnapshotSeq = seq
            hostsByID[host.hostID] = host
        case .hostRevoked(let hostID, let seq):
            connected = true
            if let last = lastSnapshotSeq, seq < last { return }
            lastSnapshotSeq = seq
            hostsByID.removeValue(forKey: hostID)
        case .rosterUpdated(let version, _):
            connected = true
            latestRosterVersion = max(latestRosterVersion ?? 0, version)
        }
    }

    public func onlineNodeIDs(for spaceID: String) -> Set<String> {
        Set(hostsByID.values.filter(\.isCoreReadyOnline).map { "uplink/\(spaceID)/\($0.hostID)" })
    }

    public func discoveredHost(for hostID: String) -> RelayDiscoveredHost? {
        hostsByID[hostID]
    }
}

/// Mac Hub Uplink Space metadata exposed over `/v1/command` (`mobile:uplink-space-status`).
public struct MacUplinkSpaceStatus: Decodable, Equatable, Sendable {
    public let configured: Bool
    public let anchored: Bool
    public let isPrimaryOwner: Bool
    public let spaceId: String?
    public let relayUrl: String?
    public let hostCount: Int
    public let rosterVersion: UInt64?

    public init(
        configured: Bool,
        anchored: Bool,
        isPrimaryOwner: Bool,
        spaceId: String? = nil,
        relayUrl: String? = nil,
        hostCount: Int = 0,
        rosterVersion: UInt64? = nil
    ) {
        self.configured = configured
        self.anchored = anchored
        self.isPrimaryOwner = isPrimaryOwner
        self.spaceId = spaceId
        self.relayUrl = relayUrl
        self.hostCount = hostCount
        self.rosterVersion = rosterVersion
    }
}

public struct MacUplinkSpacePairing: Decodable, Equatable, Sendable {
    public let sessionId: String
    public let pairingUri: String
    public let expiresAt: String
    public let spaceId: String
    public let relayUrl: String
}

public struct MacUplinkSpacePollResult: Decodable, Equatable, Sendable {
    public let stage: String
    public let rosterVersion: UInt64?
    public let pairedClientId: String?
    public let lastError: String?
}

/// Real-time client for `moshi-relay`'s `/ws/v2/client/events` push stream.
/// Receives `hosts_snapshot`, `host_online`, `host_offline`, `host_conflict`, `host_revoked`, and `roster_updated`.
public enum UplinkSpaceEventsClient {
    public static func eventsURL(relayURL: URL, allowLoopbackHTTP: Bool = false) throws -> URL {
        guard var parts = URLComponents(url: relayURL, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme?.lowercased(),
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              ["", "/"].contains(parts.percentEncodedPath) else {
            throw RelayWebSocketError.invalidURL
        }
        if scheme == "https" {
            parts.scheme = "wss"
        } else if allowLoopbackHTTP, scheme == "http", ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host) {
            parts.scheme = "ws"
        } else {
            throw RelayWebSocketError.invalidURL
        }
        parts.path = "/ws/v2/client/events"
        guard let url = parts.url else { throw RelayWebSocketError.invalidURL }
        return url
    }

    public static func decodeEvent(_ data: Data) throws -> SpaceDiscoveryEvent? {
        struct WireEvent: Decodable {
            let type: String
            let snapshotSeq: UInt64?
            let hostId: String?
            let host: RelayDiscoveredHost?
            let hosts: [RelayDiscoveredHost]?
            let version: UInt64?
            let root_epoch: UInt64?
        }
        let wire = try JSONDecoder().decode(WireEvent.self, from: data)
        switch wire.type {
        case "hosts_snapshot":
            guard let hosts = wire.hosts else { throw RelayWebSocketError.invalidMessage }
            return .hostsSnapshot(hosts, snapshotSeq: wire.snapshotSeq ?? 0)
        case "host_online":
            guard let host = wire.host else { throw RelayWebSocketError.invalidMessage }
            return .hostOnline(host, snapshotSeq: wire.snapshotSeq ?? 0)
        case "host_offline":
            guard let host = wire.host else { throw RelayWebSocketError.invalidMessage }
            return .hostOffline(host, snapshotSeq: wire.snapshotSeq ?? 0)
        case "host_conflict":
            guard let host = wire.host else { throw RelayWebSocketError.invalidMessage }
            return .hostConflict(host, snapshotSeq: wire.snapshotSeq ?? 0)
        case "host_revoked":
            let id = wire.hostId ?? wire.host?.hostID
            guard let id, !id.isEmpty else { throw RelayWebSocketError.invalidMessage }
            return .hostRevoked(hostID: id, snapshotSeq: wire.snapshotSeq ?? 0)
        case "roster_updated":
            guard let version = wire.version else { throw RelayWebSocketError.invalidMessage }
            return .rosterUpdated(version: version, rootEpoch: wire.root_epoch ?? 0)
        default:
            return nil
        }
    }

    public static func openEventStream(
        for account: SpaceAccount,
        connectTimeout: Duration = .seconds(10)
    ) async throws -> AsyncThrowingStream<SpaceDiscoveryEvent, any Error> {
        let url = try eventsURL(relayURL: account.relayURL)
        let socket = try SpaceEventsSocket(url: url, fingerprint: account.fingerprint, clientToken: account.clientToken)
        try await socket.start(timeout: connectTimeout)
        return AsyncThrowingStream { continuation in
            let task = Task {
                defer { socket.close() }
                do {
                    while !Task.isCancelled {
                        let data = try await socket.receiveText()
                        if let event = try decodeEvent(data) {
                            continuation.yield(event)
                        }
                    }
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
                socket.close()
            }
        }
    }
}

private final class SpaceEventsSocket: @unchecked Sendable {
    private static let maxEventBytes = 1024 * 1024
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "moshi.uplink.discovery")
    private var starting: CheckedContinuation<Void, any Error>?
    private var started = false
    private let stateLock = NSLock()
    private var closed = false

    init(url: URL, fingerprint: String?, clientToken: String) throws {
        guard RelayEndpointConfig.validAccessToken(clientToken) else { throw RelayWebSocketError.invalidToken }
        let pin = try fingerprint.map(RelayWebSocketClient.parseFingerprint)
        let tls = NWProtocolTLS.Options()
        let security = tls.securityProtocolOptions
        sec_protocol_options_set_min_tls_protocol_version(security, .TLSv13)
        sec_protocol_options_add_tls_application_protocol(security, "http/1.1")
        sec_protocol_options_set_tls_resumption_enabled(security, false)
        sec_protocol_options_set_tls_tickets_enabled(security, false)
        if let pin {
            sec_protocol_options_set_verify_block(security, { _, wrapper, complete in
                let trust = sec_trust_copy_ref(wrapper).takeRetainedValue()
                complete(RelayWebSocketClient.matchesLeaf(trust, fingerprint: pin))
            }, queue)
        }
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 15
        tcp.keepaliveInterval = 5
        tcp.keepaliveCount = 3
        let parameters = NWParameters(tls: tls, tcp: tcp)
        let websocket = NWProtocolWebSocket.Options()
        websocket.setAdditionalHeaders([("Authorization", "Bearer \(clientToken)")])
        websocket.maximumMessageSize = Self.maxEventBytes
        websocket.autoReplyPing = true
        parameters.defaultProtocolStack.applicationProtocols.insert(websocket, at: 0)
        connection = NWConnection(to: .url(url), using: parameters)
    }

    func start(timeout: Duration) async throws {
        try Task.checkCancellation()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                queue.async { [self] in
                    guard !stateLock.withLock({ closed }) else {
                        continuation.resume(throwing: CancellationError())
                        return
                    }
                    guard !started else {
                        continuation.resume(throwing: RelayWebSocketError.invalidMessage)
                        return
                    }
                    started = true
                    starting = continuation
                    connection.stateUpdateHandler = { [weak self] state in
                        guard let self else { return }
                        switch state {
                        case .ready: finishStart(.success(()))
                        case .failed(let error): finishStart(.failure(error))
                        case .waiting(.tls(let status)): finishStart(.failure(NWError.tls(status)))
                        case .waiting(.posix(let code)) where code == .ECONNABORTED || code == .EPROTO:
                            finishStart(.failure(NWError.posix(code)))
                        case .cancelled: finishStart(.failure(CancellationError()))
                        default: break
                        }
                    }
                    connection.start(queue: queue)
                    let components = timeout.components
                    let seconds = Double(components.seconds) + Double(components.attoseconds) / 1e18
                    queue.asyncAfter(deadline: .now() + seconds) { [weak self] in
                        guard let self, starting != nil else { return }
                        finishStart(.failure(RelayWebSocketError.timedOut))
                        close()
                    }
                }
            }
        } onCancel: { self.close() }
    }

    func receiveText() async throws -> Data {
        try await withTaskCancellationHandler {
            while true {
                try Task.checkCancellation()
                let message: Data? = try await withCheckedThrowingContinuation { continuation in
                    connection.receiveMessage { data, context, _, error in
                        let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
                        if metadata?.opcode == .close {
                            let reason = data.flatMap { $0.isEmpty ? nil : String(data: $0, encoding: .utf8) }
                            continuation.resume(throwing: RelayWebSocketError.closed(code: metadata?.closeCode, reason: reason))
                        } else if let error {
                            continuation.resume(throwing: error)
                        } else if metadata?.opcode == .ping || metadata?.opcode == .pong {
                            continuation.resume(returning: nil)
                        } else if let data, metadata?.opcode == .text, !data.isEmpty, data.count <= Self.maxEventBytes {
                            continuation.resume(returning: data)
                        } else if data == nil {
                            continuation.resume(throwing: RelayWebSocketError.closed(code: nil, reason: nil))
                        } else {
                            continuation.resume(throwing: RelayWebSocketError.invalidMessage)
                        }
                    }
                }
                if let message { return message }
            }
        } onCancel: { self.close() }
    }

    func close() {
        let alreadyClosed = stateLock.withLock {
            if closed { return true }
            closed = true
            return false
        }
        guard !alreadyClosed else { return }
        connection.cancel()
        queue.async { [weak self] in self?.finishStart(.failure(CancellationError())) }
    }

    private func finishStart(_ result: Result<Void, any Error>) {
        guard let continuation = starting else { return }
        starting = nil
        connection.stateUpdateHandler = nil
        continuation.resume(with: result)
    }

    deinit { close() }
}
