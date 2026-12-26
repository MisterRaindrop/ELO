import Foundation
import Network
import Testing
@testable import MoshiCore

struct MacPushEventTests {
    @Test func parsesSplitUTF8AndMultipleLinesBeforeTheHTTPChunkEnds() async throws {
        let payload = Data("""
            {"type":"hello","ts":12.5}

            {"type":"ping"}\r
            {"type":"daily-chat","chatId":"猫","revision":17}
            """.appending("\n").utf8)
        let head = Data("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n\(String(payload.count, radix: 16))\r\n".utf8)
        let split = try #require(payload.firstIndex(of: 0xe7)) + 1
        let connection = TestPinnedConnection(.scripted([
            head + payload.prefix(8),
            Data(payload[8..<split]),
            Data(payload[split...]),
            Data("\r\n0\r\n\r\n".utf8),
        ]))
        let client = phase2Client(using: { _, _, _ in connection })
        let stream = try await client.openEventStream()
        let request = String(decoding: try #require(connection.sent.first), as: UTF8.self)
        #expect(request.hasPrefix("GET /v1/events HTTP/1.1\r\n"))
        #expect(request.contains("\r\nAccept: application/x-ndjson\r\n"))
        #expect(request.contains("\r\nAuthorization: Bearer test-token\r\n"))
        var events = stream.makeAsyncIterator()
        let hello = try #require(await events.next())
        #expect(hello.type == "hello" && hello.ts == 12.5)
        #expect(try await events.next()?.type == "ping")
        #expect(connection.receiveCount == 2)
        let chat = try #require(await events.next())
        #expect(chat.type == "daily-chat" && chat.chatId == "猫" && chat.revision == 17)
        #expect(connection.receiveCount == 3)
        #expect(try await events.next() == nil)
        #expect(connection.cancelCount == 1)
    }

    @Test func rejectsOversizedLineAcrossReceivesAndClosesTheConnection() async throws {
        let first = Data(repeating: 0x7b, count: 32 * 1024)
        let second = Data(repeating: 0x20, count: 32 * 1024 + 1)
        let connection = TestPinnedConnection(.scripted([eventHeaders + first, second]))
        let stream = try await phase2Client(using: { _, _, _ in connection }).openEventStream()
        var events = stream.makeAsyncIterator()
        await #expect(throws: MacError.invalidResponse) { try await events.next() }
        try await waitForPhase2 { connection.cancelCount == 1 }
    }

    @Test func cancellationClosesPendingEventRead() async throws {
        let connection = TestPinnedConnection(.scripted([eventHeaders]))
        let stream = try await phase2Client(using: { _, _, _ in connection }).openEventStream()
        let consumer = Task {
            for try await _ in stream {}
        }
        try await waitForPhase2 { connection.receiveCount == 2 }
        consumer.cancel()
        await #expect(throws: CancellationError.self) { try await consumer.value }
        try await waitForPhase2 { connection.cancelCount == 1 }
    }

    @Test func droppingUnconsumedEventStreamClosesItsSocket() async throws {
        let connection = TestPinnedConnection(.scripted([eventHeaders]))
        _ = try await phase2Client(using: { _, _, _ in connection }).openEventStream()
        try await waitForPhase2 { connection.cancelCount == 1 }
        #expect(connection.receiveCount == 1)
    }

    @Test func establishedDirectStreamFailureDemotesRouteForTheNextOpen() async throws {
        // The fixed body declares an additional byte so the final frame fails
        // as a network reset after the first event was delivered.
        let direct = TestPinnedConnection(.streamResetAfterHeaders(
            Data("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nContent-Length: 18\r\n\r\n{\"type\":\"hello\"}\n".utf8)
        ))
        let primary = TestPinnedConnection(.scripted([eventResponse("{\"type\":\"hello\"}\n")]))
        let endpoint = DirectEndpoint(url: URL(string: "https://192.168.1.2:8443")!, fingerprint: phase2Pin, kind: .lan)
        let controller = DualPathController(monitorNetwork: false, makeTransport: { endpoint in
            PinnedHTTPTransport(origin: endpoint.url, fingerprint: endpoint.fingerprint, makeConnection: { _, _, _ in direct })
        }, probe: { _, _ in 7 })
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller)
        await client.updateDirectEndpoints([endpoint])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
        let stream = try await client.openEventStream()
        var events = stream.makeAsyncIterator()
        #expect(try await events.next()?.type == "hello")
        await #expect(throws: NWError.posix(.ECONNRESET)) { try await events.next() }
        #expect(await client.routeStatus.kind == .relay)
        #expect(!primary.started)
        let replacement = try await client.openEventStream()
        var replacementEvents = replacement.makeAsyncIterator()
        #expect(try await replacementEvents.next()?.type == "hello")
        #expect(primary.sent.count == 1)
    }

    @Test @MainActor func storeWaitsForCapabilityDispatchesEventsAndStopsOnDisconnect() async throws {
        let events = TestPinnedConnection(.scripted([eventHeaders + Data("""
            {"type":"hello"}
            {"type":"ping"}
            {"type":"bot"}
            {"type":"daily-chat","chatId":"a"}
            {"type":"daily-chat","chatId":"b"}
            {"type":"daily-chat","chatId":"a"}
            {"type":"daily-chat"}
            {"type":"workspace","revision":2}
            """.appending("\n").utf8)]))
        let snapshot = TestPinnedConnection(.scripted([try snapshotPacket(name: "Updated by push")]))
        let connections = PushTestConnections([events, snapshot])
        let client = phase2Client(using: { _, _, _ in connections.next() })
        let store = WorkspaceStore()
        try await store.connect(to: client, persistence: PushTestPersistence())
        let worker = Task { await store.runEventStream() }
        defer { worker.cancel() }
        await Task.yield()
        #expect(!events.started)
        #expect(!store.isEventStreamConnected)
        await store.refreshRemote(using: { snapshotResponse() })
        try await waitForPhase2 { store.macName == "Updated by push" && events.receiveCount == 2 }
        #expect(store.isEventStreamConnected)
        #expect(store.botEventVersion == 2)
        #expect(store.dailyChatEventVersion == 5)
        #expect(store.unscopedDailyChatEventVersion == 2)
        #expect(store.dailyChatEventVersions == ["a": 2, "b": 1])
        #expect(String(decoding: try #require(snapshot.sent.first), as: UTF8.self).hasPrefix("GET /v1/snapshot HTTP/1.1\r\n"))
        try await store.disconnect(removingCredentials: {})
        await worker.value
        #expect(events.cancelCount == 1)
        #expect(!store.isEventStreamConnected)
        #expect(store.activeRoute == TransportRouteStatus(kind: .direct))
        #expect(store.botEventVersion == 0 && store.dailyChatEventVersion == 0)
        #expect(store.dailyChatEventVersions.isEmpty)
    }

    @Test @MainActor func storeBacksOffOnStreamExitAndResetsDelayAfterHello() async throws {
        let failed = eventResponse("{\"type\":\"ping\"}\n")
        let hello = eventResponse("{\"type\":\"hello\"}\n")
        let responses = Array(repeating: failed, count: 6) + [hello, try snapshotPacket(name: "Caught up"), failed]
        let connections = PushTestConnections(responses.map { TestPinnedConnection(.scripted([$0])) })
        let delays = PushRetryDelays()
        let store = WorkspaceStore()
        try await store.connect(to: phase2Client(using: { _, _, _ in connections.next() }), persistence: PushTestPersistence())
        await store.refreshRemote(using: { snapshotResponse() })
        let worker = Task {
            await store.runEventStream(reconnectSleep: { delay in
                let attempt = await delays.record(delay)
                if attempt == 7 { try await waitForPhase2 { connections.count == 8 } }
                if attempt == 8 { try await Task.sleep(for: .seconds(30)) }
            })
        }
        defer { worker.cancel() }
        try await waitForPhase2 { await delays.values.count == 8 }
        #expect(await delays.values == [1, 2, 4, 8, 15, 15, 1, 2].map { Duration.seconds($0) })
        #expect(!store.isEventStreamConnected)
        worker.cancel()
        await worker.value
        #expect(connections.count == responses.count)
    }

    @Test @MainActor func capabilityRemovalClosesTheSubscriptionAndRestorationOpensIt() async throws {
        let initial = TestPinnedConnection(.scripted([eventHeaders + Data("{\"type\":\"hello\"}\n".utf8)]))
        let replacement = TestPinnedConnection(.scripted([eventHeaders + Data("{\"type\":\"hello\"}\n".utf8)]))
        let connections = PushTestConnections([initial,
            TestPinnedConnection(.scripted([try snapshotPacket(name: "Initial")])),
            replacement,
            TestPinnedConnection(.scripted([try snapshotPacket(name: "Restored")]))])
        let store = WorkspaceStore()
        try await store.connect(to: phase2Client(using: { _, _, _ in connections.next() }), persistence: PushTestPersistence())
        await store.refreshRemote(using: { snapshotResponse() })
        let worker = Task { await store.runEventStream() }
        defer { worker.cancel() }
        // The name arrives before refreshRemote finishes synchronizing the route. A refresh
        // injected before that finishes is coalesced and never delivers the capability removal.
        try await waitForPhase2 {
            store.isEventStreamConnected && initial.receiveCount == 2 && store.macName == "Initial" && !store.isRefreshing
        }
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: store.snapshot, name: "Test Mac", version: "test", protocol: 1, capabilities: [])
        })
        try await waitForPhase2 { !store.isEventStreamConnected && initial.cancelCount == 1 }
        #expect(!replacement.started)
        await store.refreshRemote(using: { snapshotResponse() })
        try await waitForPhase2 { store.isEventStreamConnected && replacement.receiveCount == 2 }
        worker.cancel()
        await worker.value
        #expect(!store.isEventStreamConnected)
        #expect(replacement.cancelCount == 1)
    }

    @Test @MainActor func storeWatchesRouteChangesEvenWithoutEventCapability() async throws {
        let endpoint = DirectEndpoint(url: URL(string: "https://192.168.1.2:8443")!, fingerprint: phase2Pin, kind: .lan)
        let direct = TestPinnedConnection(.failed)
        let primary = PushTestConnections([
            TestPinnedConnection(.scripted([try snapshotPacket(name: "Mac", capabilities: [], endpoints: [endpoint])])),
            TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data("{}".utf8))])),
        ])
        let controller = DualPathController(monitorNetwork: false, makeTransport: { endpoint in
            PinnedHTTPTransport(origin: endpoint.url, fingerprint: endpoint.fingerprint, makeConnection: { _, _, _ in direct })
        }, probe: { _, _ in 10 })
        let client = phase2Client(using: { _, _, _ in primary.next() }, dualPath: controller)
        let store = WorkspaceStore()
        try await store.connect(to: client, persistence: PushTestPersistence())
        #expect(store.activeRoute.kind == .relay)
        let worker = Task { await store.runEventStream() }
        defer { worker.cancel() }
        await store.refreshRemote()
        try await waitForPhase2 { store.activeRoute == TransportRouteStatus(kind: .lan, latencyMs: 10) }
        #expect(!store.isEventStreamConnected)
        _ = try await client.mobileFeature(.notificationStatus)
        try await waitForPhase2 { store.activeRoute.kind == .relay }
        #expect(primary.count == 2)
        worker.cancel()
        await worker.value
    }
}

private let eventHeaders = Data("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n\r\n".utf8)

private func eventResponse(_ lines: String) -> Data {
    scriptedHTTPResponse(body: Data(lines.utf8), headers: "Content-Type: application/x-ndjson\r\n")
}

private func snapshotResponse() -> MacSnapshotResponse {
    MacSnapshotResponse(workspace: PreviewData.workspace(), name: "Test Mac", version: "test",
                        protocol: 1, capabilities: ["mobile:events"])
}

private func snapshotPacket(name: String, capabilities: [String] = ["mobile:events"], endpoints: [DirectEndpoint] = []) throws -> Data {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .secondsSince1970
    let workspace = String(decoding: try encoder.encode(PreviewData.workspace()), as: UTF8.self)
    let capabilities = String(decoding: try encoder.encode(capabilities), as: UTF8.self)
    let endpoints = String(decoding: try encoder.encode(endpoints), as: UTF8.self)
    let response = """
        {"workspace":\(workspace),"name":"\(name)","version":"test","protocol":1,
         "capabilities":\(capabilities),"directEndpoints":\(endpoints)}
        """
    return scriptedHTTPResponse(body: Data(response.utf8))
}

@MainActor private final class PushTestPersistence: WorkspacePersistence {
    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
}

private final class PushTestConnections: @unchecked Sendable {
    private let connections: [TestPinnedConnection]
    private let lock = NSLock()
    private var index = 0

    init(_ connections: [TestPinnedConnection]) { self.connections = connections }
    var count: Int { lock.withLock { index } }

    func next() -> TestPinnedConnection {
        lock.withLock {
            defer { index += 1 }
            return index < connections.count ? connections[index] : TestPinnedConnection(.failed)
        }
    }
}

private actor PushRetryDelays {
    private(set) var values: [Duration] = []

    func record(_ delay: Duration) -> Int {
        values.append(delay)
        return values.count
    }
}
