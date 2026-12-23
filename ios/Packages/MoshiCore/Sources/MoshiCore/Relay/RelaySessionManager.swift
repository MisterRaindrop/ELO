import Foundation
import Network

public enum RelaySessionError: LocalizedError, Equatable, Sendable {
    case macOffline, syncing, revoked, macTimedOut, relayConnectTimedOut, handshakeTimedOut, disconnected, networkChanged

    public var errorDescription: String? {
        switch self {
        case .macOffline: "Mac 当前离线，请确认 ELO 正在运行。"
        case .syncing: "中继正在同步设备授权，请稍后重试。"
        case .revoked: "中继设备授权已失效，请在 Mac 重新配对。"
        case .macTimedOut: "等待 Mac 接入中继超时，请稍后重试。"
        case .relayConnectTimedOut: "连接中继服务器超时，请检查网络和中继地址。"
        case .handshakeTimedOut: "与 Mac 建立中继加密会话超时，请稍后重试。"
        case .disconnected: "中继连接已断开，请稍后重试。"
        case .networkChanged: "网络已切换，请重新连接 Mac。"
        }
    }

    static func map(_ error: any Error, preservingCloseCode: Bool = false) -> any Error {
        if let socket = error as? RelayWebSocketError, case .closed = socket {
            if preservingCloseCode { return socket }
            switch socket.closeCode {
            case 4404: return Self.macOffline
            case 4503: return Self.syncing
            case 4401: return Self.revoked
            case 4504: return Self.macTimedOut
            default: return Self.disconnected
            }
        }
        if case RelayWebSocketError.timedOut = error { return Self.relayConnectTimedOut }
        if case RelayWebSocketError.handshakeTimedOut = error { return Self.handshakeTimedOut }
        if case StreamMuxError.closed = error { return Self.disconnected }
        if case URLError.networkConnectionLost = (error as? URLError)?.code { return Self.disconnected }
        if case StreamMuxError.probeTimedOut = error { return Self.disconnected }
        return error
    }

    static func shortCause(for error: any Error) -> String? {
        if let socket = error as? RelayWebSocketError, let code = socket.closeCode { return "relay-\(code)" }
        if case StreamMuxError.reset = error { return "mux-rst" }
        guard !(error is URLError), let relay = map(error) as? RelaySessionError else { return nil }
        switch relay {
        case .macOffline: return "relay-4404"
        case .syncing: return "relay-4503"
        case .revoked: return "relay-4401"
        case .macTimedOut: return "relay-4504"
        case .relayConnectTimedOut: return "relay-connect-timeout"
        case .handshakeTimedOut: return "relay-handshake-timeout"
        case .disconnected: return "relay-disconnected"
        case .networkChanged: return "network-changed"
        }
    }
}

struct RelayHTTPRoute: Sendable {
    let poolScope: String
    let makeConnection: @Sendable () -> any PinnedConnection
    let checkLiveness: @Sendable () async -> Void
}

actor RelaySessionManager {
    typealias Connect = @Sendable (URL, RelayEndpointConfig, RelayKind, Data, @escaping @Sendable (any Error) -> Void) async throws -> StreamMuxSession
    typealias Dial = @Sendable (RelayKind, @escaping @Sendable (any Error) -> Void) async throws -> StreamMuxSession
    private struct Entry {
        let generation: UInt64
        let scope: String
        let session: Task<StreamMuxSession, any Error>
        let waiter: SharedTaskBox<StreamMuxSession>
        var established = false
    }
    nonisolated let isUplink: Bool
    private let namespace: String
    private let pool: PinnedConnectionPool
    private let dial: Dial
    private let idleProbeAfter: Duration
    private let probeTimeout: Duration
    private let monitor: NWPathMonitor?
    private let pathUpdates: AsyncStream<PathIdentity>.Continuation?
    struct PathIdentity: Equatable, Sendable {
        let status: NWPath.Status
        let interfaces: Set<String>
        let gateways: Set<NWEndpoint>
    }
    private var path: PathIdentity?
    private var generations: [RelayKind: UInt64] = [:]
    private var sessions: [RelayKind: Entry] = [:]
    private var replacements: [RelayKind: Entry] = [:]

    init(endpoint: RelayEndpointConfig, deviceID: String, pool: PinnedConnectionPool, monitorNetwork: Bool = true,
         idleProbeAfter: Duration = .seconds(20), probeTimeout: Duration = .seconds(3),
         macTimeoutRetryDelay: Duration = .milliseconds(300),
         connect: @escaping Connect = { url, endpoint, kind, key, onClose in
             try await RelayWebSocketClient.connect(url: url, fingerprint: endpoint.relayFingerprint, token: endpoint.relayAccessToken,
                                                    serverID: endpoint.serverID, kind: kind, responderPublicKey: key, onClose: onClose)
         }) {
        self.init(namespace: "\(endpoint.serverID)/\(deviceID)", pool: pool, monitorNetwork: monitorNetwork,
                  idleProbeAfter: idleProbeAfter, probeTimeout: probeTimeout, isUplink: false) { kind, onClose in
            let key = try endpoint.validate()
            var url = URLComponents(url: endpoint.relayURL, resolvingAgainstBaseURL: false)
            url?.queryItems = [
                .init(name: "v", value: "1"), .init(name: "role", value: "client"),
                .init(name: "serverId", value: endpoint.serverID), .init(name: "kind", value: kind.rawValue),
            ]
            guard let address = url?.url else { throw MacError.invalidInvitation }
            // Relay can briefly reject clients while the Mac publishes its first allowlist,
            // or time out once (4504) if the Mac hits a transient network/wake hiccup.
            var syncingDelays = [250, 500, 1000][...]
            var retriedMacTimeout = false
            while true {
                do { return try await connect(address, endpoint, kind, key, onClose) }
                catch {
                    let mapped = RelaySessionError.map(error) as? RelaySessionError
                    if mapped == .syncing, let delay = syncingDelays.popFirst() {
                        try await Task.sleep(for: .milliseconds(delay))
                        continue
                    }
                    if mapped == .macTimedOut, !retriedMacTimeout {
                        retriedMacTimeout = true
                        if macTimeoutRetryDelay > .zero { try await Task.sleep(for: macTimeoutRetryDelay) }
                        continue
                    }
                    throw error
                }
            }
        }
    }

    init(namespace: String, pool: PinnedConnectionPool, monitorNetwork: Bool = true,
         idleProbeAfter: Duration = .seconds(20), probeTimeout: Duration = .seconds(3),
         isUplink: Bool = true, dial: @escaping Dial) {
        self.isUplink = isUplink
        self.namespace = "\(namespace)/\(UUID().uuidString)/"
        self.pool = pool
        self.dial = dial
        self.idleProbeAfter = idleProbeAfter
        self.probeTimeout = probeTimeout
        let monitor = monitorNetwork ? NWPathMonitor() : nil
        self.monitor = monitor
        if let monitor {
            let (updates, continuation) = AsyncStream.makeStream(of: PathIdentity.self)
            self.pathUpdates = continuation
            monitor.pathUpdateHandler = { path in
                let interfaces = path.availableInterfaces.filter { path.usesInterfaceType($0.type) }
                continuation.yield(PathIdentity(status: path.status, interfaces: Set(interfaces.map(\.name)), gateways: Set(path.gateways)))
            }
            Task { [weak self] in
                for await path in updates { await self?.pathChanged(path) }
            }
            monitor.start(queue: DispatchQueue(label: "moshi.relay.path"))
        } else {
            self.pathUpdates = nil
        }
    }

    static func kind(for path: String) -> RelayKind {
        if path.hasPrefix("/v1/files/") || path == "/v1/voice/import" { return .bulk }
        if path == "/v1/simulator/stream" { return .video }
        return .interactive
    }

    func route(for path: String) async throws -> RelayHTTPRoute {
        let kind = Self.kind(for: path)
        return try await route(kind: isUplink && kind == .video ? .bulk : kind, reconnectOnProbeFailure: true)
    }

    private func activeEntry(_ kind: RelayKind) -> Entry? {
        if let entry = sessions[kind] {
            if pool.isActive(entry.scope) { return entry }
            forget(kind, generation: entry.generation)
        }
        // If the probed session closed mid-race, its replacement is now
        // the single pending dial shared by all callers.
        guard let pending = replacements[kind], pool.isActive(pending.scope) else { return nil }
        replacements[kind] = nil
        sessions[kind] = pending
        return pending
    }

    private func route(kind: RelayKind, reconnectOnProbeFailure: Bool) async throws -> RelayHTTPRoute {
        try Task.checkCancellation()
        let existing = activeEntry(kind)
        let entry = existing ?? open(kind)
        if existing == nil { sessions[kind] = entry }
        let session: StreamMuxSession
        do {
            session = try await entry.waiter.wait()
        } catch is CancellationError where Task.isCancelled {
            throw CancellationError()
        } catch {
            forget(kind, generation: entry.generation)
            throw RelaySessionError.map(error, preservingCloseCode: true)
        }
        if entry.established {
            do { try await session.checkLiveness(ifIdleFor: idleProbeAfter, timeout: probeTimeout) }
            catch {
                forget(kind, generation: entry.generation)
                if reconnectOnProbeFailure, !Task.isCancelled {
                    return try await route(kind: kind, reconnectOnProbeFailure: false)
                }
                throw RelaySessionError.map(error, preservingCloseCode: true)
            }
        } else if sessions[kind]?.generation == entry.generation {
            sessions[kind]?.established = true
        }
        try Task.checkCancellation()
        guard sessions[kind]?.generation == entry.generation, pool.isActive(entry.scope) else {
            if let failure = await session.failure {
                throw RelaySessionError.map(failure, preservingCloseCode: true)
            }
            throw RelaySessionError.disconnected
        }
        return RelayHTTPRoute(poolScope: entry.scope, makeConnection: { [pool] in
            NoiseStreamConnection(session: session, pool: pool, scope: entry.scope)
        }, checkLiveness: { [weak self] in
            await self?.checkLiveness(kind, generation: entry.generation, session: session)
        })
    }

    private func checkLiveness(_ kind: RelayKind, generation: UInt64, session: StreamMuxSession) async {
        guard sessions[kind]?.generation == generation else { return }
        do { try await session.checkLiveness(timeout: probeTimeout) }
        catch { forget(kind, generation: generation) }
    }

    func pendingDialWaiterCount(for kind: RelayKind) -> Int {
        sessions[kind]?.waiter.pendingWaiterCount ?? 0
    }

    private func open(_ kind: RelayKind) -> Entry {
        let generation = (generations[kind] ?? 0) + 1
        generations[kind] = generation
        let scope = "\(namespace)\(kind.rawValue)/\(generation)/"
        pool.activate(scope)
        let session = Task { [dial, pool, weak self] in
            let onClose: @Sendable (any Error) -> Void = { [weak self] _ in
                pool.invalidate(scopePrefix: scope)
                Task { await self?.forget(kind, generation: generation) }
            }
            try Task.checkCancellation()
            return try await dial(kind, onClose)
        }
        return Entry(generation: generation, scope: scope, session: session, waiter: SharedTaskBox(session))
    }

    /// Keep the current route usable during the race. Only a fully authenticated
    /// replacement may take over, and only if no later dial or path change superseded it.
    func resumeForeground(kind: RelayKind = .interactive) async throws {
        guard isUplink else { return }
        try Task.checkCancellation()
        // A cold resume shares the same pending task as HTTP callers. Only
        // a previously established session can compete with a replacement.
        guard let existing = activeEntry(kind), existing.established else {
            _ = try await route(kind: kind, reconnectOnProbeFailure: true)
            return
        }
        let fresh = open(kind)
        replacements.updateValue(fresh, forKey: kind)?.session.cancel()
        defer {
            if replacements[kind]?.generation == fresh.generation { replacements[kind] = nil }
            if sessions[kind]?.generation != fresh.generation { retire(fresh) }
        }
        let winner = try await DualRaceWakeup.run(probe: { [probeTimeout] in
            let session = try await existing.session.value
            try await session.probeForResume(timeout: probeTimeout)
        }, fresh: {
            _ = try await fresh.session.value
        })
        try Task.checkCancellation()
        if winner == .existing, sessions[kind]?.generation == existing.generation,
           pool.isActive(existing.scope) { return }
        guard winner == .fresh, generations[kind] == fresh.generation, pool.isActive(fresh.scope) else {
            throw RelaySessionError.disconnected
        }
        forget(kind, generation: existing.generation)
        sessions[kind] = fresh
        sessions[kind]?.established = true
    }

    private func forget(_ kind: RelayKind, generation: UInt64) {
        guard let entry = sessions[kind], entry.generation == generation else { return }
        sessions[kind] = nil
        retire(entry)
    }

    private func retire(_ entry: Entry) {
        pool.invalidate(scopePrefix: entry.scope)
        entry.session.cancel()
        Task { if let session = try? await entry.session.value { await session.close() } }
    }

    func pathChanged(_ next: PathIdentity) {
        let previous = path
        path = next
        if let previous, previous != next { invalidateForPathChange() }
    }

    func invalidateForPathChange() {
        for pending in replacements.values { pending.session.cancel() }
        replacements.removeAll()
        let entries = sessions.values
        sessions.removeAll()
        pool.invalidate(scopePrefix: namespace)
        for entry in entries {
            entry.session.cancel()
            Task { if let session = try? await entry.session.value { await session.close(RelaySessionError.networkChanged) } }
        }
    }

    deinit {
        monitor?.cancel()
        pathUpdates?.finish()
        pool.invalidate(scopePrefix: namespace)
        for entry in sessions.values {
            entry.session.cancel()
            Task { if let session = try? await entry.session.value { await session.close() } }
        }
    }
}

private final class SharedTaskBox<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<T, any Error>?
    private var waiters: [UUID: CheckedContinuation<T, any Error>] = [:]

    init(_ task: Task<T, any Error>) {
        Task {
            let outcome: Result<T, any Error>
            do { outcome = .success(try await task.value) }
            catch { outcome = .failure(error) }
            self.finish(outcome)
        }
    }

    var pendingWaiterCount: Int { lock.withLock { waiters.count } }

    func wait() async throws -> T {
        try Task.checkCancellation()
        let id = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let immediate: Result<T, any Error>? = lock.withLock {
                    if let result { return result }
                    if Task.isCancelled { return .failure(CancellationError()) }
                    waiters[id] = continuation
                    return nil
                }
                if let immediate { continuation.resume(with: immediate) }
            }
        } onCancel: {
            let cancelled = lock.withLock { waiters.removeValue(forKey: id) }
            cancelled?.resume(throwing: CancellationError())
        }
    }

    private func finish(_ outcome: Result<T, any Error>) {
        let pending: [CheckedContinuation<T, any Error>] = lock.withLock {
            guard result == nil else { return [] }
            result = outcome
            let list = Array(waiters.values)
            waiters.removeAll()
            return list
        }
        for continuation in pending { continuation.resume(with: outcome) }
    }
}
