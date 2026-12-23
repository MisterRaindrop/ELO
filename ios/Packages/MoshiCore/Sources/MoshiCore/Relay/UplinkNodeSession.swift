import CryptoKit
import Foundation

/// The current moshi-relay uses /ws/v2/dial?hostId=… . Deployments with the
/// client tunnel endpoint use /ws/v2/client/tunnel?host_id=… instead.
public enum UplinkTunnelEndpoint: Sendable { case dial, clientTunnel }

enum DualRaceWakeup: Sendable {
    case existing, fresh

    /// First success wins. Waiting for a shared Task.value in a task group
    /// would make the winner wait for a stalled dial even after cancellation.
    static func run(probe: @escaping @Sendable () async throws -> Void,
                    fresh: @escaping @Sendable () async throws -> Void) async throws -> Self {
        try Task.checkCancellation()
        let (results, sink) = AsyncStream.makeStream(of: (Self, Result<Void, any Error>).self)
        func start(_ source: Self, _ work: @escaping @Sendable () async throws -> Void) -> Task<Void, Never> {
            Task {
                do {
                    try await work()
                    sink.yield((source, .success(())))
                } catch { sink.yield((source, .failure(error))) }
            }
        }
        let old = start(.existing, probe)
        let new = start(.fresh, fresh)
        defer {
            sink.finish()
            old.cancel()
            new.cancel()
        }
        var dialError: (any Error)?
        var failures = 0
        for await (source, result) in results {
            try Task.checkCancellation()
            switch result {
            case .success: return source
            case .failure(let error):
                if source == .fresh { dialError = error }
                failures += 1
                if failures == 2 { throw dialError ?? error }
            }
        }
        throw CancellationError()
    }
}

public enum ProtocolVersionGate: LocalizedError, Equatable, Sendable {
    case compatible
    case iosUpdateRequired(minVersion: Int)
    case hostUpdateRequired(minVersion: Int)

    public static func evaluate(localProtocolVersion local: Int, remoteProtocolVersion remote: Int,
                                remoteMinCompatibleVersion minimum: Int) -> Self {
        if local < minimum { return .iosUpdateRequired(minVersion: minimum) }
        if remote < local { return .hostUpdateRequired(minVersion: local) }
        return .compatible
    }

    public var errorDescription: String? { message(in: EloL10n.currentLanguage) }

    public func message(in language: ResolvedAppLanguage) -> String? {
        switch self {
        case .compatible: nil
        case .iosUpdateRequired(let version):
            language.t("Update ELO on your iPhone to support protocol \(version). If the update is still in App Store review, try again later.",
                       zh: "请更新 iPhone 上的 ELO 以支持协议版本 \(version)。若 App Store 仍在审核，请稍后再试。")
        case .hostUpdateRequired(let version):
            language.t("Update ELO on the host to support protocol \(version) or later.",
                       zh: "请更新主机上的 ELO 以支持协议版本 \(version) 或更高版本。")
        }
    }
}

extension NodeCatalog {
    /// Pass the returned client to WorkspaceStore.connect(to:). Each node has
    /// its own cache identity and relay pool. Linux has no direct LAN route.
    public func makeClient(for nodeID: String? = nil, endpoint: UplinkTunnelEndpoint = .dial,
                           requestTimeout: TimeInterval = 30) throws -> MacClient {
        guard let node = nodes.first(where: { $0.id == (nodeID ?? activeNodeID) }) else {
            throw UplinkSpaceError.unknownNode
        }
        switch node.endpoint {
        case .mac(let mac): return MacClient(credentials: mac, requestTimeout: requestTimeout)
        case .uplink(let hostID, let key):
            guard let account else { throw UplinkSpaceError.unknownNode }
            let url = try RelayWebSocketClient.uplinkURL(relayURL: account.relayURL, hostID: hostID, endpoint: endpoint)
            let privateKey = try account.noiseKey
            return MacClient(uplinkNode: node, clientID: account.clientID, publicKey: key, requestTimeout: requestTimeout) { _, onClose in
                try await RelayWebSocketClient.connectUplinkCore(
                    url: url, fingerprint: account.fingerprint, clientToken: account.clientToken,
                    clientPrivateKey: privateKey, hostPublicKey: key, spaceID: account.spaceID, hostID: hostID, onClose: onClose
                )
            }
        }
    }
}

extension MacClient {
    convenience init(uplinkNode node: PairedNode, clientID: String, publicKey: Data, requestTimeout: TimeInterval = 30,
                     monitorNetwork: Bool = true, dial: @escaping RelaySessionManager.Dial) {
        // The relay bearer belongs only on the WebSocket upgrade. The inner
        // HTTP connection is authenticated by the host's UDS principal.
        let fingerprint = SHA256.hash(data: publicKey).map { String(format: "%02x", $0) }.joined()
        let credentials = PairedMac(baseURL: URL(string: "https://moshi.local")!, fingerprint: fingerprint,
                                    token: "", name: node.name, deviceID: "\(node.id)/\(clientID)")
        var transport = PinnedHTTPTransport(origin: credentials.baseURL, fingerprint: fingerprint)
        transport.pool = PinnedConnectionPool()
        transport.relay = RelaySessionManager(namespace: credentials.deviceID, pool: transport.pool,
                                              monitorNetwork: monitorNetwork, dial: dial)
        self.init(credentials: credentials, requestTimeout: requestTimeout, transport: transport)
    }
}
