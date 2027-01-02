import Foundation
import Network
import UIKit
import XCTest
@testable import MoshiCore
@testable import Moshi

@MainActor final class WarmSessionPoolTests: XCTestCase {
    func testUplinkAndActiveRouteBoundSpeculativeWork() {
        for (uplink, route) in [(true, TransportRouteStatus.Kind.direct), (false, .relay), (true, .lan)] {
            let budget = WarmSessionPool.Budget(capacity: 5, isUplink: uplink, route: route, constrained: false)
            XCTAssertTrue(budget.prioritizeForeground)
            XCTAssertEqual(budget.warmTerminals, 1)
            XCTAssertEqual(budget.warmAgents, 1)
        }
        let direct = WarmSessionPool.Budget(capacity: 5, isUplink: false, route: .lan, constrained: false)
        XCTAssertEqual(direct.warmTerminals, 3)
        XCTAssertEqual(direct.warmAgents, 1)
        for low in [false, true] {
            let budget = WarmSessionPool.Budget(capacity: low ? 5 : 1, isUplink: false, route: .direct, constrained: low)
            XCTAssertEqual(budget.warmTerminals, 0)
            XCTAssertEqual(budget.warmAgents, 0)
        }
    }

    func testPrewarmPollsOnlyOneOffscreenTranscriptAndConstrainedPathStopsIt() async throws {
        let (store, network) = try await relayStoreWithAgentPolling()
        let ids = store.snapshot.sessions.map(\.id)
        let fixture = PoolTerminalFixture()
        var limited = false
        let pool = WarmSessionPool(constrained: { limited }, makeTransport: { _ in fixture })
        defer { pool.reset() }
        pool.prewarm(sessionIDs: ids, store: store)
        try await waitUntil { network.requests.count == 1 && fixture.opened.count == 1 }
        let first = pool.peekModels(for: ids[0], store: store)
        try await waitUntil { first.agent.transcript.cursor == "cached" }
        first.agent.wake()
        try await waitUntil { network.requests.count == 2 }
        XCTAssertTrue(network.requests.allSatisfy { $0.contains(#""sessionId":"\#(ids[0])""#) })
        limited = true
        pool.prewarm(sessionIDs: ids, store: store)
        try await waitUntil { fixture.closed.contains("connection-1") && network.heldReadCancelled }
        _ = pool.activate(sessionID: ids[1], store: store)
        try await waitUntil { fixture.opened.last == ids[1] && network.requests.count == 3 }
        XCTAssertEqual(fixture.opened.count, 2)
    }

    func testSameSessionIDOnAnotherHostDropsPreviewAndLiveModels() async throws {
        let store = try await connectedStore()
        var workspace = store.snapshot
        let session = try XCTUnwrap(workspace.sessions.first)
        let fixture = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in fixture })
        defer { pool.reset() }
        let first = pool.activate(sessionID: session.id, store: store)
        let host = "another-host"
        let key = SessionInstantCache.Key(pairingKey: "mac", sessionID: session.id, hostID: session.hostID)
        XCTAssertNotEqual(key.fileName, SessionInstantCache.Key(pairingKey: "mac", sessionID: session.id, hostID: host).fileName)
        workspace.sessions[0].hostID = host
        await apply(workspace, to: store, revision: 2)
        let second = pool.peekModels(for: session.id, store: store)
        XCTAssertFalse(first.terminal === second.terminal)
        XCTAssertFalse(first.agent === second.agent)
    }

    func testDefaultCapacityEvictsLeastRecentlyUsedInactiveEntry() async {
        let pool = WarmSessionPool()
        let initial = (1...5).map { lookup(String($0), in: pool) }
        XCTAssertTrue(lookup("1", in: pool).terminal === initial[0].terminal)

        _ = lookup("6", in: pool)

        for index in [0, 2, 3, 4] {
            XCTAssertTrue(lookup(String(index + 1), in: pool).terminal === initial[index].terminal)
        }
        let reloaded = lookup("2", in: pool)
        XCTAssertFalse(reloaded.terminal === initial[1].terminal)
        XCTAssertFalse(reloaded.agent === initial[1].agent)
    }

    func testActiveEntrySurvivesEvictionWhileItIsLeastRecent() async throws {
        let pool = WarmSessionPool()
        let store = WorkspaceStore()
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let active = pool.activate(sessionID: id, store: store)
        let oldestInactive = lookup("inactive-1", in: pool)
        for index in 2...5 { _ = lookup("inactive-\(index)", in: pool) }

        XCTAssertTrue(lookup(id, in: pool).terminal === active.terminal)
        XCTAssertFalse(lookup("inactive-1", in: pool).agent === oldestInactive.agent)
    }

    func testClientObjectAndInstanceChangesClearEveryEntry() async {
        let pool = WarmSessionPool()
        let firstClient = client()
        let otherClient = client()
        let first = pool.models(for: "a", client: firstClient, instanceID: "first")
        let second = pool.models(for: "b", client: firstClient, instanceID: "first")
        let afterClientChange = pool.models(for: "a", client: otherClient, instanceID: "first")
        let siblingAfterClientChange = pool.models(for: "b", client: otherClient, instanceID: "first")
        XCTAssertFalse(afterClientChange.terminal === first.terminal)
        XCTAssertFalse(siblingAfterClientChange.agent === second.agent)

        let afterInstanceChange = pool.models(for: "a", client: otherClient, instanceID: "second")
        let siblingAfterInstanceChange = pool.models(for: "b", client: otherClient, instanceID: "second")
        XCTAssertFalse(afterInstanceChange.agent === afterClientChange.agent)
        XCTAssertFalse(siblingAfterInstanceChange.terminal === siblingAfterClientChange.terminal)
    }

    func testFirstInstanceIDKeepsActiveTerminalAndRunningAgent() async throws {
        let terminal = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in terminal })
        defer { pool.reset() }
        let store = WorkspaceStore()
        let workspace = onlineWorkspace(from: store)
        let agentNetwork = try AgentPollFixture(workspace: workspace)
        let credentials = client().credentials
        let transport = PinnedHTTPTransport(origin: credentials.baseURL, fingerprint: credentials.fingerprint,
                                            pool: PinnedConnectionPool()) { _, _, _ in agentNetwork.connection() }
        try await store.connect(to: MacClient(credentials: credentials, transport: transport), persistence: PoolMemoryPersistence())
        await apply(workspace, to: store, instance: nil, capabilities: ["mobile:session-chat"])
        XCTAssertNil(store.remoteInstanceID)

        let id = try XCTUnwrap(workspace.sessions.first?.id)
        let active = pool.activate(sessionID: id, store: store)
        try await waitUntil { store.remoteInstanceID == "initial" && active.agent.transcript.cursor == "cached" }
        try await waitUntil { active.terminal.connected }
        XCTAssertTrue(pool.peekModels(for: id, store: store).agent === active.agent)
        XCTAssertTrue(pool.peekModels(for: id, store: store).terminal === active.terminal)
        XCTAssertEqual(terminal.opened, [id])
        XCTAssertTrue(terminal.closed.isEmpty)
    }

    func testReentryKeepsTheSameModelsAndTerminalConnection() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let sessionIDs = store.snapshot.sessions.map(\.id)
        let first = pool.activate(sessionID: sessionIDs[0], store: store)
        try await waitUntil { transport.polls["connection-1"] != nil && first.terminal.connected }
        let surface = pool.terminalSurface(for: first.terminal)
        pool.deactivate(terminal: first.terminal)
        XCTAssertFalse(pool.allowsClipboardWrites(for: first.terminal))

        _ = pool.activate(sessionID: sessionIDs[1], store: store)
        try await waitUntil { transport.polls["connection-2"] != nil }
        transport.output("while offscreen", connectionID: "connection-1")
        try await waitUntil { first.terminal.recentOutput == "while offscreen" }

        let reopened = pool.activate(sessionID: sessionIDs[0], store: store)
        XCTAssertTrue(reopened.terminal === first.terminal)
        XCTAssertTrue(reopened.agent === first.agent)
        XCTAssertTrue(pool.terminalSurface(for: reopened.terminal) === surface)
        XCTAssertTrue(pool.allowsClipboardWrites(for: reopened.terminal))
        XCTAssertTrue(reopened.terminal.connected)
        XCTAssertEqual(transport.opened, Array(sessionIDs.prefix(2)))
        XCTAssertTrue(transport.closed.isEmpty)
    }

    func testEvictedConnectionClosesBeforeNewConnectionOpens() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(capacity: 1, makeTransport: { _ in transport })
        defer { transport.finishOpen(); pool.reset() }
        let store = try await connectedStore()
        let ids = store.snapshot.sessions.map(\.id)
        transport.holdNextOpen = true
        let first = pool.activate(sessionID: ids[0], store: store)
        try await waitUntil { transport.pendingOpen != nil }
        let second = pool.activate(sessionID: ids[1], store: store)
        transport.finishOpen()
        try await waitUntil { second.terminal.connected }

        XCTAssertFalse(first.terminal.connected)
        XCTAssertEqual(Array(transport.events.prefix(3)), ["open:connection-1", "close:connection-1", "open:connection-2"])
        XCTAssertEqual(transport.closed, ["connection-1"])
    }

    func testDirectUsesAtMostThreeBackgroundTerminalsOnEitherBridge() async throws {
        for capabilities in [[], ["mobile:warm-terminal-pool"]] {
            let transport = PoolTerminalFixture()
            let pool = WarmSessionPool(makeTransport: { _ in transport })
            defer { pool.reset() }
            let store = try await connectedStore()
            let host = try XCTUnwrap(store.snapshot.hosts.first)
            _ = try store.createSession(hostID: host.id, name: "sixth", directory: "", kind: .tmux)
            await apply(store.snapshot, to: store, revision: 2, capabilities: capabilities)
            let ids = store.snapshot.sessions.map(\.id)
            let limit = 4
            for id in ids.prefix(limit) {
                let models = pool.activate(sessionID: id, store: store)
                try await waitUntil { models.terminal.connectionState == .connected(transport: "ssh") }
            }
            try await waitUntil { transport.polls.count == limit }
            XCTAssertTrue(transport.closed.isEmpty)

            let replacement = pool.activate(sessionID: ids[limit], store: store)
            try await waitUntil { replacement.terminal.connected && transport.polls.count == limit }
            XCTAssertEqual(transport.closed, ["connection-1"])
            XCTAssertEqual(transport.events.suffix(2), ["close:connection-1", "open:connection-\(limit + 1)"])
        }
    }

    func testPruneClosesDeletedSessionAndKeepsValidSession() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let ids = store.snapshot.sessions.map(\.id)
        let removed = pool.activate(sessionID: ids[0], store: store)
        try await waitUntil { removed.terminal.connected }
        let retained = pool.activate(sessionID: ids[1], store: store)
        try await waitUntil { retained.terminal.connected }
        pool.deactivate(terminal: retained.terminal)

        var snapshot = store.snapshot
        snapshot.sessions.removeAll { $0.id == ids[0] }
        await apply(snapshot, to: store, revision: 2)
        try await waitUntil { transport.closed.contains("connection-1") && !removed.terminal.connected }

        XCTAssertEqual(transport.closed, ["connection-1"])
        XCTAssertTrue(pool.activate(sessionID: ids[1], store: store).terminal === retained.terminal)
        XCTAssertFalse(pool.activate(sessionID: ids[0], store: store).agent === removed.agent)
    }

    func testMacRestartReconnectsTheVisibleSessionWithoutReplacingIt() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let id = try XCTUnwrap(store.sessions.first?.id)
        let visible = pool.activate(sessionID: id, store: store)
        let surface = pool.terminalSurface(for: visible.terminal)
        try await waitUntil { visible.terminal.connected }

        await apply(store.snapshot, to: store, instance: "restarted")
        try await waitUntil { transport.opened.count == 2 && visible.terminal.connected }

        // The composer, its keyboard and the grid belong to these objects.
        let current = pool.activate(sessionID: id, store: store)
        XCTAssertTrue(current.terminal === visible.terminal)
        XCTAssertTrue(current.agent === visible.agent)
        XCTAssertTrue(pool.terminalSurface(for: current.terminal) === surface)
    }

    func testMacRestartClosesWarmConnectionWithNoScreenMounted() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let original = pool.activate(sessionID: id, store: store)
        try await waitUntil { original.terminal.connected }
        pool.deactivate(terminal: original.terminal)

        await apply(store.snapshot, to: store, instance: "restarted")
        try await waitUntil { transport.closed.contains("connection-1") }

        XCTAssertEqual(transport.opened, [id])
        XCTAssertFalse(pool.activate(sessionID: id, store: store).agent === original.agent)
    }

    func testSuspendDetachesActiveAndWarmTmuxAndKeepsCachedModels() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let ids = store.snapshot.sessions.map(\.id)
        let warm = pool.activate(sessionID: ids[0], store: store)
        try await waitUntil { warm.terminal.connected }
        let active = pool.activate(sessionID: ids[1], store: store)
        try await waitUntil { active.terminal.connected }
        try warm.agent.transcript.apply([
            "available": .bool(true), "identity": .string("agent"), "cursor": .string("cached"),
            "events": .array([["id": .string("1"), "kind": .string("assistant"), "text": .string("kept")]]),
        ])

        pool.suspendAll()
        pool.suspendAll()
        try await waitUntil { !warm.terminal.connected && !active.terminal.connected }
        XCTAssertTrue(transport.closed.isEmpty)
        XCTAssertTrue(transport.polls.isEmpty)
        let whileSuspended = pool.activate(sessionID: ids[0], store: store)
        XCTAssertTrue(whileSuspended.terminal === warm.terminal)
        XCTAssertTrue(whileSuspended.agent === warm.agent)
        XCTAssertEqual(whileSuspended.agent.transcript.cursor, "cached")
        XCTAssertEqual(whileSuspended.agent.cachedBlocks.count, 1)
        XCTAssertEqual(transport.opened.count, 2)

        pool.resumeAll()
        try await waitUntil { warm.terminal.connected && active.terminal.connected }
        XCTAssertEqual(transport.opened.count, 4)
    }

    func testTmuxResumeKeepsGhosttyGridAndSendsOnlyDelta() async throws {
        let transport = PoolTerminalFixture()
        transport.initialOutput = TerminalOutput(cursor: 2, data: "before suspend\r\n")
        transport.resumeDelta = TerminalOutput(cursor: 8, data: "after resume\r\n")
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory)
        let pool = WarmSessionPool(cache: cache, makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let key = SessionInstantCache.Key(pairingKey: try XCTUnwrap(store.macClient).credentials.pairingCacheKey, sessionID: id,
                                          hostID: store.session(id)?.hostID)
        let model = pool.activate(sessionID: id, store: store).terminal
        let surface = pool.terminalSurface(for: model)
        surface.frame = CGRect(x: 0, y: 0, width: 420, height: 300)
        surface.applyAppearance(font: .menlo, size: 14, foreground: .black, background: .white)
        surface.prepareDetachedInMemorySurface()
        let grid = try XCTUnwrap(surface.surface)
        try await waitUntil { transport.polls["connection-1"] != nil && surface.assistantScreen().text.contains("before suspend") }
        try await waitUntil { cache.peekMemory(key)?.terminalResume?.lastCursor == 2 }
        transport.output("live poll\r\n", connectionID: "connection-1", cursor: 5)
        try await waitUntil { model.recentOutput.contains("live poll") }

        pool.suspendAll()
        let resume = try XCTUnwrap(cache.peekMemory(key)?.terminalResume)
        XCTAssertEqual(resume.lastCursor, 5)
        try await waitUntil { !model.connected && transport.polls.isEmpty }
        XCTAssertTrue(transport.closed.isEmpty)
        pool.resumeAll()
        try await waitUntil { surface.assistantScreen().text.contains("after resume") && transport.polls["connection-2"] != nil }

        let request = transport.openRequests[1]
        XCTAssertEqual(request.attachmentId, resume.attachmentId)
        XCTAssertEqual(request.lastCursor, 5)
        XCTAssertEqual(request.generation, resume.generation)
        XCTAssertNotEqual(request.requestID, transport.openRequests[0].requestID)
        XCTAssertTrue(pool.terminalSurface(for: model) === surface)
        XCTAssertTrue(surface.surface === grid)
        XCTAssertTrue(surface.assistantScreen().text.contains("before suspend"))
        XCTAssertEqual(model.recentOutput, "before suspend\r\nlive poll\r\nafter resume\r\n")
        try await waitUntil { cache.peekMemory(key)?.terminalResume?.lastCursor == 8 }
        XCTAssertTrue(transport.closed.isEmpty)
    }

    func testSuspendClosesShell() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        var snapshot = store.snapshot
        snapshot.sessions[0].kind = .shell
        await apply(snapshot, to: store, revision: 2)
        let model = pool.activate(sessionID: snapshot.sessions[0].id, store: store).terminal
        try await waitUntil { model.connected }

        pool.suspendAll()

        try await waitUntil { !model.connected && transport.closed == ["connection-1"] }
    }

    func testImmediatePollAppliesCatchUpAndConfirmsReadinessBeforeLongPollReturns() async throws {
        let transport = PoolTerminalFixture()
        transport.initialOutput = TerminalOutput(cursor: 4, data: "initial screen")
        transport.holdImmediatePoll = true
        let model = LiveTerminalModel()
        var confirmedStates: [TerminalConnectionState] = []
        var savedCursor: Int?
        model.saveTerminalResume = { savedCursor = $0.lastCursor }
        model.onLivePollSucceeded = { [weak model] in
            if let model { confirmedStates.append(model.connectionState) }
        }
        let session = try XCTUnwrap(WorkspaceStore().snapshot.sessions.first)
        let run = Task { await model.run(client: transport, session: session) }
        defer { run.cancel() }

        try await waitUntil { transport.polls["connection-1"] != nil }
        XCTAssertEqual(transport.opened, [session.id])
        XCTAssertEqual(transport.pollRequests, [.init(connectionID: "connection-1", cursor: 4, immediate: true)])
        XCTAssertEqual(model.recentOutput, "initial screen")
        XCTAssertEqual(model.connectionState, .connecting)
        XCTAssertTrue(confirmedStates.isEmpty)

        transport.output(" and catch-up", connectionID: "connection-1", cursor: 7)
        try await waitUntil { transport.pollRequests.count == 2 && transport.polls["connection-1"] != nil }
        XCTAssertEqual(transport.pollRequests.last, .init(connectionID: "connection-1", cursor: 7, immediate: false))
        XCTAssertEqual(confirmedStates, [.connected(transport: "ssh")])
        XCTAssertEqual(model.recentOutput, "initial screen and catch-up")
        try await waitUntil { savedCursor == 7 }
        XCTAssertEqual(savedCursor, 7)
    }

    func testInitialOutputAndOneImmediatePollDoNotResetBackoff() async throws {
        let transport = PoolTerminalFixture()
        transport.initialOutput = TerminalOutput(cursor: 1, data: "initial screen")
        transport.holdImmediatePoll = true
        let model = LiveTerminalModel()
        var livePolls = 0
        model.onLivePollSucceeded = { livePolls += 1 }
        let session = try XCTUnwrap(WorkspaceStore().snapshot.sessions.first)
        let run = Task { await model.runRecovering(client: transport, session: session) }
        defer { run.cancel() }
        for (index, delay) in [(1, 1), (2, 2)] {
            let id = "connection-\(index)"
            try await waitUntil { transport.polls[id] != nil }
            XCTAssertEqual(livePolls, 0)
            transport.failPoll(id, error: MacError.invalidResponse)
            try await waitUntil { model.connectionState == .reconnecting(delaySeconds: delay) }
        }
        try await waitUntil(timeout: 3) { transport.polls["connection-3"] != nil }
        transport.output("live", connectionID: "connection-3", cursor: 2)
        try await waitUntil { livePolls == 1 && transport.polls["connection-3"] != nil }
        XCTAssertNil(model.lastFailureMessage)
        transport.failPoll("connection-3", error: MacError.invalidResponse)
        try await waitUntil { model.connectionState == .reconnecting(delaySeconds: 4) }
        XCTAssertNotNil(model.lastFailureMessage)
    }

    func testLiveGridGetsOneSilentRetryBeforeShowingTransportFailure() async throws {
        let transport = PoolTerminalFixture()
        transport.initialOutput = TerminalOutput(cursor: 1, data: "live grid\r\n")
        transport.resumeDelta = TerminalOutput(cursor: 1, data: "")
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let session = try XCTUnwrap(store.snapshot.sessions.first)
        let model = pool.activate(sessionID: session.id, store: store).terminal
        let surface = pool.terminalSurface(for: model)
        surface.frame = CGRect(x: 0, y: 0, width: 420, height: 300)
        surface.applyAppearance(font: .menlo, size: 14, foreground: .black, background: .white)
        surface.prepareDetachedInMemorySurface()
        try await waitUntil { transport.polls["connection-1"] != nil && surface.assistantScreen().text.contains("live grid") }

        transport.holdImmediatePoll = true
        transport.failPoll("connection-1", error: MacTransportError(requestId: "first", route: .relay, phase: .response,
                                                                 underlying: RelaySessionError.networkChanged))
        try await waitUntil { !model.connected }
        XCTAssertEqual(model.connectionState, .connecting)
        XCTAssertNil(model.lastFailureMessage)
        XCTAssertNil(model.error)
        XCTAssertEqual(transport.opened, [session.id])

        try await waitUntil { transport.polls["connection-2"] != nil }
        XCTAssertEqual(model.connectionState, .connecting)
        XCTAssertTrue(surface.assistantScreen().text.contains("live grid"))
        let relayClose = RelayWebSocketError.closed(code: .protocolCode(.internalServerError), reason: nil)
        transport.failPoll("connection-2", error: MacTransportError(requestId: "second", route: .relay, phase: .response,
                                                                 underlying: relayClose))
        try await waitUntil { model.connectionState == .reconnecting(delaySeconds: 2) }
        XCTAssertEqual(model.lastFailureMessage, "连接 Mac 时网络中断（relay-1011），请稍后重试。")
    }

    func testOpenRetriesReuseRequestAndAuthorizationFailureStops() async throws {
        let transport = PoolTerminalFixture()
        transport.openFailures = [.invalidResponse, .http(statusCode: 401, code: "revoked", message: "Revoked")]
        let model = LiveTerminalModel()
        var diagnostics: [String] = []
        model.onDiagnostic = { diagnostics.append($0) }
        let session = try XCTUnwrap(WorkspaceStore().snapshot.sessions.first)
        let run = Task { await model.runRecovering(client: transport, session: session) }
        defer { run.cancel() }
        let message = "设备授权已失效，请在 Mac 重新配对。"
        try await waitUntil { model.connectionState == .failed(message) }
        await run.value

        XCTAssertFalse(model.waitingForWorkspaceSnapshot)
        XCTAssertEqual(model.status, message)
        XCTAssertNotNil(model.lastFailureMessage)
        XCTAssertTrue(diagnostics.last?.contains("phase=open httpStatus=401 code=revoked") == true)
        XCTAssertEqual(transport.opened.count, 2)
        XCTAssertEqual(transport.openRequests[0].requestID, transport.openRequests[1].requestID)
        XCTAssertEqual(transport.openRequests[0].attachmentId, transport.openRequests[1].attachmentId)
    }

    func testMissingRemoteTerminalWaitsForNewSnapshotBeforeReopening() async throws {
        let transport = PoolTerminalFixture()
        transport.openFailures = [.http(statusCode: 400, code: nil, message: "Session not found")]
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let model = pool.activate(sessionID: id, store: store).terminal
        try await waitUntil { model.status == "等待会话同步…" }
        pool.prewarm(sessionIDs: [id], store: store)
        XCTAssertEqual(transport.opened, [id])

        await apply(store.snapshot, to: store, revision: 2)
        try await waitUntil { model.connected }
        XCTAssertEqual(transport.opened, [id, id])
        XCTAssertNotEqual(transport.openRequests[0].requestID, transport.openRequests[1].requestID)
    }

    func testExpiredOpenReceiptReopensWithoutWaitingForWorkspace() async throws {
        let transport = PoolTerminalFixture()
        transport.openFailures = [.http(statusCode: 404, code: "terminal_attachment_expired", message: "Expired")]
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let syncedAt = store.lastSyncedAt
        let model = pool.activate(sessionID: id, store: store).terminal
        try await waitUntil { model.connected }
        XCTAssertFalse(model.waitingForWorkspaceSnapshot)
        XCTAssertEqual(store.lastSyncedAt, syncedAt)
        XCTAssertEqual(transport.opened, [id, id])
        XCTAssertNotEqual(transport.openRequests[0].requestID, transport.openRequests[1].requestID)
    }

    func testNextSnapshotRestoresPrunedActiveEntryWithoutManualReconnect() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(networkChange: { 0 }, makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let workspace = store.snapshot
        let id = try XCTUnwrap(workspace.sessions.first?.id)
        let models = pool.activate(sessionID: id, store: store)
        try await waitUntil { models.terminal.connected }
        var partial = workspace
        partial.sessions.removeAll { $0.id == id }
        await apply(partial, to: store, revision: 2)
        try await waitUntil { !models.terminal.connected && transport.closed == ["connection-1"] }

        await apply(workspace, to: store, revision: 3)
        try await waitUntil { models.terminal.connected }
        XCTAssertEqual(transport.opened, [id, id])
        XCTAssertTrue(pool.peekModels(for: id, store: store).agent === models.agent)
    }

    func testActivationBeforeSessionAppearsKeepsModelForNextSnapshot() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let workspace = store.snapshot
        let id = try XCTUnwrap(workspace.sessions.first?.id)
        var partial = workspace
        partial.sessions.removeAll { $0.id == id }
        await apply(partial, to: store, revision: 2)
        let model = pool.activate(sessionID: id, store: store).terminal
        XCTAssertTrue(model.waitingForWorkspaceSnapshot)
        XCTAssertTrue(transport.opened.isEmpty)

        await apply(workspace, to: store, revision: 3)
        try await waitUntil { model.connected }
        XCTAssertEqual(transport.opened, [id])
    }

    func testNetworkChangesCoalesceAndLeaveHealthyCurrentTransportRunning() async throws {
        let transport = PoolTerminalFixture()
        var pathVersion = 0
        let pool = WarmSessionPool(networkChange: { pathVersion }, makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let terminal = pool.activate(sessionID: id, store: store).terminal
        try await waitUntil { transport.polls["connection-1"] != nil }

        for version in 1...3 {
            pathVersion = version
            pool.reconnectTerminal(terminal)
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertEqual(transport.opened, [id])
        try await waitUntil { transport.polls["connection-2"] != nil }
        XCTAssertTrue(transport.closed.isEmpty)

        pool.handleNetworkChange(for: terminal)
        try await Task.sleep(for: .milliseconds(350))
        XCTAssertEqual(transport.opened, [id, id])
        XCTAssertTrue(terminal.connected)
    }

    func testResetClosesConnectionsAndDiscardsModels() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        let store = try await connectedStore()
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let original = pool.activate(sessionID: id, store: store)
        try await waitUntil { original.terminal.connected }

        pool.reset()
        try await waitUntil { transport.closed.contains("connection-1") }

        let empty = pool.models(for: id, client: store.macClient, instanceID: store.remoteInstanceID)
        XCTAssertFalse(empty.terminal === original.terminal)
        XCTAssertFalse(empty.agent === original.agent)
    }

    func testAgentPollContinuesOffscreenAndSuspendsAnInFlightRead() async throws {
        let terminalTransport = PoolTerminalFixture()
        let pool = WarmSessionPool(makeTransport: { _ in terminalTransport })
        defer { pool.reset() }
        let store = WorkspaceStore()
        let workspace = store.snapshot
        let network = try AgentPollFixture(workspace: workspace)
        let credentials = client().credentials
        let transport = PinnedHTTPTransport(origin: credentials.baseURL, fingerprint: credentials.fingerprint,
                                            pool: PinnedConnectionPool()) { _, _, _ in network.connection() }
        try await store.connect(to: MacClient(credentials: credentials, transport: transport), persistence: PoolMemoryPersistence())
        await apply(workspace, to: store, capabilities: ["mobile:session-chat"])

        let id = try XCTUnwrap(workspace.sessions.first?.id)
        var onlineWorkspace = workspace
        for index in onlineWorkspace.hosts.indices { onlineWorkspace.hosts[index].online = true }
        await apply(onlineWorkspace, to: store, revision: 2, capabilities: ["mobile:session-chat"])
        pool.prewarm(sessionIDs: [id], store: store)
        try await waitUntil { network.requests.count == 1 }
        let models = pool.activate(sessionID: id, store: store)
        try await waitUntil { models.agent.transcript.cursor == "cached" }
        pool.deactivate(terminal: models.terminal)
        models.agent.wake()
        try await waitUntil { network.requests.count == 2 }

        pool.suspendAll()
        try await waitUntil { network.heldReadCancelled }
        models.agent.wake()
        XCTAssertEqual(network.requests.count, 2)
        XCTAssertEqual(models.agent.cachedBlocks.count, 1)

        pool.resumeAll()
        try await waitUntil { network.requests.count == 3 }
        XCTAssertTrue(network.requests[2].contains(#""cursor":"cached""#))
        XCTAssertTrue(pool.activate(sessionID: id, store: store).agent === models.agent)
    }

    func testPrewarmStartsRecentTerminalsInOrderAndReservesForegroundSlot() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(capacity: 3, makeTransport: { _ in transport })
        defer { pool.reset() }
        let store = try await connectedStore()
        let ids = store.snapshot.sessions.map(\.id)
        pool.prewarm(sessionIDs: [ids[2], ids[0], ids[0], ids[1]], store: store)
        try await waitUntil { transport.opened.count == 2 }
        XCTAssertEqual(transport.opened, [ids[2], ids[0]])
        try await waitUntil { pool.peekModels(for: ids[2], store: store).terminal.connected }

        let active = pool.activate(sessionID: ids[1], store: store)
        try await waitUntil { active.terminal.connected }
        pool.prewarm(sessionIDs: Array(ids.reversed()), store: store)
        XCTAssertTrue(pool.peekModels(for: ids[1], store: store).terminal === active.terminal)
    }

    func testRelayRequiresSnapshotAndForegroundPollThenWarmsOneTerminal() async throws {
        let store = WorkspaceStore()
        let cached = onlineWorkspace(from: store)
        let relay = RelayEndpointConfig(serverID: "test", macPublicKey: "unused", relayURL: URL(string: "wss://relay.example")!,
                                        relayFingerprint: nil, relayAccessToken: "test")
        let mac = client(relay: relay)
        try await store.connect(to: mac, persistence: PoolMemoryPersistence(document: WorkspaceDocument(snapshot: cached)))
        let ids = cached.sessions.map(\.id)
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory)
        cache.storeTerminal("third terminal preview", for: .init(pairingKey: mac.credentials.pairingCacheKey, sessionID: ids[2],
                                                                         hostID: store.session(ids[2])?.hostID))
        let transport = PoolTerminalFixture()
        transport.initialOutput = TerminalOutput(cursor: 1, data: "initial screen")
        transport.holdImmediatePoll = true
        let pool = WarmSessionPool(cache: cache, makeTransport: { _ in transport })
        defer { pool.reset() }

        pool.prewarm(sessionIDs: ids, store: store)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertTrue(transport.opened.isEmpty)
        XCTAssertEqual(pool.peekModels(for: ids[2], store: store).terminal.cachedPreviewText, "third terminal preview")

        let foreground = pool.activate(sessionID: ids[0], store: store).terminal
        try await waitUntil { transport.polls["connection-1"] != nil }
        let surface = pool.terminalSurface(for: foreground)
        pool.prune(validSessionIDs: [])
        XCTAssertTrue(pool.terminalSurface(for: foreground) === surface)
        await apply(cached, to: store)
        pool.prewarm(sessionIDs: ids, store: store)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(transport.opened, [ids[0]])
        XCTAssertTrue(transport.closed.isEmpty)

        transport.output("", connectionID: "connection-1", cursor: 1)
        try await waitUntil { transport.polls["connection-2"] != nil }
        await apply(cached, to: store, revision: 2)
        pool.prewarm(sessionIDs: ids, store: store)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(transport.opened, Array(ids.prefix(2)))
        XCTAssertEqual(transport.polls.count, 2)
    }

    func testRelayDefersForegroundAndBackgroundAgentPollsUntilImmediateCatchUp() async throws {
        let (store, network) = try await relayStoreWithAgentPolling()
        let ids = store.snapshot.sessions.map(\.id)
        let transport = PoolTerminalFixture()
        transport.holdNextOpen = true
        transport.holdImmediatePoll = true
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { transport.finishOpen(); pool.reset() }

        let foreground = pool.activate(sessionID: ids[0], store: store)
        pool.prewarm(sessionIDs: [ids[1]], store: store)
        try await waitUntil { transport.pendingOpen != nil }
        XCTAssertTrue(network.requests.isEmpty)
        transport.finishOpen()
        try await waitUntil { transport.polls["connection-1"] != nil }
        XCTAssertEqual(transport.pollRequests.first?.immediate, true)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertTrue(network.requests.isEmpty)
        XCTAssertEqual(transport.opened, [ids[0]])

        transport.output("", connectionID: "connection-1", cursor: 0)
        try await waitUntil {
            ids.prefix(2).allSatisfy { id in network.requests.contains { $0.contains(#""sessionId":"\#(id)""#) } }
                && transport.opened == Array(ids.prefix(2))
        }
        XCTAssertEqual(foreground.terminal.connectionState, .connected(transport: "ssh"))
        XCTAssertTrue(transport.pollRequests.contains(.init(connectionID: "connection-1", cursor: 0, immediate: false)))
        XCTAssertNotNil(transport.polls["connection-1"])
    }

    func testRelayShowingChatStartsForegroundAgentWhileTerminalCatchUpIsPending() async throws {
        let (store, network) = try await relayStoreWithAgentPolling()
        let ids = store.snapshot.sessions.map(\.id)
        let transport = PoolTerminalFixture()
        transport.holdImmediatePoll = true
        let pool = WarmSessionPool(makeTransport: { _ in transport })
        defer { pool.reset() }

        let foreground = pool.activate(sessionID: ids[0], store: store)
        pool.prewarm(sessionIDs: [ids[1]], store: store)
        try await waitUntil { transport.polls["connection-1"] != nil }
        XCTAssertTrue(network.requests.isEmpty)
        pool.setChatVisible(true, terminal: foreground.terminal)
        try await waitUntil { foreground.agent.transcript.cursor == "cached" }

        XCTAssertEqual(foreground.terminal.connectionState, .connecting)
        XCTAssertEqual(transport.pollRequests, [.init(connectionID: "connection-1", cursor: 0, immediate: true)])
        XCTAssertEqual(transport.opened, [ids[0]])
        XCTAssertTrue(network.requests.allSatisfy { $0.contains(#""sessionId":"\#(ids[0])""#) })
    }

    func testForegroundOpenUsesFreeSlotWhileEvictedOpenIsStillPending() async throws {
        let transport = PoolTerminalFixture()
        let pool = WarmSessionPool(capacity: 3, makeTransport: { _ in transport })
        defer { transport.finishOpen(); pool.reset() }
        let store = try await connectedStore()
        let ids = store.snapshot.sessions.map(\.id)
        transport.holdNextOpen = true
        pool.prewarm(sessionIDs: [ids[0], ids[1]], store: store)
        try await waitUntil { transport.pendingOpen != nil && transport.opened.count == 2 }
        pool.prewarm(sessionIDs: [ids[1]], store: store)
        pool.prune(validSessionIDs: Set(ids.dropFirst()))

        let foreground = pool.activate(sessionID: ids[2], store: store)
        try await waitUntil { foreground.terminal.connected }
        XCTAssertTrue(transport.closed.isEmpty)
        transport.finishOpen()
        try await waitUntil { transport.closed == ["connection-1"] }
    }

    func testColdPeekReturnsBeforeAsynchronousPreviewHydration() async throws {
        let store = try await connectedStore()
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory)
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let key = SessionInstantCache.Key(pairingKey: try XCTUnwrap(store.macClient).credentials.pairingCacheKey, sessionID: id,
                                          hostID: store.session(id)?.hostID)
        var transcript = AgentTranscript()
        try transcript.apply([
            "available": .bool(true), "identity": .string("agent"), "cursor": .string("live-cursor"),
            "events": .array([["id": .string("old"), "kind": .string("assistant"), "text": .string("cached chat")]]),
        ])
        cache.storeChat(transcript, for: key)
        cache.storeTerminal("cached CLI", for: key)
        await cache.waitForWrites()

        let fixture = PoolTerminalFixture()
        let pool = WarmSessionPool(cache: SessionInstantCache(directory: directory), makeTransport: { _ in fixture })
        defer { pool.reset() }
        let start = ContinuousClock.now
        let models = pool.peekModels(for: id, store: store)
        XCTAssertNil(models.terminal.cachedPreviewText)
        print("Wave 2 cold peek: \(start.duration(to: .now))")
        try await waitUntil { models.terminal.cachedPreviewText == "cached CLI" }
        XCTAssertEqual(models.agent.transcript.entries.map(\.text), ["cached chat"])
        XCTAssertEqual(models.agent.cachedBlocks.count, 1)
        XCTAssertTrue(models.agent.showingCachedPreview)
        XCTAssertTrue(fixture.opened.isEmpty)
        XCTAssertTrue(pool.activate(sessionID: id, store: store).terminal === models.terminal)

        try await models.agent.applyTranscriptPage([
            "available": .bool(true), "identity": .string("agent"), "cursor": .string("first"), "hasMore": .bool(true),
            "events": .array([["id": .string("earlier"), "kind": .string("user"), "text": .string("earlier page")]]),
        ])
        XCTAssertEqual(models.agent.transcript.entries.map(\.text), ["cached chat"])
        try await models.agent.applyTranscriptPage([
            "available": .bool(true), "identity": .string("agent"), "cursor": .string("latest"),
            "events": .array([["id": .string("old"), "kind": .string("assistant"), "text": .string("live chat")]]),
        ])
        XCTAssertEqual(models.agent.transcript.entries.map(\.text), ["earlier page", "live chat"])
        XCTAssertFalse(models.agent.showingCachedPreview)
    }

    func testResumeStatePersistsWithPreviewAndColdOpenRequestsFullScreen() async throws {
        let store = try await connectedStore()
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory)
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let key = SessionInstantCache.Key(pairingKey: try XCTUnwrap(store.macClient).credentials.pairingCacheKey, sessionID: id,
                                          hostID: store.session(id)?.hostID)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(#"{"terminalText":"old preview"}"#.utf8).write(to: directory.appending(path: key.fileName))
        let old = await cache.loadAsync(key)
        XCTAssertEqual(old.terminalText, "old preview")
        XCTAssertNil(cache.peekMemory(key)?.terminalResume)
        let state = SessionInstantCache.TerminalResumeState(attachmentId: "persisted", generation: "old-generation",
                                                           lastCursor: 42, savedAt: Date())
        cache.storeTerminalResume(state, for: key)
        cache.storeTerminal("latest preview", for: key)
        await cache.waitForWrites()

        let reloaded = SessionInstantCache(directory: directory)
        let resumed = await reloaded.loadResume(key)
        XCTAssertEqual(resumed, state)
        XCTAssertNil(reloaded.peekMemory(key))
        let transport = PoolTerminalFixture()
        transport.initialOutput = TerminalOutput(cursor: 43, data: "complete screen", reset: true)
        let pool = WarmSessionPool(cache: reloaded, makeTransport: { _ in transport })
        defer { pool.reset() }
        let model = pool.activate(sessionID: id, store: store).terminal
        try await waitUntil { model.recentOutput == "complete screen" }
        let request = try XCTUnwrap(transport.openRequests.first)
        XCTAssertEqual(request.attachmentId, state.attachmentId)
        XCTAssertNil(request.lastCursor)
        XCTAssertNil(request.generation)

        pool.reset()
        reloaded.clearTerminalResume(for: key)
        await reloaded.waitForWrites()
        let cleared = await SessionInstantCache(directory: directory).loadAsync(key)
        XCTAssertNil(cleared.terminalResume)
        XCTAssertEqual(cleared.terminalText, "latest preview")
    }

    private func lookup(_ id: String, in pool: WarmSessionPool) -> (terminal: LiveTerminalModel, agent: AgentSessionModel) {
        pool.models(for: id, client: nil, instanceID: nil)
    }

    private func client(relay: RelayEndpointConfig? = nil) -> MacClient {
        MacClient(credentials: PairedMac(baseURL: URL(string: "https://127.0.0.1:9999")!,
            fingerprint: String(repeating: "a", count: 64), token: "test", name: "Test Mac", deviceID: "test", relay: relay))
    }

    private func connectedStore() async throws -> WorkspaceStore {
        let store = WorkspaceStore()
        let workspace = onlineWorkspace(from: store)
        try await store.connect(to: client(), persistence: PoolMemoryPersistence())
        await apply(workspace, to: store)
        return store
    }

    private func relayStoreWithAgentPolling() async throws -> (WorkspaceStore, AgentPollFixture) {
        let store = WorkspaceStore()
        let workspace = onlineWorkspace(from: store)
        let network = try AgentPollFixture(workspace: workspace)
        let relay = RelayEndpointConfig(serverID: "test", macPublicKey: "unused", relayURL: URL(string: "wss://relay.example")!,
                                        relayFingerprint: nil, relayAccessToken: "test")
        let credentials = client(relay: relay).credentials
        let transport = PinnedHTTPTransport(origin: credentials.baseURL, fingerprint: credentials.fingerprint,
                                            pool: PinnedConnectionPool()) { _, _, _ in network.connection() }
        try await store.connect(to: MacClient(credentials: credentials, transport: transport), persistence: PoolMemoryPersistence())
        await apply(workspace, to: store, capabilities: ["mobile:session-chat"])
        return (store, network)
    }

    private func onlineWorkspace(from store: WorkspaceStore) -> WorkspaceSnapshot {
        var workspace = store.snapshot
        for index in workspace.hosts.indices { workspace.hosts[index].online = true }
        return workspace
    }

    private func apply(_ workspace: WorkspaceSnapshot, to store: WorkspaceStore, revision: UInt64 = 1,
                       instance: String? = "initial", capabilities: [String] = []) async {
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Test Mac", version: "test", protocol: 1,
                                capabilities: capabilities, sync: instance.map { MacWorkspaceStamp(instanceID: $0, revision: revision) })
        })
    }

    private func waitUntil(timeout: Int = 2, _ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + .seconds(timeout)
        while ContinuousClock.now < deadline {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("Timed out waiting for the session lifecycle", file: file, line: line)
        throw CancellationError()
    }
}

private final class AgentPollFixture: @unchecked Sendable {
    private struct Reply: Encodable {
        var result: JSONValue
        var workspace: WorkspaceSnapshot
        var sync: JSONValue = ["instanceID": .string("initial"), "revision": .number(1)]
    }

    private let lock = NSLock()
    private let response: Data
    private var messages: [String] = []
    private var cancelled = false

    var requests: [String] { lock.withLock { messages } }
    var heldReadCancelled: Bool { lock.withLock { cancelled } }

    init(workspace: WorkspaceSnapshot) throws {
        let page: JSONValue = [
            "available": .bool(true), "identity": .string("agent"), "cursor": .string("cached"),
            "events": .array([["id": .string("1"), "kind": .string("assistant"), "text": .string("kept")]]),
        ]
        let body = try JSONEncoder().encode(Reply(result: page, workspace: workspace))
        response = Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8) + body
    }

    func connection() -> any PinnedConnection { Connection(fixture: self) }

    private final class Connection: PinnedConnection, @unchecked Sendable {
        let fixture: AgentPollFixture
        var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)?
        var unsatisfiedReason: NWPath.UnsatisfiedReason? { nil }
        private var holdsRead = false

        init(fixture: AgentPollFixture) { self.fixture = fixture }

        func start(queue: DispatchQueue) { stateUpdateHandler?(.ready) }
        func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
            fixture.lock.withLock {
                fixture.messages.append(String(decoding: data, as: UTF8.self))
                holdsRead = fixture.messages.count > 1
            }
            completion(nil)
        }
        func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
            if !fixture.lock.withLock({ holdsRead }) { completion(fixture.response, false, nil) }
        }
        func cancel() {
            fixture.lock.withLock { if holdsRead { fixture.cancelled = true } }
        }
    }
}

@MainActor private final class PoolMemoryPersistence: WorkspacePersistence {
    private let document: WorkspaceDocument?

    init(document: WorkspaceDocument? = nil) { self.document = document }

    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { document }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
}

@MainActor private final class PoolTerminalFixture: LiveTerminalTransport {
    struct OpenRequest {
        let requestID: String
        let attachmentId: String?
        let lastCursor: Int?
        let generation: String?
    }

    struct PollRequest: Equatable {
        let connectionID: String
        let cursor: Int
        let immediate: Bool
    }

    private(set) var opened: [String] = []
    private(set) var openRequests: [OpenRequest] = []
    private(set) var closed: Set<String> = []
    private(set) var events: [String] = []
    private(set) var polls: [String: CheckedContinuation<TerminalOutput, Error>] = [:]
    private(set) var pollRequests: [PollRequest] = []
    private(set) var pendingOpen: CheckedContinuation<Void, Never>?
    var holdNextOpen = false
    var holdImmediatePoll = false
    var initialOutput: TerminalOutput?
    var resumeDelta: TerminalOutput?
    var openFailures: [MacError] = []

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened {
        try await openTerminal(hostID: hostID, sessionID: sessionID, columns: columns, rows: rows,
                               requestID: UUID().uuidString, attachmentId: nil, lastCursor: nil, generation: nil)
    }

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int, requestID: String,
                      attachmentId: String?, lastCursor: Int?, generation: String?) async throws -> TerminalOpened {
        opened.append(sessionID)
        openRequests.append(OpenRequest(requestID: requestID, attachmentId: attachmentId, lastCursor: lastCursor, generation: generation))
        let id = "connection-\(opened.count)"
        events.append("open:\(id)")
        if !openFailures.isEmpty { throw openFailures.removeFirst() }
        if holdNextOpen {
            holdNextOpen = false
            await withCheckedContinuation { pendingOpen = $0 }
        }
        let delta = lastCursor == nil ? nil : resumeDelta
        return TerminalOpened(connectionId: id, transport: "ssh", initialOutput: delta ?? initialOutput,
                              attachmentId: attachmentId, generation: "test-generation", resumed: delta != nil)
    }

    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput {
        try await pollTerminal(connectionID, cursor: cursor, immediate: false)
    }

    func pollTerminal(_ connectionID: String, cursor: Int, immediate: Bool) async throws -> TerminalOutput {
        guard !closed.contains(connectionID) else { throw CancellationError() }
        try Task.checkCancellation()
        pollRequests.append(PollRequest(connectionID: connectionID, cursor: cursor, immediate: immediate))
        if immediate && !holdImmediatePoll { return TerminalOutput(cursor: cursor, data: "") }
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { polls[connectionID] = $0 }
        } onCancel: {
            Task { @MainActor in self.cancelPoll(connectionID) }
        }
    }

    func closeTerminal(_ connectionID: String) async {
        closed.insert(connectionID)
        events.append("close:\(connectionID)")
        cancelPoll(connectionID)
    }

    func writeTerminal(_ connectionID: String, data: String) async throws {}
    func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws {}

    func finishOpen() {
        pendingOpen?.resume()
        pendingOpen = nil
    }

    func output(_ data: String, connectionID: String, cursor: Int = 1) {
        polls.removeValue(forKey: connectionID)?.resume(returning: TerminalOutput(cursor: cursor, data: data))
    }

    func failPoll(_ connectionID: String, error: any Error) {
        polls.removeValue(forKey: connectionID)?.resume(throwing: error)
    }

    private func cancelPoll(_ connectionID: String) {
        polls.removeValue(forKey: connectionID)?.resume(throwing: CancellationError())
    }
}

extension WarmSessionPoolTests {
    func testInFlightQueueHeadSurvivesSixthCandidateAndPressure() {
        let pool = WarmSessionPool(capacity: 5)
        let sending = lookup("one", in: pool)
        sending.agent.inFlightID = "reserved"
        for index in 2...6 { _ = lookup(String(index), in: pool) }
        XCTAssertTrue(sending.agent === lookup("one", in: pool).agent)
        pool.handleMemoryWarning()
        XCTAssertTrue(sending.agent === lookup("one", in: pool).agent)
        sending.agent.inFlightID = nil
        sending.agent.deliveryFinished?()
        XCTAssertFalse(sending.agent === lookup("one", in: pool).agent)
    }
}
