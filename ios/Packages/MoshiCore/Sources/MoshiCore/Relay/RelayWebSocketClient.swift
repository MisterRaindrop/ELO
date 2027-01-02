import CryptoKit
import Foundation
import Network
import Security

enum RelayWebSocketError: LocalizedError, Equatable {
    case invalidURL, invalidFingerprint, invalidToken, invalidMessage, timedOut, handshakeTimedOut
    case closed(code: NWProtocolWebSocket.CloseCode?, reason: String?)

    var errorDescription: String? { (RelaySessionError.map(self) as? RelaySessionError)?.errorDescription }

    var closeCode: UInt16? {
        guard case .closed(let code?, _) = self else { return nil }
        switch code {
        case .protocolCode(let defined): return defined.rawValue
        case .applicationCode(let code), .privateCode(let code): return code
        @unknown default: return nil
        }
    }
}

/// Network.framework delivers all state changes on the queue passed to start.
/// Keep its message metadata intact, including close codes and control frames.
protocol RelayWebSocketConnection: AnyObject, Sendable {
    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)? { get set }
    func start(queue: DispatchQueue)
    func send(content: Data?, contentContext: NWConnection.ContentContext, isComplete: Bool,
              completion: NWConnection.SendCompletion)
    func receiveMessage(completion: @escaping @Sendable (Data?, NWConnection.ContentContext?, Bool, NWError?) -> Void)
    func cancel()
}

extension NWConnection: RelayWebSocketConnection {}

final class RelayWebSocketClient: @unchecked Sendable {
    enum Authentication {
        case mac, uplink

        func header(token: String) throws -> (String, String) {
            guard RelayEndpointConfig.validAccessToken(token) else { throw RelayWebSocketError.invalidToken }
            switch self {
            case .mac: return ("X-Moshi-Access", token)
            case .uplink: return ("Authorization", "Bearer \(token)")
            }
        }
    }

    // Two receive windows fit in half of the Relay's shared pair budget.
    static let initialReceiveWindow = 64 * 1024
    private let connection: any RelayWebSocketConnection
    private let queue = DispatchQueue(label: "moshi.relay.websocket")
    // Accessed only on queue.
    private var starting: CheckedContinuation<Void, any Error>?
    private var started = false
    private let receiveLock = NSLock()
    private var receiveTask: Task<Void, Never>?
    private var closed = false

    init(connection: any RelayWebSocketConnection) {
        self.connection = connection
    }

    init(url: URL, fingerprint: String?, token: String, authentication: Authentication = .mac) throws {
        guard url.scheme?.lowercased() == "wss", url.host?.isEmpty == false, url.user == nil, url.password == nil,
              url.fragment == nil else { throw RelayWebSocketError.invalidURL }
        let header = try authentication.header(token: token)
        let fingerprint = try fingerprint.map(Self.parseFingerprint)
        let tls = Self.tlsOptions(fingerprint: fingerprint, queue: queue)
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 15
        tcp.keepaliveInterval = 5
        tcp.keepaliveCount = 3
        let parameters = NWParameters(tls: tls, tcp: tcp)
        let websocket = NWProtocolWebSocket.Options()
        websocket.setAdditionalHeaders([header])
        websocket.maximumMessageSize = NoiseNK.maxMessage
        websocket.autoReplyPing = true
        parameters.defaultProtocolStack.applicationProtocols.insert(websocket, at: 0)
        connection = NWConnection(to: .url(url), using: parameters)
    }

    static func connect(
        url: URL, fingerprint: String?, token: String, serverID: String, kind: RelayKind,
        responderPublicKey: Data, offeredFlags: UInt8 = 0, onClose: (@Sendable (any Error) -> Void)? = nil
    ) async throws -> StreamMuxSession {
        let socket = try Self(url: url, fingerprint: fingerprint, token: token)
        return try await socket.connect(serverID: serverID, kind: kind, responderPublicKey: responderPublicKey,
                                        offeredFlags: offeredFlags, onClose: onClose)
    }

    // Keep a 2s margin above the relay's 8s Mac-claim timeout so a 4504 close frame
    // arrives and is classified as .macTimedOut instead of racing with local handshakeTimedOut.
    static let defaultHandshakeTimeout: Duration = .seconds(10)

    func connect(serverID: String, kind: RelayKind, responderPublicKey: Data, offeredFlags: UInt8 = 0,
                 timeout: Duration = defaultHandshakeTimeout, onClose: (@Sendable (any Error) -> Void)? = nil) async throws -> StreamMuxSession {
        try await establish(onClose: onClose) {
            let noise = NoiseNKInitiator(responderPublicKey: responderPublicKey,
                                         prologue: try NoiseNK.prologue(serverID: serverID, kind: kind))
            let initiation = try noise.startRelay(offeredFlags: offeredFlags)
            let response = try await Self.withDeadline(timeout) { [self] in
                try await send(initiation)
                return try await receive()
            }
            return try noise.finishRelay(response).transport
        }
    }

    static func uplinkURL(relayURL: URL, hostID: String, endpoint: UplinkTunnelEndpoint = .clientTunnel) throws -> URL {
        guard NoiseIK.validID(hostID), var parts = URLComponents(url: relayURL, resolvingAgainstBaseURL: false),
              parts.scheme == "https", parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil, ["", "/"].contains(parts.percentEncodedPath) else {
            throw RelayWebSocketError.invalidURL
        }
        parts.scheme = "wss"
        parts.path = endpoint == .dial ? "/ws/v2/dial" : "/ws/v2/client/tunnel"
        parts.queryItems = [URLQueryItem(name: endpoint == .dial ? "hostId" : "host_id", value: hostID)]
        guard let url = parts.url else { throw RelayWebSocketError.invalidURL }
        return url
    }

    static func connectUplinkCore(
        url: URL, fingerprint: String?, clientToken: String, clientPrivateKey: Curve25519.KeyAgreement.PrivateKey,
        hostPublicKey: Data, spaceID: String, hostID: String, onClose: (@Sendable (any Error) -> Void)? = nil
    ) async throws -> StreamMuxSession {
        let socket = try Self(url: url, fingerprint: fingerprint, token: clientToken, authentication: .uplink)
        return try await socket.connectUplinkCore(clientPrivateKey: clientPrivateKey, hostPublicKey: hostPublicKey,
                                                  spaceID: spaceID, hostID: hostID, onClose: onClose)
    }

    func connectUplinkCore(clientPrivateKey: Curve25519.KeyAgreement.PrivateKey, hostPublicKey: Data,
                           spaceID: String, hostID: String, onClose: (@Sendable (any Error) -> Void)? = nil) async throws -> StreamMuxSession {
        try await establish(onClose: onClose) {
            try await Self.handshakeUplinkCore(
                clientPrivateKey: clientPrivateKey, hostPublicKey: hostPublicKey, spaceID: spaceID, hostID: hostID,
                send: { [self] in try await send($0) }, receive: { [self] in try await receive() }
            )
        }
    }

    private func establish(onClose: (@Sendable (any Error) -> Void)?,
                           handshake: () async throws -> any NoiseFrameTransport) async throws -> StreamMuxSession {
        do {
            try await start()
            let noise = try await handshake()
            try Task.checkCancellation()
            let session = StreamMuxSession(role: .initiator, noise: noise, initialWindow: Self.initialReceiveWindow,
                                           send: { [self] in try await send($0) }, close: { [self] in close() }, onClose: onClose)
            startReceiving(for: session)
            return session
        } catch {
            close()
            throw error
        }
    }

    /// A single deadline covers both IK and the host's connection to the Core socket.
    static func handshakeUplinkCore(
        clientPrivateKey: Curve25519.KeyAgreement.PrivateKey, hostPublicKey: Data, spaceID: String, hostID: String,
        timeout: Duration = .seconds(8), send: @escaping @Sendable (Data) async throws -> Void,
        receive: @escaping @Sendable () async throws -> Data
    ) async throws -> NoiseIKFrameTransport {
        try await withDeadline(timeout) {
            let (initiator, first) = try NoiseIKInitiator.start(
                clientPrivateKey: clientPrivateKey, hostPublicKey: hostPublicKey,
                spaceID: spaceID, hostID: hostID, offeredFlags: NoiseIK.flagMuxCore
            )
            try await send(first)
            let session = try await initiator.finish(receive())
            try await send(session.seal(.ready(session.handshakeHash)))
            try await session.verifyReadyAck(receive())
            return try NoiseIKFrameTransport(session: session)
        }
    }

    private static func withDeadline<T: Sendable>(_ timeout: Duration,
                                                  operation: @escaping @Sendable () async throws -> T) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask(operation: operation)
            group.addTask {
                try await Task.sleep(for: timeout)
                throw RelayWebSocketError.handshakeTimedOut
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw CancellationError() }
            return result
        }
    }

    func start(timeout: Duration = .seconds(10)) async throws {
        try Task.checkCancellation()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                queue.async { [self] in
                    guard !receiveLock.withLock({ closed }) else { continuation.resume(throwing: CancellationError()); return }
                    guard !started else { continuation.resume(throwing: RelayWebSocketError.invalidMessage); return }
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

    func send(_ bytes: Data) async throws {
        try Task.checkCancellation()
        guard !bytes.isEmpty, bytes.count <= NoiseNK.maxMessage else { throw RelayWebSocketError.invalidMessage }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                let metadata = NWProtocolWebSocket.Metadata(opcode: .binary)
                let context = NWConnection.ContentContext(identifier: "moshi-relay", metadata: [metadata])
                connection.send(content: bytes, contentContext: context, isComplete: true,
                                completion: .contentProcessed { error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume() }
                })
            }
        } onCancel: { self.close() }
    }

    func receive() async throws -> Data {
        try await Self.receive(on: connection)
    }

    private static func receive(on connection: any RelayWebSocketConnection) async throws -> Data {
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
                        } else if let data, metadata?.opcode == .binary, !data.isEmpty, data.count <= NoiseNK.maxMessage {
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
        } onCancel: { connection.cancel() }
    }

    private func startReceiving(for session: StreamMuxSession) {
        receiveLock.withLock {
            guard !closed else { return }
            receiveTask = Task { [connection, weak session] in
                do {
                    while !Task.isCancelled {
                        let message = try await Self.receive(on: connection)
                        guard let session else { return }
                        await session.receive(message)
                    }
                } catch {
                    await session?.close(error)
                }
            }
        }
    }

    func close() {
        let task: Task<Void, Never>?
        receiveLock.lock()
        guard !closed else { receiveLock.unlock(); return }
        closed = true
        task = receiveTask
        receiveTask = nil
        receiveLock.unlock()
        task?.cancel()
        connection.cancel()
        queue.async { [weak self] in self?.finishStart(.failure(CancellationError())) }
    }

    private func finishStart(_ result: Result<Void, any Error>) {
        guard let continuation = starting else { return }
        starting = nil
        connection.stateUpdateHandler = nil
        continuation.resume(with: result)
    }

    /// A relay pin is the trust anchor even for long-lived self-signed IP certificates.
    /// Never resume a session without checking the leaf on this connection.
    static func tlsOptions(fingerprint: Data?, queue: DispatchQueue) -> NWProtocolTLS.Options {
        let tls = NWProtocolTLS.Options()
        let security = tls.securityProtocolOptions
        sec_protocol_options_set_min_tls_protocol_version(security, .TLSv13)
        sec_protocol_options_add_tls_application_protocol(security, "http/1.1")
        sec_protocol_options_set_tls_resumption_enabled(security, false)
        sec_protocol_options_set_tls_tickets_enabled(security, false)
        if let fingerprint {
            sec_protocol_options_set_verify_block(security, { _, wrapper, complete in
                let trust = sec_trust_copy_ref(wrapper).takeRetainedValue()
                complete(Self.matchesLeaf(trust, fingerprint: fingerprint))
            }, queue)
        }
        return tls
    }

    static func matchesLeaf(_ trust: SecTrust, fingerprint: Data) -> Bool {
        SecTrustSetNetworkFetchAllowed(trust, false)
        _ = SecTrustEvaluateWithError(trust, nil)
        guard let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else { return false }
        return NoiseNK.equal(Data(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)), fingerprint)
    }

    static func parseFingerprint(_ hex: String) throws -> Data {
        guard hex.utf8.count == 64 else { throw RelayWebSocketError.invalidFingerprint }
        func nibble(_ byte: UInt8) throws -> UInt8 {
            switch byte {
            case 48...57: return byte - 48
            case 65...70: return byte - 55
            case 97...102: return byte - 87
            default: throw RelayWebSocketError.invalidFingerprint
            }
        }
        var bytes = hex.utf8.makeIterator()
        var result = Data(capacity: 32)
        while let high = bytes.next(), let low = bytes.next() {
            result.append(try nibble(high) << 4 | nibble(low))
        }
        return result
    }

    deinit { close() }
}
