import CryptoKit
import Foundation
import Network
import Observation
import Security
import Testing
import os
@testable import MoshiCore

private typealias W05Key = Curve25519.KeyAgreement.PrivateKey

/// Script the Network.framework boundary. A suspended receive must be
/// released on cancel, just like an outstanding NWConnection read.
private final class W05Socket: RelayWebSocketConnection {
    typealias Read = @Sendable (Data?, NWConnection.ContentContext?, Bool, NWError?) -> Void
    struct Frame: Sendable {
        let data: Data?
        var opcode: NWProtocolWebSocket.Opcode = .binary
        var code: NWProtocolWebSocket.CloseCode?
        var error: NWError?

        func deliver(to read: Read) {
            let metadata = NWProtocolWebSocket.Metadata(opcode: opcode)
            if let code { metadata.closeCode = code }
            read(data, .init(identifier: "fixture", metadata: [metadata]), true, error)
        }
    }
    struct State: Sendable {
        var handler: (@Sendable (NWConnection.State) -> Void)?
        var frames: [Frame] = []
        var pending: Read?
        var sends: [Data] = []
        var started = false
        var cancelled = false
    }
    let state = OSAllocatedUnfairLock(initialState: State())
    let transitions: [NWConnection.State]
    let reply: @Sendable (Data) throws -> Data?

    init(_ transitions: [NWConnection.State] = [.ready], reply: @escaping @Sendable (Data) throws -> Data? = { _ in nil }) {
        self.transitions = transitions
        self.reply = reply
    }

    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)? {
        get { state.withLock { $0.handler } }
        set { state.withLock { $0.handler = newValue } }
    }
    func start(queue: DispatchQueue) {
        state.withLock { $0.started = true }
        for transition in transitions { queue.async { self.stateUpdateHandler?(transition) } }
    }

    func send(content: Data?, contentContext: NWConnection.ContentContext, isComplete: Bool,
              completion: NWConnection.SendCompletion) {
        let metadata = contentContext.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
        #expect(metadata?.opcode == .binary && isComplete)
        guard case .contentProcessed(let done) = completion, let content else {
            Issue.record("Expected a binary message with a completion handler")
            return
        }
        state.withLock { $0.sends.append(content) }
        do {
            if let bytes = try reply(content) { push(.init(data: bytes)) }
            done(nil)
        } catch { done(.posix(.EPIPE)) }
    }

    func receiveMessage(completion: @escaping Read) {
        let frame: Frame? = state.withLock {
            if $0.cancelled { return Frame(data: nil, error: .posix(.ECANCELED)) }
            if !$0.frames.isEmpty { return $0.frames.removeFirst() }
            $0.pending = completion
            return nil
        }
        frame?.deliver(to: completion)
    }

    func push(_ frame: Frame) {
        let pending = state.withLock { state -> Read? in
            guard let read = state.pending else { state.frames.append(frame); return nil }
            state.pending = nil
            return read
        }
        if let pending { frame.deliver(to: pending) }
    }

    func cancel() {
        let pending = state.withLock { state -> Read? in
            state.cancelled = true
            defer { state.pending = nil }
            return state.pending
        }
        pending?(nil, nil, false, .posix(.ECANCELED))
    }
}

struct W05RelaySocketTests {
    @Test func validatesUpgradeAndFingerprintBeforeDialing() async throws {
        let url = URL(string: "wss://relay.example.test/relay")!
        let pin = String(repeating: "aB01", count: 16)
        #expect(try RelayWebSocketClient.parseFingerprint(pin) == Data(Array(repeating: [UInt8(0xab), 1], count: 16).joined()))
        for invalid in ["", pin + "a", String(repeating: "g0", count: 32)] {
            #expect(throws: RelayWebSocketError.invalidFingerprint) {
                try RelayWebSocketClient(url: url, fingerprint: invalid, token: "fixture")
            }
        }
        for bad in ["ws://relay.test", "wss://u:p@relay.test", "wss://relay.test/#fragment"] {
            #expect(throws: RelayWebSocketError.invalidURL) {
                try RelayWebSocketClient(url: URL(string: bad)!, fingerprint: nil, token: "fixture")
            }
        }
        try RelayWebSocketClient(url: url, fingerprint: pin, token: "fixture").close()
        try RelayWebSocketClient(url: url, fingerprint: nil, token: "fixture", authentication: .uplink).close()
        await #expect(throws: RelayWebSocketError.invalidToken) {
            try await RelayWebSocketClient.connect(url: url, fingerprint: nil, token: "", serverID: "a",
                                                    kind: .interactive, responderPublicKey: Data())
        }
        await #expect(throws: RelayWebSocketError.invalidToken) {
            try await RelayWebSocketClient.connectUplinkCore(url: url, fingerprint: nil, clientToken: "x\ny",
                clientPrivateKey: W05Key(), hostPublicKey: Data(), spaceID: "s", hostID: "h")
        }
        #expect(RelayWebSocketError.timedOut.errorDescription == RelaySessionError.relayConnectTimedOut.errorDescription)
        #expect(RelayWebSocketError.closed(code: .protocolCode(.normalClosure), reason: nil).closeCode == 1000)
        #expect(RelayWebSocketError.closed(code: .applicationCode(3100), reason: nil).closeCode == 3100)
        #expect(RelayWebSocketError.invalidURL.closeCode == nil)
    }

    @Test func startDistinguishesRecoverableWaitsFromTerminalErrors() async throws {
        let client = RelayWebSocketClient(connection: W05Socket([.preparing, .waiting(.posix(.ENETDOWN)), .ready, .ready]))
        try await client.start()
        await #expect(throws: RelayWebSocketError.invalidMessage) { try await client.start() }
        for error: NWError in [.tls(-9800), .posix(.ECONNABORTED), .posix(.EPROTO), .posix(.ECONNREFUSED)] {
            let socket = W05Socket([error == .posix(.ECONNREFUSED) ? .failed(error) : .waiting(error)])
            await #expect(throws: error) { try await RelayWebSocketClient(connection: socket).start() }
        }
        await #expect(throws: CancellationError.self) {
            try await RelayWebSocketClient(connection: W05Socket([.cancelled])).start()
        }
        let stalled = W05Socket([])
        await #expect(throws: RelayWebSocketError.timedOut) {
            try await RelayWebSocketClient(connection: stalled).start(timeout: .milliseconds(10))
        }
        #expect(stalled.state.withLock { $0.cancelled })
    }

    @Test func cancellationReleasesPendingStartAndRepeatedCloseIsSafe() async throws {
        let socket = W05Socket([])
        let client = RelayWebSocketClient(connection: socket)
        let task = Task { try await client.start() }
        try await waitForPhase2 { socket.state.withLock { $0.started } }
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        client.close()
        await #expect(throws: CancellationError.self) { try await client.start() }
    }

    @Test func binaryBoundsControlFramesAndPeerErrors() async throws {
        let socket = W05Socket()
        let client = RelayWebSocketClient(connection: socket)
        try await client.start()
        let maximum = Data(repeating: 3, count: NoiseNK.maxMessage)
        try await client.send(maximum)
        socket.push(.init(data: nil, opcode: .ping))
        socket.push(.init(data: nil, opcode: .pong))
        socket.push(.init(data: maximum))
        #expect(try await client.receive() == maximum)
        for bytes in [Data(), maximum + Data([0])] {
            await #expect(throws: RelayWebSocketError.invalidMessage) { try await client.send(bytes) }
            socket.push(.init(data: bytes))
            await #expect(throws: RelayWebSocketError.invalidMessage) { try await client.receive() }
        }
        #expect(socket.state.withLock { $0.sends } == [maximum])
        socket.push(.init(data: Data("text".utf8), opcode: .text))
        await #expect(throws: RelayWebSocketError.invalidMessage) { try await client.receive() }
        socket.push(.init(data: nil, error: .posix(.ECONNRESET)))
        await #expect(throws: NWError.posix(.ECONNRESET)) { try await client.receive() }
        socket.push(.init(data: nil))
        await #expect(throws: RelayWebSocketError.closed(code: nil, reason: nil)) { try await client.receive() }
        socket.push(.init(data: Data("offline".utf8), opcode: .close, code: .privateCode(4404), error: .posix(.EPIPE)))
        await #expect(throws: RelayWebSocketError.closed(code: .privateCode(4404), reason: "offline")) {
            try await client.receive()
        }
        let broken = W05Socket { _ in throw URLError(.cannotConnectToHost) }
        await #expect(throws: NWError.posix(.EPIPE)) { try await RelayWebSocketClient(connection: broken).send(maximum) }
    }

    @Test func relayHandshakeExchangesMuxPingAndPropagatesClose() async throws {
        let key = W05Key()
        let peer = OSAllocatedUnfairLock<NoiseTransport?>(initialState: nil)
        let socket = W05Socket { bytes in
            try peer.withLock { server in
                if let server {
                    let ping = try StreamMuxFrame.decode(server.open(bytes))
                    #expect(ping.kind == .ping)
                    return try server.seal(StreamMuxFrame(kind: .pong, streamID: 0, value: ping.value).encode())
                }
                let response = try NoiseNK.respondRelay(staticKey: key, serverID: "mac", kind: .interactive, initiation: bytes)
                server = response.transport
                return response.message
            }
        }
        let closed = OSAllocatedUnfairLock<RelayWebSocketError?>(initialState: nil)
        let session = try await RelayWebSocketClient(connection: socket).connect(
            serverID: "mac", kind: .interactive, responderPublicKey: key.publicKey.rawRepresentation,
            onClose: { error in closed.withLock { $0 = error as? RelayWebSocketError } })
        try await session.checkLiveness(timeout: .seconds(2))
        socket.push(.init(data: Data(), opcode: .close, code: .privateCode(4401)))
        try await waitForPhase2 { closed.withLock { $0 != nil } }
        #expect(closed.withLock { $0?.closeCode } == 4401)
        #expect(socket.state.withLock { $0.cancelled && $0.sends.count == 2 })
    }

    @Test func uplinkHandshakeWaitsForReadyAckAndStopsReaderOnClose() async throws {
        let key = W05Key()
        let peer = OSAllocatedUnfairLock<NoiseIKSession?>(initialState: nil)
        let socket = W05Socket { bytes in
            try peer.withLock { server in
                if let server {
                    try server.verifyReady(bytes)
                    return try server.seal(.readyAck(ok: 1, err: ""))
                }
                let (reply, session) = try NoiseIKResponder.respond(hostPrivateKey: key, spaceID: "s", hostID: "h",
                                                                  message: bytes, supportedFlags: NoiseIK.flagMuxCore) { _ in true }
                server = session
                return reply
            }
        }
        let session = try await RelayWebSocketClient(connection: socket).connectUplinkCore(
            clientPrivateKey: W05Key(), hostPublicKey: key.publicKey.rawRepresentation, spaceID: "s", hostID: "h")
        try await waitForPhase2 { socket.state.withLock { $0.pending != nil } }
        await session.close()
        #expect(socket.state.withLock { $0.cancelled && $0.pending == nil && $0.sends.count == 2 })
    }

    @Test func stalledOrRejectedHandshakeTearsDownTransport() async throws {
        let key = W05Key().publicKey.rawRepresentation
        let socket = W05Socket()
        await #expect(throws: RelayWebSocketError.handshakeTimedOut) {
            try await RelayWebSocketClient(connection: socket).connect(serverID: "mac", kind: .interactive,
                                                                       responderPublicKey: key, timeout: .milliseconds(40))
        }
        #expect(socket.state.withLock { $0.cancelled && $0.pending == nil })
        let rejected = W05Socket()
        rejected.push(.init(data: nil, opcode: .close, code: .privateCode(4503)))
        await #expect(throws: RelayWebSocketError.closed(code: .privateCode(4503), reason: nil)) {
            try await RelayWebSocketClient(connection: rejected).connect(serverID: "mac", kind: .bulk, responderPublicKey: key)
        }
        #expect(rejected.state.withLock { $0.cancelled })
    }
}

@MainActor private final class W05Disk: WorkspacePersistence {
    var document: WorkspaceDocument?
    var saves = 0
    var failing = false
    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { document }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {
        if failing { throw CocoaError(.fileWriteNoPermission) }
        self.document = document
        saves += 1
    }
}

@MainActor struct W05WorkspaceTests {
    @Test func equivalentPollAndPreferenceEditsDoNotRepublishOrPersist() async throws {
        let store = WorkspaceStore()
        let disk = W05Disk()
        try await store.connect(to: phase2Client { _, _, _ in TestPinnedConnection(.failed) }, persistence: disk)
        let initial = MacSnapshotResponse(workspace: PreviewData.workspace(), name: "Mac", version: "1",
                                          protocol: 1, capabilities: ["mobile:events"])
        await store.refreshRemote(using: { initial })
        let cached = store.topology
        let before = try #require(store.lastSyncedAt)
        let changed = OSAllocatedUnfairLock(initialState: false)
        withObservationTracking {
            _ = store.snapshot
            _ = store.preferences
            _ = store.topology
            _ = store.macName
            _ = store.capabilities
            _ = store.remoteInstanceID
            _ = store.activeRoute
        } onChange: { changed.withLock { $0 = true } }
        for _ in 0..<100 {
            store.preferences.terminalSize = 12
            await store.refreshRemote(using: { initial })
        }
        #expect(!changed.withLock { $0 })
        await store.flushPersistence()
        #expect(disk.saves == 1)
        #expect(try #require(store.lastSyncedAt) > before)

        let topologyChanged = OSAllocatedUnfairLock(initialState: false)
        withObservationTracking { _ = store.topology } onChange: { topologyChanged.withLock { $0 = true } }
        store.preferences.terminalSize = 13
        store.toggleConversationPinned("chat")
        try store.savePreviewMessage("new message", botID: #require(store.snapshot.bots.first?.id))
        #expect(!topologyChanged.withLock { $0 })
        let current = store.topology
        cached.sessions.withUnsafeBufferPointer { first in
            current.sessions.withUnsafeBufferPointer { second in #expect(first.baseAddress == second.baseAddress) }
        }
        store.preferences.lastTerminalSessionID = try #require(store.snapshot.sessions.first?.id)
        #expect(topologyChanged.withLock { $0 })
        await store.flushPersistence()
        #expect(disk.saves == 3) // initial snapshot, new message, one merged preference update
    }

    @Test func hostAndTaskMutationsSaveChangedPartsAndKeepIndicesAligned() async throws {
        let disk = W05Disk()
        let store = await WorkspaceStore(persistence: disk)
        let task = try #require(store.focusedTasks.first)
        let session = try store.requireSession(for: task)
        #expect(store.hostForTask(task)?.id == session.hostID)
        store.preferences.selectedHostID = session.hostID
        await store.flushPersistence()
        let start = disk.saves
        store.removeHost(session.hostID)
        #expect(store.hostForTask(task) == nil)
        #expect(store.session(session.id) == session)
        await store.flushPersistence()
        #expect(disk.saves == start + 2)
        #expect(disk.document?.preferences.selectedHostID == nil)
        store.deleteTask(task.id)
        #expect(!store.isFocused(task.id))
        await store.flushPersistence()
        #expect(disk.saves == start + 4)
        store.removeHost("absent")
        store.deleteTask("absent")
        let retained = try #require(store.focusedTasks.first)
        try store.renameTask(retained.id, title: retained.title)
        await store.flushPersistence()
        #expect(disk.saves == start + 4)
        for host in store.snapshot.hosts { #expect(store.host(host.id) == host) }
        for session in store.snapshot.sessions { #expect(store.session(session.id) == session) }
        #expect(store.host(nil) == nil && store.session(nil) == nil)
    }

    @Test func refreshedIndicesTrackReorderingAndSelectionRepair() async throws {
        let disk = W05Disk()
        let store = WorkspaceStore()
        try await store.connect(to: phase2Client { _, _, _ in TestPinnedConnection(.failed) }, persistence: disk)
        var workspace = PreviewData.workspace()
        for _ in 0..<2 {
            store.preferences.selectedHostID = "absent"
            store.preferences.selectedStageID = "gone"
            store.preferences.focusedTaskIDs = ["gone", "dev1", "v1"]
            await store.flushPersistence()
            let before = disk.saves
            let response = MacCommandResponse(result: [:], workspace: workspace)
            try await store.performRemoteCommand(using: { response })
            await store.flushPersistence()
            #expect(disk.saves == before + 2)
            #expect(store.preferences.selectedHostID == nil)
            #expect(store.preferences.selectedStageID == workspace.stages.first?.id)
            #expect(store.focusedTasks.map(\.id) == ["dev1", "v1"])
            for host in workspace.hosts { #expect(store.host(host.id) == host) }
            for session in workspace.sessions { #expect(store.session(session.id) == session) }
            workspace.sessions.reverse()
            workspace.hosts.reverse()
            workspace.tasks.reverse()
        }
    }

    @Test func repeatedOutageProducesOneEventAndRecoveryResetsIt() async throws {
        let store = WorkspaceStore()
        try await store.connect(to: phase2Client { _, _, _ in TestPinnedConnection(.failed) }, persistence: W05Disk())
        for _ in 0..<5 { await store.refreshRemote(using: { throw NWError.posix(.ENETDOWN) }) }
        #expect(store.connectionLog.lines.count == 1)
        #expect(store.localizedConnectionDiagnosis(in: .en)?.cause.contains("Cannot reach") == true)
        await store.refreshRemote(using: { throw URLError(.timedOut) })
        await store.refreshRemoteConditional(using: { .unchanged })
        #expect(store.connectionLog.lines.count == 3)
        #expect(store.localizedConnectionDiagnosis(in: .en) == nil)
    }

    @Test func burstOfWorkspaceInvalidationsUsesOneConditionalFetch() async throws {
        let burst = String(repeating: "{\"type\":\"workspace\"}\n", count: 100)
        let stream = TestPinnedConnection(.scripted([Data(
            "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n\r\n{\"type\":\"hello\"}\n\(burst){\"type\":\"bot\"}\n".utf8)]))
        let poll = TestPinnedConnection(.scripted([scriptedHTTPResponse(status: 304)]))
        let count = OSAllocatedUnfairLock(initialState: 0)
        let client = phase2Client { _, _, _ in
            let index = count.withLock { $0 += 1; return $0 }
            return index == 1 ? stream : poll
        }
        let store = WorkspaceStore()
        try await store.connect(to: client, persistence: W05Disk())
        await store.refreshRemoteConditional(using: {
            .updated(.init(workspace: PreviewData.workspace(), name: "M", version: "1", protocol: 1,
                           capabilities: ["mobile:events"]), etag: "initial")
        })
        let sync = store.lastSyncedAt
        // Advance the 30 ms window only once the consumer reaches the trailing
        // bot frame. A socket read alone does not mean all 100 events were handled.
        var windows: [Duration] = []
        let worker = Task {
            await store.runEventStream(reconnectSleep: { try await Task.sleep(for: $0) }, workspaceBatchSleep: { duration in
                windows.append(duration)
                try await waitForPhase2 { store.botEventVersion == 2 }
            })
        }
        defer { worker.cancel() }
        try await waitForPhase2 { stream.receiveCount >= 2 && poll.receiveCount >= 1 && !store.isRefreshing }
        #expect(store.botEventVersion == 2)
        #expect(windows == [.milliseconds(30)])
        #expect(poll.sent.count == 1)
        #expect(String(decoding: try #require(poll.sent.first), as: UTF8.self).lowercased().contains("if-none-match: initial"))
        #expect(store.lastSyncedAt == sync)
        worker.cancel()
        await worker.value
    }

    @Test func taskCreationPersistsBeforeDispatchAndOnlyClearsConfirmedReceipt() async throws {
        struct Receipt: Encodable {
            let workspace: WorkspaceSnapshot
            let result: [String: String]
        }
        let workspace = PreviewData.workspace()
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let packets = try ["unknown", "v1"].map { id in
            scriptedHTTPResponse(body: try encoder.encode(Receipt(workspace: workspace, result: ["taskId": id])))
        }
        let connection = TestPinnedConnection(.scripted(packets))
        let store = WorkspaceStore()
        let disk = W05Disk()
        try await store.connect(to: phase2Client { _, _, _ in connection }, persistence: disk)
        await store.refreshRemote(using: {
            .init(workspace: workspace, name: "Mac", version: "1", protocol: 1, capabilities: ["mobile:task-create"])
        })
        let draft = TaskCreationDraft(deviceID: "phone", title: "Task", note: "", stageID: "verify", priority: "1",
                                      repo: "repo", completed: false, checklist: [], sessionID: "session")
        await store.flushPersistence()
        disk.failing = true
        await #expect(throws: CocoaError.self) { try await store.createRemoteTask(draft) }
        #expect(connection.sent.isEmpty)
        disk.failing = false
        await #expect(throws: MacError.self) { try await store.createRemoteTask(draft) }
        #expect(disk.document?.preferences.pendingTaskCreation == draft)
        #expect(try await store.createRemoteTask(draft) == "v1")
        #expect(disk.document?.preferences.pendingTaskCreation == nil)
        #expect(connection.sent.count == 2)
        #expect(connection.sent.allSatisfy { String(decoding: $0, as: UTF8.self).contains(draft.operationID) })
        try await store.discardPendingTaskCreation()
    }
}

struct W05TopologyTests {
    @Test func sortedIndicesRetainHostScopeSearchAndLatestTask() throws {
        let host = Host(id: "node", name: "Desk", address: "desk", username: "me", port: 22, online: true)
        let paths = ["/worktrees/proj/main", "/worktrees/proj/feature", "/.moshi/worktrees/ios-44b41a26",
                     "/worktrees/single", "~", "/worktrees/proj/feature", "/worktrees/proj/main"]
        let sessions = paths.enumerated().map { index, path in
            TerminalSession(id: "\(index)", hostID: index == 6 ? "gone" : host.id, name: "S\(index)",
                            kind: .tmux, directory: path, state: index == 5 ? "waiting" : "done")
        }
        let task = WorkTask(id: "new", title: "Ship today", stageID: "done", sessionID: "1", assistant: "agent",
                            updatedAt: Date(timeIntervalSince1970: 8), note: "", repo: "/code/extra")
        var older = task
        older.id = "old"
        older.updatedAt = .distantPast
        var orphan = task
        orphan.sessionID = nil
        var preferences = Preferences()
        preferences.hostOrder = [host.id, host.id]
        let snapshot = WorkspaceSnapshot(hosts: [host], stages: [], tasks: [task, older, orphan], sessions: sessions, bots: [], messages: [])
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: preferences)
        #expect(topology.sessions(for: host.id).map(\.id) == ["5", "0", "1", "2", "3", "4"])
        #expect(topology.resolvedSessions(hostIDs: [host.id]) == topology.sessions(for: host.id))
        #expect(topology.resolvedSessions(hostIDs: ["gone"]).isEmpty)
        #expect(topology.resolvedSessions(hostIDs: nil, query: "  desk\tSHIP Feat  ").map(\.id) == ["1"])
        #expect(topology.resolvedSessions(hostIDs: ["gone"], query: "S6").isEmpty)
        #expect(WorkspaceTopology.matches("", fields: []))
        #expect(!WorkspaceTopology.matches("missing", fields: ["some", nil]))
        #expect(topology.activeCount(for: host.id) == 1)
        #expect(topology.siblings(for: "1").map(\.id) == ["5", "1"])
        let item = try #require(topology.sessionsByID["1"])
        #expect(item.task?.id == "new" && item.summaryText == "Ship today")
        #expect(item.locationLabelWithHostNumber == "Desk (#01) · proj / feature")
        #expect(topology.sessions(inWorktree: try #require(item.worktree?.id), hostID: "other").isEmpty)
        #expect(topology.sessionsByID["2"]?.worktree?.branch == "moshi/44b41a26")
        #expect(topology.sessionsByID["3"]?.worktree?.name == "single")
        #expect(topology.sessionsByID["4"]?.locationLabel == "Desk · 未关联工作区")
        #expect(topology.sessionsByID["6"]?.locationLabelWithHostNumber == "主机待确认 · 未关联工作区")
        #expect(topology.projects(for: host.id).contains { $0.name == "extra" })
        var done = snapshot
        done.sessions.removeAll { $0.state == "waiting" }
        #expect(WorkspaceTopology(snapshot: done, preferences: preferences).primarySummary(for: host.id) == "在线 · S0已完成")
    }

    @Test func boardAndLinkLabelsRemainDistinct() {
        #expect(SessionBoardColumn.allCases.map(\.id) == ["waiting", "running", "failed", "paused", "done", "unavailable"])
        #expect(SessionBoardColumn.allCases.map(\.title) == ["待确认", "运行中", "失败", "可继续", "已完成", "不可打开"])
        let issues: [SessionLinkIssue] = [.missingHost, .hostOffline, .missingDirectory, .unmatchedWorktree]
        #expect(issues.map(\.title) == ["主机待确认", "主机离线", "未上报工作目录", "目录未匹配到 Worktree"])
    }
}

struct W05MacTransportTests {
    @Test func pairingReplacesInvitationAccessAndRejectsUnconfirmedIdentity() async throws {
        let key = W05Key().publicKey.rawRepresentation.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").dropLast()
        let code = String(repeating: "r", count: 43)
        let invitation = try PairingInvitation("moshi://pair?v=2&id=mac&pk=\(key)&relay=wss://relay.test/ws&ra=initial&code=\(code)")
        func pair(access: String, fingerprint: String, version: Int = 1) async throws -> MacClient {
            let response: JSONValue = ["token": "paired", "name": "Desk", "deviceId": "d1", "protocol": .number(Double(version)),
                                       "relayAccessToken": .string(access), "macFingerprint": .string(fingerprint)]
            let connection = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: try JSONEncoder().encode(response))]))
            let result = try await MacClient.pair(invitation, deviceName: "iPhone") { provisional in
                #expect(provisional.token.isEmpty && provisional.relay == invitation.relay)
                return MacClient(credentials: provisional, transport: PinnedHTTPTransport(
                    origin: provisional.baseURL, fingerprint: provisional.fingerprint, pool: PinnedConnectionPool(),
                    makeConnection: { _, _, _ in connection }), dualPath: DualPathController(monitorNetwork: false))
            }
            let request = String(decoding: try #require(connection.sent.first), as: UTF8.self)
            #expect(request.hasPrefix("POST /v1/pair ") && request.contains(code))
            #expect(!request.contains("Authorization:"))
            return result
        }
        let paired = try await pair(access: "rotated", fingerprint: invitation.fingerprint)
        #expect(paired.credentials.deviceID == "d1")
        #expect(paired.credentials.relay?.relayAccessToken == "rotated")
        await #expect(throws: MacError.invalidResponse) { try await pair(access: "initial", fingerprint: invitation.fingerprint) }
        await #expect(throws: MacError.invalidResponse) { try await pair(access: "rotated", fingerprint: "other") }
        await #expect(throws: MacError.protocolMismatch) { try await pair(access: "rotated", fingerprint: "", version: 2) }
    }

    @Test func terminalMutationsReuseConnectionAndPreserveRequestIDs() async throws {
        let ok = scriptedHTTPResponse(body: Data(#"{"ack":true,"ignored":[1,2,3]}"#.utf8))
        let connection = TestPinnedConnection(.scripted([ok, ok, ok]))
        let client = phase2Client { _, _, _ in connection }
        try await client.writeTerminal("terminal", data: "hello")
        try await client.resizeTerminal("terminal", columns: 132, rows: 50)
        await client.closeTerminal("terminal")
        let requests = connection.sent.map { String(decoding: $0, as: UTF8.self) }
        #expect(requests.count == 3)
        for (request, operation) in zip(requests, ["write", "resize", "close"]) {
            #expect(request.hasPrefix("POST /v1/terminal/\(operation) "))
            #expect(request.contains(#""connectionID":"terminal""#))
        }
        let body = try #require(requests.first?.components(separatedBy: "\r\n\r\n").last)
        let json = try JSONDecoder().decode(JSONValue.self, from: Data(body.utf8))
        let id = try #require(json["requestId"].string)
        #expect(requests[0].lowercased().contains("x-request-id: \(id.lowercased())"))
        #expect(json["data"].string == "hello")
    }

    @Test func rawRequestPreservesExplicitAuthorizationAndReturnsNonSuccess() async throws {
        let packet = scriptedHTTPResponse(status: 403, body: Data("denied".utf8))
        let connection = TestPinnedConnection(.scripted([packet, packet]))
        let client = phase2Client { _, _, _ in connection }
        var request = URLRequest(url: client.credentials.baseURL.appending(path: "raw"), timeoutInterval: 0)
        let (bytes, http) = try await client.sendRawRequest(request)
        #expect(String(decoding: bytes, as: UTF8.self) == "denied" && http.statusCode == 403)
        request.setValue("Bearer custom", forHTTPHeaderField: "Authorization")
        _ = try await client.sendRawRequest(request)
        #expect(String(decoding: try #require(connection.sent.first), as: UTF8.self).contains("Bearer test-token"))
        #expect(String(decoding: try #require(connection.sent.last), as: UTF8.self).contains("Bearer custom"))
        try await client.resumeForeground()
    }

    @Test func rejectsNonStreamMimeAndRetainsTypedHTTPErrorFields() async throws {
        for terminal in [false, true] {
            let response = scriptedHTTPResponse(headers: "Content-Type: text/html\r\n")
            let connection = TestPinnedConnection(.scripted([response]))
            let client = phase2Client { _, _, _ in connection }
            await #expect(throws: MacError.invalidResponse) {
                if terminal { _ = try await client.openTerminalStream("id", cursor: 0) }
                else { _ = try await client.openEventStream() }
            }
            #expect(connection.cancelCount == 1)
        }
        let response = scriptedHTTPResponse(status: 409, body: Data(#"{"error":42,"code":"gap","info":[1,2]}"#.utf8))
        let connection = TestPinnedConnection(.scripted([response]))
        do {
            _ = try await phase2Client { _, _, _ in connection }.pollTerminal("terminal", cursor: 0)
            Issue.record("Expected the terminal gap")
        } catch let error as MacError {
            #expect(error.statusCode == 409 && error.code == "gap")
            #expect(error.errorDescription?.contains("409") == true)
        }
        #expect(MacError.invalidResponse.statusCode == nil && MacError.invalidResponse.code == nil)
    }

    @Test func folderRoundTripStreamsMultipleUploadPagesAndRejectsPartialDownload() async throws {
        let source = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: source) }
        let bytes = Data(repeating: 3, count: 73_728)
        try bytes.write(to: source.appending(path: "test file"))
        let upload = TestPinnedConnection(.scripted([scriptedHTTPResponse()]))
        try await phase2Client { _, _, _ in upload }.uploadFolder(source, hostID: "one", destination: "a+b")
        let head = String(decoding: try #require(upload.sent.first), as: UTF8.self)
        #expect(head.contains("directory=a%2Bb") && head.contains("kind=directory") && head.contains(FolderBundle.contentType))
        #expect(upload.sent.count == 4)
        let bundle = upload.sent.dropFirst().reduce(into: Data()) { $0.append($1) }
        let download = TestPinnedConnection(.scripted([
            scriptedHTTPResponse(body: bundle, headers: "Content-Type: \(FolderBundle.contentType)\r\n")
        ]))
        let result = try await phase2Client { _, _, _ in download }.downloadFolder(hostID: "one", path: "root/Folder")
        defer { try? FileManager.default.removeItem(at: result.deletingLastPathComponent()) }
        #expect(result.lastPathComponent == "Folder")
        #expect(try Data(contentsOf: result.appending(path: "test file")) == bytes)
        for status in [206, 404] {
            let partial = TestPinnedConnection(.scripted([scriptedHTTPResponse(status: status, body: Data(#"{"error":"gone"}"#.utf8))]))
            let expected: MacError = status == 206 ? .invalidResponse : .server("gone")
            await #expect(throws: expected) {
                try await phase2Client { _, _, _ in partial }.downloadFolder(hostID: "one", path: "Folder")
            }
        }
    }

    @Test func keychainRecordsUseIndependentAccessClassesAndPropagateFailures() throws {
        let payload = Data([1, 2, 3])
        for item in [PairingKeychainItem.mac, .catalog] {
            let expected = item == .mac ? kSecAttrAccessibleWhenUnlockedThisDeviceOnly : kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let value = try item.read { query, out in
                let attrs = query as NSDictionary
                #expect(attrs[kSecReturnData] as? Bool == true)
                #expect(attrs[kSecAttrAccount] as? String == (item == .mac ? "paired-mac" : "node-catalog"))
                out?.pointee = payload as CFData
                return errSecSuccess
            }
            #expect(value == payload)
            #expect(try item.read { _, _ in errSecItemNotFound } == nil)
            #expect(throws: MacError.keychain(errSecInteractionNotAllowed)) {
                try item.read { _, _ in errSecInteractionNotAllowed }
            }
            try item.write(payload, update: { _, attributes in
                let values = attributes as NSDictionary
                #expect(values[kSecValueData] as? Data == payload)
                if item == .mac { #expect(values[kSecAttrAccessible] == nil) }
                return errSecItemNotFound
            }, add: { query, _ in
                let attrs = query as NSDictionary
                #expect(attrs[kSecAttrAccessible] as? String == expected as String)
                #expect(attrs[kSecValueData] as? Data == payload)
                return errSecSuccess
            })
            #expect(throws: MacError.keychain(errSecAuthFailed)) {
                try item.write(payload, update: { _, _ in errSecAuthFailed }, add: { _, _ in
                    Issue.record("An access error must not create a second keychain entry")
                    return errSecSuccess
                })
            }
        }
    }

    @Test func repeatedForegroundChecksShareProbeAndReuseActivePool() async throws {
        let endpoint = DirectEndpoint(url: URL(string: "https://192.168.0.8:444")!, fingerprint: phase2Pin, kind: .lan)
        let calls = OSAllocatedUnfairLock(initialState: 0)
        let permit = OSAllocatedUnfairLock(initialState: false)
        let controller = DualPathController(monitorNetwork: false, probe: { _, _ in
            let n = calls.withLock { $0 += 1; return $0 }
            try await waitForPhase2 { permit.withLock { $0 } }
            return n
        })
        let client = phase2Client(using: { _, _, _ in TestPinnedConnection(.failed) }, dualPath: controller)
        await controller.updateCandidates([endpoint])
        try await waitForPhase2 { calls.withLock { $0 == 1 } }
        for _ in 0..<10 {
            try await client.resumeForeground()
            await client.probeDirectNow()
            await controller.updateCandidates([endpoint])
        }
        permit.withLock { $0 = true }
        try await waitForPhase2 { await controller.routeStatus.kind == .lan }
        #expect(calls.withLock { $0 } == 1)
        let first = try #require(await controller.activeDirectTransport())
        await controller.probeNow()
        try await waitForPhase2 { await controller.routeStatus.latencyMs == 2 }
        #expect(await controller.activeDirectTransport()?.1.pool === first.1.pool)
    }

    @Test func healthProbeAndLocalizedLabels() async throws {
        let connection = TestPinnedConnection(.scripted([scriptedHTTPResponse()]))
        let endpoint = DirectEndpoint(url: URL(string: "https://10.0.0.1:8443")!, fingerprint: phase2Pin, kind: .tailscale)
        let controller = DualPathController(monitorNetwork: false, makeTransport: { candidate in
            PinnedHTTPTransport(origin: candidate.url, fingerprint: candidate.fingerprint, makeConnection: { _, _, _ in connection })
        })
        await controller.updateCandidates([endpoint])
        try await waitForPhase2 { await controller.routeStatus.kind == .tailscale }
        #expect(await controller.routeStatus.shortLabel.contains("ms"))
        let labels: [(TransportRouteStatus.Kind, String)] = [(.lan, "Direct LAN"), (.tailscale, "Direct Tailscale"),
                                                             (.direct, "Direct"), (.relay, "Relay")]
        for (kind, label) in labels { #expect(TransportRouteStatus(kind: kind).shortLabel(in: .en) == label) }
    }

    @Test func diagnosticsKeepTransportCodesWithoutExposingRemoteText() throws {
        let wire = RelayWebSocketError.closed(code: .privateCode(4404), reason: "untrusted peer detail")
        let failure = MacTransportError(requestId: "req", route: .relay, phase: .connect, underlying: wire)
        #expect(failure.diagnosticDescription == "req relay connect: relay-4404")
        let diagnosis = ConnectionDiagnosis.explain(failure)
        #expect(diagnosis.check == RelaySessionError.macOffline.errorDescription)
        #expect(!diagnosis.check.contains("untrusted"))
        let reset = MacTransportError(requestId: "r", route: .direct, phase: .response,
                                      underlying: NSError(domain: NSPOSIXErrorDomain, code: Int(ECONNRESET)))
        #expect(reset.shortCause == "conn-reset")
        #expect(reset.errorDescription?.contains("网络中断") == true)
        let errors: [(NWError, String)] = [(.posix(.EHOSTDOWN), "Cannot reach"), (.posix(.ETIMEDOUT), "Timed out"),
                                          (.dns(-65538), "resolve"), (.tls(-9800), "handshake")]
        for (error, text) in errors { #expect(ConnectionDiagnosis.explain(error, language: .en).cause.contains(text)) }
        let malformed = DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "untrusted payload"))
        #expect(ConnectionDiagnosis.explain(malformed) == ConnectionDiagnosis.explain(MacError.protocolMismatch))
        for denial in [MacNetworkAccessError.unavailable, .localNetworkDenied, .wifiDenied, .cellularDenied] {
            #expect(ConnectionDiagnosis.explain(denial).check == denial.errorDescription)
        }
        for error in [NoiseIKError.coreUnsupported, .coreNotEnabled, .coreUnavailable, .readyRejected("busy"),
                      .unauthorized, .invalidFlags] {
            #expect(error.errorDescription?.isEmpty == false)
        }
        #expect(ProtocolVersionGate.hostUpdateRequired(minVersion: 17).errorDescription?.contains("17") == true)
    }
}

private final class W05URLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "relay.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let url = request.url, let response = HTTPURLResponse(url: url, statusCode: 204, httpVersion: "HTTP/1.1", headerFields: nil) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class W05ChallengeSender: NSObject, URLAuthenticationChallengeSender {
    func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
    func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
    func cancel(_ challenge: URLAuthenticationChallenge) {}
}

private final class W05ProtectionSpace: URLProtectionSpace, @unchecked Sendable {
    var leafTrust: SecTrust?
    override var serverTrust: SecTrust? { leafTrust }
}

struct W05UplinkTests {
    // Public self-signed fixture for w05.test. Pin the trust evaluation date
    // inside the fixture's validity interval to keep this test independent of time.
    private func trustFixture() throws -> (SecTrust, Data) {
        let bytes = try #require(Data(base64Encoded: """
        MIIBgTCCASegAwIBAgIUF+vZkyJxmXoJvTwrJdM7o2ChO1cwCgYIKoZIzj0EAwIw
        EzERMA8GA1UEAwwIdzA1LnRlc3QwHhcNMjYxMjE5MTU1OTIxWhcNMjcwMjE3MTU1
        OTIxWjATMREwDwYDVQQDDAh3MDUudGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEH
        A0IABNbAPMqh8rNG38zcllVx5ldFABeEK7VbVFxQWygDEOpkn3s71W5qSjUOtP41
        cMZdzUQNA3ZKnfYaJrfgHpRFl4mjWTBXMB0GA1UdDgQWBBTkh8IGf4iL1t5/SEGh
        b2PhwUar7jATBgNVHREEDDAKggh3MDUudGVzdDATBgNVHSUEDDAKBggrBgEFBQcD
        ATAMBgNVHRMBAf8EAjAAMAoGCCqGSM49BAMCA0gAMEUCIQDAzuuOiXED1bpEp90E
        cidAm5BEy7QNBr2NsmQ1x12JhQIgcmNEEoX6i6KqsInZttQXi5ODVOyAgAAyquFT
        n6yd+Qs=
        """, options: .ignoreUnknownCharacters))
        let cert = try #require(SecCertificateCreateWithData(nil, bytes as CFData))
        var result: SecTrust?
        let status = SecTrustCreateWithCertificates(cert, SecPolicyCreateBasicX509(), &result)
        #expect(status == errSecSuccess)
        let trust = try #require(result)
        SecTrustSetNetworkFetchAllowed(trust, false)
        SecTrustSetVerifyDate(trust, Date(timeIntervalSince1970: 1_798_761_600) as CFDate)
        return (trust, Data(SHA256.hash(data: bytes)))
    }

    @Test func pinnedCertificateChecksIncludeDirectHostnameAndRelayLeaf() throws {
        let (trust, pin) = try trustFixture()
        let hex = pin.map { String(format: "%02x", $0) }.joined()
        #expect(RelayWebSocketClient.matchesLeaf(trust, fingerprint: pin))
        #expect(!RelayWebSocketClient.matchesLeaf(trust, fingerprint: Data(count: 32)))
        #expect(PinnedHTTPRequest.validate(trust, host: "w05.test", fingerprint: hex))
        #expect(!PinnedHTTPRequest.validate(trust, host: "other.test", fingerprint: hex))
        #expect(!PinnedHTTPRequest.validate(trust, host: "w05.test", fingerprint: phase2Pin))
    }

    @Test func urlSessionDisablesSharedStorageRejectsRedirectsAndChecksPins() async throws {
        let request = URLRequest(url: URL(string: "https://relay.test/enroll")!)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [W05URLProtocol.self]
        let (bytes, status) = try await UplinkHTTP.send(request, fingerprint: phase2Pin, configuration: config)
        #expect(bytes.isEmpty && status == 204)
        #expect(config.tlsMinimumSupportedProtocolVersion == .TLSv13)
        #expect(!config.httpShouldSetCookies && config.httpCookieStorage == nil)
        #expect(config.urlCache == nil && config.urlCredentialStorage == nil)
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let (trust, pin) = try trustFixture()
        let space = W05ProtectionSpace(host: "w05.test", port: 443, protocol: "https", realm: nil,
                                       authenticationMethod: NSURLAuthenticationMethodServerTrust)
        space.leafTrust = trust
        let challenge = URLAuthenticationChallenge(protectionSpace: space, proposedCredential: nil,
            previousFailureCount: 0, failureResponse: nil, error: nil, sender: W05ChallengeSender())
        let hex = pin.map { String(format: "%02x", $0) }.joined()
        let cases: [(String?, URLSession.AuthChallengeDisposition)] = [
            (nil, .performDefaultHandling), (phase2Pin, .cancelAuthenticationChallenge), (hex, .useCredential)
        ]
        for (fingerprint, expected) in cases {
            let delegate = try EnrollmentDelegate(fingerprint: fingerprint)
            delegate.urlSession(session, didReceive: challenge) { disposition, credential in
                #expect(disposition == expected)
                #expect((credential != nil) == (expected == .useCredential))
            }
        }
        let redirect = try #require(HTTPURLResponse(url: request.url!, statusCode: 302, httpVersion: nil, headerFields: nil))
        let delegate = try EnrollmentDelegate(fingerprint: nil)
        let task = session.dataTask(with: request)
        defer { task.cancel() }
        delegate.urlSession(session, task: task, willPerformHTTPRedirection: redirect,
                            newRequest: URLRequest(url: URL(string: "https://elsewhere.test")!)) { result in
            #expect(result == nil)
        }
    }

    private func pairing() throws -> UplinkPairingURI {
        try UplinkPairingURI("elo-uplink://pair/v1?url=https%3A%2F%2Frelay.test&space=s&token=\(phase2Pin)" +
            "&secret=EREREREREREREREREREREQ&owner=IVL40Zt5HSRFMkLhXy6rbLfP-ntqXtMAl5YOBpiB2xI&epoch=1&type=ios")
    }

    @Test func enrollmentDistinguishesInvalidInputsAndMissingRoster() async throws {
        let uri = try pairing()
        let calls = OSAllocatedUnfairLock(initialState: 0)
        let client = UplinkEnrollClient { _, _ in
            calls.withLock { $0 += 1 }
            let response: JSONValue = ["space_id": "s", "owner_pub": .string(uri.ownerPublicKey.base64EncodedString()),
                                       "root_epoch": 1, "client_id": "bad id", "client_token": "token"]
            return (try JSONEncoder().encode(response), 200)
        }
        for name in [" ", "bad\u{7f}name", String(repeating: "a", count: 129)] {
            await #expect(throws: UplinkSpaceError.invalidDeviceName) { try await client.enroll(uri, deviceName: name) }
        }
        #expect(calls.withLock { $0 } == 0)
        await #expect(throws: UplinkSpaceError.invalidEnrollment) { try await client.enroll(uri) }
        let account = SpaceAccount(relayURL: uri.relayURL, fingerprint: nil, spaceID: "another", rootEpoch: 1,
                                    ownerPublicKey: uri.ownerPublicKey, clientID: "id", clientToken: "token", privateKey: Data())
        let empty = UplinkEnrollClient { _, _ in (Data(#"{"found":false}"#.utf8), 200) }
        #expect(try await empty.fetchRoster(for: account) == nil)
        let encoded = try JSONEncoder().encode(["account": account])
        let store = NodeCatalogStore(client: client, read: { encoded }, write: { _ in Issue.record("Unexpected write") }, legacy: { nil })
        await #expect(throws: UplinkSpaceError.differentSpace) { try await store.enroll(uri) }
        #expect(calls.withLock { $0 } == 1)
    }

    @Test func signedFlatRosterAndInvalidLocalBearerFailBeforeDial() async throws {
        let owner = Curve25519.Signing.PrivateKey()
        let key = W05Key()
        let account = SpaceAccount(relayURL: URL(string: "https://relay.test")!, fingerprint: nil, spaceID: "s", rootEpoch: 1,
            ownerPublicKey: owner.publicKey.rawRepresentation, clientID: "client", clientToken: "", privateKey: key.rawRepresentation)
        let host = DeviceRoster.Host(hostID: "h", noisePubKey: W05Key().publicKey.rawRepresentation.base64EncodedString(),
            sshUser: "user", sshLoopbackPort: 22, sshHostKeys: [], hostKeyRevision: 1, alwaysOn: true, hostname: "server")
        let device = DeviceRoster.Device(clientID: "client", grantID: "g", name: "device", deviceType: "ios",
            clientPub: key.publicKey.rawRepresentation.base64EncodedString(), sshPub: nil, allowedTargets: ["core"],
            mobileScope: "terminal-only", hostScope: nil)
        let roster = DeviceRoster(v: 1, spaceID: "s", rootEpoch: 1, version: 2, issuedAt: "now", devices: [device], hosts: [host])
        let signed = SignedDeviceRoster(roster: roster, ownerPub: account.ownerPublicKey,
                                        signature: try owner.signature(for: roster.signingInput()))
        let client = UplinkEnrollClient { _, _ in (try JSONEncoder().encode(signed), 200) }
        #expect(try await client.fetchRoster(for: account)?.roster.version == 2)
        struct Record: Encodable { let account: SpaceAccount; let roster: SignedDeviceRoster; let activeNodeID: String }
        let record = try JSONEncoder().encode(Record(account: account, roster: signed, activeNodeID: "uplink/s/h"))
        let reads = OSAllocatedUnfairLock(initialState: 0)
        let store = NodeCatalogStore(client: client, read: { reads.withLock { $0 += 1 }; return record },
                                     write: { _ in Issue.record("No selection change") }, legacy: { nil })
        let catalog = try await store.activate("uplink/s/h")
        #expect(reads.withLock { $0 == 1 })
        #expect(throws: UplinkSpaceError.unknownNode) { try catalog.makeClient(for: "unknown") }
        let uplink = try catalog.makeClient()
        await #expect(throws: RelayWebSocketError.invalidToken) { try await uplink.resumeForeground() }
        await #expect(throws: UplinkSpaceError.invalidEnrollment) { try await UplinkPushClient().unregisterPushToken(for: account) }
        let badHost = DeviceRoster.Host(hostID: "h", noisePubKey: "", sshUser: "user", sshLoopbackPort: 22,
            sshHostKeys: [], hostKeyRevision: 1, alwaysOn: nil, hostname: nil)
        #expect(throws: UplinkSpaceError.invalidRoster) { try PairedNode(spaceID: "s", host: badHost) }
    }
}

extension W05UplinkTests {
    @Test func emptySelectionDoesNotRequireUnlockedCredentials() async {
        let isolated = NodeCatalogStore(read: {
            Issue.record("Invalid selection should not require a keychain lookup")
            throw MacError.keychain(errSecInteractionNotAllowed)
        }, write: { _ in Issue.record("Unexpected write") }, legacy: { nil })
        for store in [isolated, NodeCatalogStore.shared] {
            await #expect(throws: UplinkSpaceError.unknownNode) { try await store.activate("") }
        }
    }

    @Test func unchangedRosterDoesNotRewriteCatalog() async throws {
        let pairing = try pairing()
        let account = SpaceAccount(relayURL: pairing.relayURL, fingerprint: nil, spaceID: pairing.spaceID,
            rootEpoch: pairing.rootEpoch, ownerPublicKey: pairing.ownerPublicKey, clientID: "client",
            clientToken: "fixture", privateKey: W05Key().rawRepresentation)
        let data = try JSONEncoder().encode(["account": account])
        let client = UplinkEnrollClient { _, _ in (Data(#"{"found":false}"#.utf8), 200) }
        let store = NodeCatalogStore(client: client, read: { data }, write: { _ in
            Issue.record("A still unpublished roster must not rewrite an unchanged catalog")
        }, legacy: { nil })
        let catalog = try await store.refreshRoster()
        #expect(catalog.nodes.isEmpty && catalog.account == account)
    }
}

/// Deliver state changes on the request's queue, including a late completion
/// from a retired socket after the replacement attempt has started.
private final class W05FailingConnection: PinnedConnection, @unchecked Sendable {
    enum Failure { case reuse, upload, cancelled }
    let failure: Failure
    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)?
    var unsatisfiedReason: NWPath.UnsatisfiedReason? { nil }
    private(set) var sends = 0
    private(set) var cancelled = false

    init(_ failure: Failure) { self.failure = failure }
    func start(queue: DispatchQueue) {
        stateUpdateHandler?(failure == .cancelled ? .cancelled : .ready)
    }
    func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
        sends += 1
        if sends == 2 {
            if failure == .reuse { stateUpdateHandler?(.failed(.posix(.ECONNRESET))) }
            completion(.posix(.EPIPE))
        } else {
            completion(nil)
        }
    }
    func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
        if failure == .reuse { completion(scriptedHTTPResponse(), false, nil) }
    }
    func cancel() { cancelled = true }
}

extension W05MacTransportTests {
    @Test func retiredKeepAliveCallbackCannotCompleteReplacementRequest() async throws {
        let pool = PinnedConnectionPool()
        let url = URL(string: "https://fixture.test")!
        let stale = W05FailingConnection(.reuse)
        let warmup = PinnedHTTPRequest(host: "fixture.test", port: 443, fingerprint: phase2Pin, url: url, pool: pool,
                                       makeConnection: { _, _, _ in stale })
        _ = try await warmup.run(Data([1]), timeout: 1)
        let fresh = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data([7]))]))
        let next = PinnedHTTPRequest(host: "fixture.test", port: 443, fingerprint: phase2Pin, url: url, pool: pool,
                                     makeConnection: { _, _, _ in fresh })
        let (body, _) = try await next.run(Data([2]), timeout: 1)
        #expect(body == Data([7]))
        #expect(stale.sends == 2 && stale.cancelled)
        #expect(fresh.sent == [Data([2])])
        pool.closeAll()
    }

    @Test func uploadFailurePropagatesImmediatelyAndDoesNotReplay() async throws {
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        try Data(repeating: 1, count: 33_000).write(to: file)
        let url = URL(string: "https://fixture.test/upload")!
        for (failure, expected) in [(W05FailingConnection.Failure.upload, POSIXErrorCode.EPIPE), (.cancelled, .ECONNRESET)] {
            let connection = W05FailingConnection(failure)
            let transport = PinnedHTTPTransport(origin: url, fingerprint: phase2Pin, pool: PinnedConnectionPool(),
                                                makeConnection: { _, _, _ in connection })
            var request = URLRequest(url: url, timeoutInterval: 1)
            request.httpMethod = "POST"
            await #expect(throws: NWError.posix(expected)) { try await transport.upload(for: request, fromFile: file) }
            #expect(connection.cancelled && connection.sends == (failure == .upload ? 2 : 0))
        }
        let truncated = TestPinnedConnection(.scripted([]))
        let request = PinnedHTTPRequest(host: "fixture.test", port: 443, fingerprint: phase2Pin, url: url,
                                        makeConnection: { _, _, _ in truncated })
        await #expect(throws: CocoaError.self) { try await request.run(Data([1]), timeout: 1, upload: file, size: 40_000) }
    }

    @Test func nonTerminalRelayCloseUsesActionableError() async throws {
        let url = URL(string: "https://moshi.local")!
        let pool = PinnedConnectionPool()
        let manager = RelaySessionManager(namespace: "offline", pool: pool, monitorNetwork: false) { _, _ in
            throw RelayWebSocketError.closed(code: .privateCode(4404), reason: "offline")
        }
        let transport = PinnedHTTPTransport(origin: url, fingerprint: phase2Pin, pool: pool, relay: manager)
        await #expect(throws: RelaySessionError.macOffline) {
            try await transport.data(for: URLRequest(url: url.appending(path: "/v1/snapshot")))
        }
    }

    @Test func splitResponseHandlesNonzeroIndicesAndNoBodyCopyForWholeBlock() throws {
        let body = Data(repeating: 7, count: 64 * 1024)
        var decoder = HTTPResponseDecoder()
        let header = Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\n\r\n".utf8)
        try decoder.append((Data([3, 5]) + header).dropFirst(2))
        try decoder.append(body)
        let result = decoder.drainBody()
        #expect(result == body)
        #expect(decoder.finished && decoder.body.isEmpty)
        body.withUnsafeBytes { original in
            result.withUnsafeBytes { delivered in
                #expect(original.baseAddress == delivered.baseAddress)
            }
        }
    }
}

extension W05RelaySocketTests {
    @Test func muxValidatesWireShapeAndHandlesNonzeroBasedSlices() throws {
        let bad: [StreamMuxFrame] = [
            .init(kind: .open, streamID: 1, value: 0), .init(kind: .data, streamID: 1),
            .init(kind: .fin, streamID: 3, value: 1), .init(kind: .window, streamID: 0, value: 3)
        ]
        for frame in bad { #expect(throws: StreamMuxError.invalidFrame) { try frame.encode() } }
        #expect(throws: StreamMuxError.invalidFrame) { try StreamMuxFrame.decode(Data([0])) }
        let frame = StreamMuxFrame(kind: .data, streamID: 1, payload: Data(repeating: 9, count: 128))
        let wire = try (Data([1, 2]) + frame.encode()).dropFirst(2)
        #expect(try StreamMuxFrame.decode(wire) == frame)
    }
}
