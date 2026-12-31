import Foundation
import Observation

/// A deadline also bounds waits on a shared relay dial that does not react to caller cancellation.
func federationDeadline<T: Sendable>(
    _ timeout: Duration = .seconds(5), operation: @escaping @Sendable () async throws -> T
) async throws -> T {
    try Task.checkCancellation()
    let (results, sink) = AsyncStream.makeStream(of: Result<T, any Error>.self, bufferingPolicy: .bufferingOldest(1))
    let request = Task {
        do { sink.yield(.success(try await operation())) }
        catch { sink.yield(.failure(error)) }
    }
    let timer = Task {
        try await Task.sleep(for: timeout)
        sink.yield(.failure(URLError(.timedOut)))
    }
    defer { request.cancel(); timer.cancel(); sink.finish() }
    for await result in results {
        try Task.checkCancellation()
        return try result.get()
    }
    throw CancellationError()
}

public struct HostSyncStatus: Equatable, Sendable {
    public let version: String
    public let capabilities: [String]
    public let latencyMs: Int
    public let lastSync: Date

    public init(response: MacSnapshotResponse, since start: Date) {
        version = response.version
        capabilities = response.capabilities
        lastSync = .now
        latencyMs = max(0, Int(lastSync.timeIntervalSince(start) * 1000))
    }
}

/// Each host owns a separate response order, event subscription, debounce window and fallback poll.
@MainActor @Observable public final class HostClientPool {
    struct Transport: Sendable {
        var snapshot: @Sendable (MacClient) async throws -> MacSnapshotResponse = { try await $0.snapshot() }
        var inbox: @Sendable (MacClient) async throws -> MobileInboxSnapshot = {
            try MobileInboxSnapshot.parse(await $0.command("mobile:inbox").result)
        }
        var events: @Sendable (MacClient) async throws -> AsyncThrowingStream<MacPushEvent, any Error> = {
            try await $0.openEventStream()
        }
        var deadline: Duration = .seconds(5)
        var poll: Duration = .seconds(15)
        var debounce: Duration = .milliseconds(180)
    }

    @MainActor final class Worker {
        let client: MacClient
        var order = WorkspaceResponseOrder()
        var snapshot: MacSnapshotResponse?
        var inbox: MobileInboxSnapshot?
        var pendingInboxActions: [InboxEventReference: InboxActionKind] = [:]
        var inboxRevision: UInt64 = 0
        var refresh: Task<Void, Never>?
        var invalidated = false
        var debounce: Task<Void, Never>?
        var events: Task<Void, Never>?
        var poll: Task<Void, Never>?
        var streaming = false
        var unsupported = false
        var needsResume = false

        init(client: MacClient) { self.client = client }
        func stop() {
            refresh?.cancel()
            events?.cancel()
            debounce?.cancel()
            poll?.cancel()
        }
    }

    public let maxConcurrentAutoConnect: Int
    public private(set) var primaryMacClient: MacClient?
    public private(set) var uplinkClients: [String: MacClient] = [:]
    public private(set) var status: [String: HostSyncStatus] = [:]
    public private(set) var stalled: [String: HostConnectionVerdict] = [:]
    public private(set) var isDirect = false
    public private(set) var phoneOffline = false
    public private(set) var discovery = SpaceDiscoverySnapshot()
    public private(set) var nodes: [PairedNode] = []
    public private(set) var scope: String?
    @ObservationIgnored var transport = Transport()
    @ObservationIgnored var onUpdate: (() -> Void)?
    @ObservationIgnored private var makeClient: ((PairedNode) throws -> MacClient)?
    @ObservationIgnored private(set) var workers: [String: Worker] = [:]
    @ObservationIgnored private var retries: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var suspended = false

    public init(maxConcurrentAutoConnect: Int = 6) {
        self.maxConcurrentAutoConnect = max(1, maxConcurrentAutoConnect)
    }

    public func verdict(for uid: String) -> HostConnectionVerdict {
        if phoneOffline { return .phoneOffline }
        if isDirect, uplinkClients[uid] != nil, status[uid] != nil, workers[uid]?.snapshot != nil { return .connected }
        guard let host = discovery.discoveredHost(for: uid) else {
            if discovery.lastError != nil { return .relayUnreachable }
            return discovery.lastSnapshotSeq == nil ? .connecting : .hostOffline
        }
        if host.identityConflict || host.status == "revoked" { return .credentialRefused }
        if !host.online { return .hostOffline }
        if !host.isCoreReadyOnline { return .coreUnavailable }
        if let failure = stalled[uid] { return failure }
        if !isDirect, primaryMacClient != nil { return .macHubManaged }
        if !discovery.connected, discovery.lastError != nil { return .relayUnreachable }
        return .connecting
    }

    func reset(primary: MacClient?) {
        deactivate()
        primaryMacClient = primary
        scope = nil
        makeClient = nil
        discovery = .init()
        nodes = []
        status = [:]
        suspended = false
    }

    func configure(scope: String, nodes: [PairedNode], discovery: SpaceDiscoverySnapshot,
                   makeClient: @escaping (PairedNode) throws -> MacClient) {
        if self.scope != scope {
            cancelAll()
            status = [:]
            self.discovery = .init()
        }
        self.scope = scope
        self.makeClient = makeClient
        let old = self.nodes
        self.nodes = nodes
        for node in old where !nodes.contains(node) {
            if let uid = node.uplinkHostID {
                evict(uid)
                clearStall(uid)
                status.removeValue(forKey: uid)
            }
        }
        updatePresence(discovery)
    }

    func updatePresence(_ next: SpaceDiscoverySnapshot, returned: String? = nil) {
        let old = discovery
        discovery = next
        for node in nodes {
            guard let uid = node.uplinkHostID else { continue }
            let ready = next.discoveredHost(for: uid)?.isCoreReadyOnline == true
            if !ready { evict(uid) }
            if ready && (returned == uid || old.discoveredHost(for: uid)?.isCoreReadyOnline != true || !old.connected && next.connected) {
                clearStall(uid)
            }
        }
        reconcile()
    }

    /// An explicit diagnostic uses the same verified roster grant and deadline as automatic dials.
    /// It never switches the primary workspace or starts a new event loop.
    public func testConnection(to node: PairedNode) async throws -> HostSyncStatus {
        guard let uid = node.uplinkHostID, nodes.contains(node), let makeClient else {
            throw UplinkSpaceError.unknownNode
        }
        let expectedScope = scope
        let client = try uplinkClients[uid] ?? makeClient(node)
        let start = Date()
        let response = try await federationDeadline(transport.deadline) { [transport] in
            try await transport.snapshot(client)
        }
        guard expectedScope == scope, nodes.contains(node) else { throw MacError.disconnected }
        let result = HostSyncStatus(response: response, since: start)
        status[uid] = result
        if isDirect, stalled[uid] != nil {
            clearStall(uid)
            reconcile()
        }
        return result
    }

    public func networkChanged(offline: Bool) {
        phoneOffline = offline
        if offline {
            cancelAll()
        } else {
            for uid in Array(stalled.keys) { clearStall(uid) }
            for uid in workers.keys { refresh(uid) }
        }
        reconcile()
    }

    public func setSuspended(_ value: Bool) {
        guard suspended != value else { return }
        suspended = value
        if value {
            for worker in workers.values {
                worker.stop()
                worker.refresh = nil
                worker.debounce = nil
                worker.events = nil
                worker.poll = nil
                worker.streaming = false
                worker.needsResume = true
            }
        } else {
            networkChanged(offline: phoneOffline)
        }
    }

    func activate() {
        isDirect = true
        reconcile()
    }

    func deactivate() {
        isDirect = false
        cancelAll()
    }

    private func evict(_ uid: String) {
        if let worker = workers.removeValue(forKey: uid) {
            worker.stop()
            uplinkClients.removeValue(forKey: uid)
        }
    }

    private func cancelAll() {
        for uid in Array(workers.keys) { evict(uid) }
        for task in retries.values { task.cancel() }
        retries.removeAll()
        stalled = [:]
    }

    private func clearStall(_ uid: String) {
        retries.removeValue(forKey: uid)?.cancel()
        stalled.removeValue(forKey: uid)
    }

    private func stall(_ uid: String, error: any Error) {
        evict(uid)
        stalled[uid] = .failure(error)
        retries[uid]?.cancel()
        retries[uid] = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
            self?.clearStall(uid)
            self?.reconcile()
        }
    }

    private func reconcile() {
        guard isDirect, !suspended else { return }
        defer { onUpdate?() }
        guard !phoneOffline, let makeClient else { return }
        // The cap applies to simultaneous automatic dials. Once established, a healthy
        // subscription no longer occupies a dial slot, even for rosters larger than six.
        var available = maxConcurrentAutoConnect - workers.values.count { $0.snapshot == nil }
        for node in nodes where available > 0 {
            guard let uid = node.uplinkHostID, workers[uid] == nil, stalled[uid] == nil,
                  discovery.discoveredHost(for: uid)?.isCoreReadyOnline == true else { continue }
            do {
                let client = try makeClient(node)
                workers[uid] = Worker(client: client)
                uplinkClients[uid] = client
                available -= 1
                refresh(uid)
            } catch { stall(uid, error: error) }
        }
    }

    func refresh(_ uid: String, invalidating: Bool = false) {
        guard !suspended, let worker = workers[uid] else { return }
        if worker.refresh != nil {
            if invalidating { worker.invalidated = true }
            return
        }
        let request = worker.order.begin()
        let client = worker.client
        let transport = transport
        let resume = worker.needsResume && client.isUplink
        worker.needsResume = false
        worker.refresh = Task { [weak self, weak worker] in
            let start = Date()
            do {
                let snapshot = try await federationDeadline(transport.deadline) {
                    if resume {
                        try? await client.resumeForeground()
                        try Task.checkCancellation()
                    }
                    return try await transport.snapshot(client)
                }
                guard !Task.isCancelled, let self, let worker, self.workers[uid] === worker else { return }
                if worker.order.accept(snapshot.sync, for: request) {
                    worker.snapshot = snapshot
                }
                guard let current = worker.snapshot else { throw MacError.invalidResponse }
                self.status[uid] = HostSyncStatus(response: current, since: start)
                self.subscribe(uid, worker)
                self.reconcile()
                if current.capabilities.contains("mobile:inbox") {
                    let revision = worker.inboxRevision
                    let inbox = try? await federationDeadline(transport.deadline) { try await transport.inbox(client) }
                    guard !Task.isCancelled, self.workers[uid] === worker else { return }
                    if let inbox, worker.inboxRevision == revision {
                        worker.inbox = inbox
                        self.onUpdate?()
                    }
                } else if worker.inbox != nil {
                    worker.inbox = nil
                    self.onUpdate?()
                }
                worker.refresh = nil
                if worker.invalidated {
                    worker.invalidated = false
                    self.invalidate(uid)
                }
            } catch {
                guard !Task.isCancelled, let self, let worker, self.workers[uid] === worker else { return }
                worker.refresh = nil
                if worker.order.hasAcceptedResponse(since: request) { return }
                self.stall(uid, error: error)
                self.reconcile()
            }
        }
    }

    private func invalidate(_ uid: String) {
        guard let worker = workers[uid], worker.debounce == nil else { return }
        worker.debounce = Task { [weak self, weak worker, delay = transport.debounce] in
            do { try await Task.sleep(for: delay) } catch { return }
            worker?.debounce = nil
            self?.refresh(uid, invalidating: true)
        }
    }

    private func subscribe(_ uid: String, _ worker: Worker) {
        if worker.poll == nil {
            worker.poll = Task { [weak self, weak worker, interval = transport.poll] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: interval) } catch { return }
                    guard let self, let worker, self.workers[uid] === worker else { return }
                    if !worker.streaming { self.refresh(uid) }
                }
            }
        }
        let caps = (worker.snapshot?.capabilities ?? []) + (discovery.discoveredHost(for: uid)?.capabilities ?? [])
        guard worker.events == nil, !worker.unsupported, caps.contains("mobile:events") || caps.contains("/v1/events") else { return }
        worker.events = Task { [weak self, weak worker, transport, client = worker.client] in
            do {
                let stream = try await transport.events(client)
                guard !Task.isCancelled else { return }
                worker?.streaming = true
                for try await event in stream {
                    guard !Task.isCancelled, let self, let worker, self.workers[uid] === worker else { return }
                    switch event.type {
                    case "hello", "workspace", "workspace.changed", "approvals", "approvals.changed":
                        self.invalidate(uid)
                    default: break
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                let underlying = (error as? MacTransportError)?.underlying ?? error
                if let mac = underlying as? MacError, mac.statusCode == 404 || mac.statusCode == 501 || mac == .invalidResponse {
                    worker?.unsupported = true
                }
            }
            guard !Task.isCancelled else { return }
            worker?.streaming = false
            worker?.events = nil
        }
    }
}
