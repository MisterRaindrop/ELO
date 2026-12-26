import Foundation
import Testing
@testable import MoshiCore

struct MacClientTests {
    @Test(arguments: ["A+B.txt", "A B.txt"])
    func fileTransferNamesRoundTripThroughFormDecoding(name: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appending(path: name)
        try Data([1]).write(to: file)
        let upload = TestPinnedConnection(.scripted([scriptedHTTPResponse()]))
        let download = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data([1]))]))
        try await scriptedMacClient(using: upload).uploadFile(file, hostID: "h", directory: "/a+b")
        let path = "/a+b/\(name)"
        let result = try await scriptedMacClient(using: download).downloadFile(hostID: "h", path: path)
        defer { try? FileManager.default.removeItem(at: result.deletingLastPathComponent()) }

        func query(_ connection: TestPinnedConnection) throws -> [URLQueryItem] {
            let request = String(decoding: try #require(connection.sent.first), as: UTF8.self)
            let target = try #require(request.split(separator: " ").dropFirst().first)
            // Form decoders translate raw '+' to space before percent-decoding.
            let encoded = target.replacingOccurrences(of: "+", with: "%20")
            return try #require(URLComponents(string: encoded)?.queryItems)
        }
        let items = try query(upload)
        #expect(items.contains(URLQueryItem(name: "name", value: name)))
        #expect(items.contains(URLQueryItem(name: "directory", value: "/a+b")))
        #expect(try query(download).contains(URLQueryItem(name: "path", value: path)))
    }

    @Test func opensAndReadsAnAuthenticatedTerminalStream() async throws {
        let first = terminalStreamFrame(1, cursor: 42, payload: Data("hello".utf8))
        let heartbeat = terminalStreamFrame(4, cursor: 42)
        let exit = terminalStreamFrame(3, cursor: 42, payload: Data([0, 0, 0, 7]))
        let body = first + heartbeat + exit
        let headers = Data("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n".utf8)
        let firstChunk = Data("5\r\n".utf8) + body.prefix(5) + Data("\r\n".utf8)
        let rest = Data("\(String(body.count - 5, radix: 16))\r\n".utf8) + body.dropFirst(5) + Data("\r\n0\r\n\r\n".utf8)
        let connection = TestPinnedConnection(.scripted([headers + firstChunk, rest]))
        let client = scriptedMacClient(using: connection)
        let stream = try await client.openTerminalStream("remote+id&x=y", cursor: 41)
        let request = String(decoding: try #require(connection.sent.first), as: UTF8.self)
        #expect(request.hasPrefix("GET /v1/terminal/stream?connectionID=remote%2Bid%26x%3Dy&cursor=41&resync=1 HTTP/1.1\r\n"))
        #expect(request.contains("\r\nAuthorization: Bearer token\r\n"))
        #expect(request.contains("\r\nAccept: application/octet-stream\r\n"))

        var iterator = stream.makeAsyncIterator()
        #expect(try await iterator.next() == .data(cursor: 42, text: "hello", truncated: false))
        #expect(try await iterator.next() == .heartbeat(cursor: 42))
        #expect(try await iterator.next() == .exit(cursor: 42, exitCode: 7))
        #expect(try await iterator.next() == nil)
        #expect(connection.cancelCount == 1)
    }

    @Test func terminalStreamFallsBackWhenTheDirectOpenFails() async throws {
        let direct = TestPinnedConnection(.resetAfterRequest)
        let response = scriptedHTTPResponse(body: terminalStreamFrame(5, cursor: 3),
                                            headers: "Content-Type: application/octet-stream\r\n")
        let primary = TestPinnedConnection(.scripted([response]))
        let endpoint = DirectEndpoint(url: URL(string: "https://192.168.1.2:8443")!, fingerprint: phase2Pin, kind: .lan)
        let controller = DualPathController(monitorNetwork: false, makeTransport: { endpoint in
            PinnedHTTPTransport(origin: endpoint.url, fingerprint: endpoint.fingerprint, makeConnection: { _, _, _ in direct })
        }, probe: { _, _ in 7 })
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller)
        await client.updateDirectEndpoints([endpoint])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }

        let stream = try await client.openTerminalStream("remote", cursor: 3, resync: false)
        var iterator = stream.makeAsyncIterator()
        #expect(try await iterator.next() == .gapError(cursor: 3))
        #expect(try await iterator.next() == nil)
        let prefix = "GET /v1/terminal/stream?connectionID=remote&cursor=3 HTTP/1.1\r\n"
        #expect(String(decoding: try #require(direct.sent.first), as: UTF8.self).hasPrefix(prefix))
        #expect(String(decoding: try #require(primary.sent.first), as: UTF8.self).hasPrefix(prefix))
        #expect(await client.routeStatus.kind == .relay)
    }

    @Test func terminalStreamCancellationClosesAnInFlightRead() async throws {
        let headers = Data("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\r\n".utf8)
        let connection = TestPinnedConnection(.scripted([headers]))
        let stream = try await scriptedMacClient(using: connection).openTerminalStream("remote", cursor: 0)
        let consumer = Task {
            for try await _ in stream {}
        }
        defer { consumer.cancel() }
        try await waitForPhase2 { connection.receiveCount == 2 }
        consumer.cancel()
        await #expect(throws: CancellationError.self) { try await consumer.value }
        try await waitForPhase2 { connection.cancelCount == 1 }
    }

    @Test(arguments: [401, 403, 404]) func terminalStreamPreservesHTTPStatus(_ status: Int) async {
        let connection = TestPinnedConnection(.scripted([scriptedHTTPResponse(status: status)]))
        await #expect(throws: MacError.http(statusCode: status, code: nil, message: "Mac 请求失败（\(status)）")) {
            try await scriptedMacClient(using: connection).openTerminalStream("remote", cursor: 0)
        }
    }

    @Test func droppingAnUnreadTerminalStreamClosesItsSocket() async throws {
        let headers = Data("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\r\n".utf8)
        let connection = TestPinnedConnection(.scripted([headers]))
        _ = try await scriptedMacClient(using: connection).openTerminalStream("remote", cursor: 0)
        try await waitForPhase2 { connection.cancelCount == 1 }
        #expect(connection.receiveCount == 1)
    }

    @Test func terminalStreamRejectsAnEOFInTheMiddleOfAFrame() async throws {
        let payload = terminalStreamFrame(1, cursor: 1, payload: Data("hello".utf8)).dropLast()
        let response = scriptedHTTPResponse(body: payload, headers: "Content-Type: application/octet-stream\r\n")
        let connection = TestPinnedConnection(.scripted([response]))
        let stream = try await scriptedMacClient(using: connection).openTerminalStream("remote", cursor: 0)
        var iterator = stream.makeAsyncIterator()
        await #expect(throws: MacError.invalidResponse) { try await iterator.next() }
        #expect(connection.cancelCount == 1)
    }

    @Test func conditionalSnapshotHandlesTaggedUntaggedAndUnchangedResponses() async throws {
        let workspace = PreviewData.workspace(now: Date(timeIntervalSince1970: 1_700_000_000))
        let first = try scriptedSnapshotResponse(workspace, revision: 1, etag: "W/\"first\"")
        let unchanged = scriptedHTTPResponse(status: 304, headers: "ETag: W/\"first\"\r\n")
        let untagged = try scriptedSnapshotResponse(workspace, revision: 2)
        let connection = TestPinnedConnection(.scripted([first, unchanged, untagged, unchanged]))
        let client = scriptedMacClient(using: connection)

        guard case let .updated(snapshot, etag) = try await client.snapshotIfModified(etag: nil) else {
            Issue.record("Expected a full snapshot")
            return
        }
        #expect(snapshot.workspace == workspace)
        #expect(snapshot.sync?.revision == 1)
        #expect(etag == "W/\"first\"")
        guard case .unchanged = try await client.snapshotIfModified(etag: etag) else {
            Issue.record("Expected a 304 to skip snapshot decoding")
            return
        }
        guard case let .updated(_, missingETag) = try await client.snapshotIfModified(etag: "") else {
            Issue.record("Expected an unconditional snapshot")
            return
        }
        #expect(missingETag == nil)
        await #expect(throws: MacError.server("Mac 请求失败（304）")) { try await client.snapshot() }
        let requests = connection.sent.map { String(decoding: $0, as: UTF8.self).lowercased() }
        try #require(requests.count == 4)
        #expect(requests[0].hasPrefix("get /v1/snapshot http/1.1\r\n"))
        #expect(!requests[0].contains("if-none-match:"))
        #expect(requests[1].contains("\r\nif-none-match: w/\"first\"\r\n"))
        #expect(!requests[2].contains("if-none-match:"))
        #expect(!requests[3].contains("if-none-match:"))
    }

    @Test func conditionalSnapshotStillChecksProtocolAndHTTPFailures() async throws {
        let unsupported = try scriptedSnapshotResponse(PreviewData.workspace(), revision: 1, protocolVersion: 2)
        let forbidden = scriptedHTTPResponse(status: 403, body: Data(#"{"code":"forbidden","error":"Denied"}"#.utf8))
        let connection = TestPinnedConnection(.scripted([unsupported, forbidden]))
        let client = scriptedMacClient(using: connection)
        await #expect(throws: MacError.protocolMismatch) { try await client.snapshotIfModified(etag: nil) }
        await #expect(throws: MacError.http(statusCode: 403, code: "forbidden", message: "Denied")) {
            try await client.snapshotIfModified(etag: "\"first\"")
        }
    }

    @Test @MainActor func typedCommandDecodesExactIntegersAndDatesOffMainThread() async throws {
        let workspace = PreviewData.workspace()
        let encodedWorkspace = String(decoding: try JSONEncoder().encode(workspace), as: UTF8.self)
        let body = Data("""
            {"result":{"id":18446744073709551615,"date":1234.5},"workspace":\(encodedWorkspace),"sync":{"instanceID":"bridge","revision":3}}
            """.utf8)
        let connection = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: body)]))
        let client = scriptedMacClient(using: connection)
        let response = try await client.command("daily-chat:snapshot", input: ["chatId": "chat"], requestID: "receipt",
                                                as: TypedResult.self)
        #expect(response.result.id == UInt64.max)
        #expect(response.result.date == Date(timeIntervalSince1970: 1234.5))
        #expect(!response.result.decodedOnMainThread)
        #expect(response.sync == WorkspaceSync(instanceID: "bridge", revision: 3))

        let request = String(decoding: try #require(connection.sent.first), as: UTF8.self)
        #expect(request.hasPrefix("POST /v1/command HTTP/1.1\r\n"))
        #expect(request.lowercased().contains("\r\nx-request-id: receipt\r\n"))
        let requestBody = try #require(request.components(separatedBy: "\r\n\r\n").last)
        let sent = try JSONDecoder().decode(JSONValue.self, from: Data(requestBody.utf8))
        #expect(sent == ["command": "daily-chat:snapshot", "input": ["chatId": "chat"], "requestId": "receipt"])
    }

    private struct TypedResult: Decodable, Sendable {
        let id: UInt64
        let date: Date
        let decodedOnMainThread: Bool

        private enum CodingKeys: String, CodingKey { case id, date }

        init(from decoder: any Decoder) throws {
            decodedOnMainThread = Thread.isMainThread
            let values = try decoder.container(keyedBy: CodingKeys.self)
            id = try values.decode(UInt64.self, forKey: .id)
            date = try values.decode(Date.self, forKey: .date)
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["MOSHI_TASK_TEST_INVITATION"] != nil))
    @MainActor func taskCreationSurvivesLocalWriteFailureAndRestart() async throws {
        let invitation = try PairingInvitation(try #require(ProcessInfo.processInfo.environment["MOSHI_TASK_TEST_INVITATION"]))
        let client = try await MacClient.pair(invitation, deviceName: "Task recovery Swift test")
        let directory = FileManager.default.temporaryDirectory.appending(path: "Moshi-task-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let disk = TaskTestPersistence(url: directory.appending(path: "cache.json"))
        var store = WorkspaceStore(); try await store.connect(to: client, persistence: disk); await store.refreshRemote()
        let draft = TaskCreationDraft(deviceID: client.credentials.deviceID, title: "  Swift retry  ", note: "note", stageID: "plan", priority: "high", repo: "/temporary/repository", completed: true, checklist: [], sessionID: "")
        await store.flushPersistence()
        disk.failAll = true
        await #expect(throws: (any Error).self) { try await store.createRemoteTask(draft) }
        #expect(store.preferences.pendingTaskCreation == nil)
        disk.failAll = false
        // The fixture commits the first request and then fails its response.
        await #expect(throws: (any Error).self) { try await store.createRemoteTask(draft) }
        #expect(try await disk.load()?.preferences.pendingTaskCreation == draft)
        let changed = TaskCreationDraft(deviceID: client.credentials.deviceID, title: "Changed", note: "", stageID: "plan", priority: "medium", repo: "", completed: false, checklist: [], sessionID: "")
        await #expect(throws: (any Error).self) { try await store.createRemoteTask(changed) }
        // Re-pairing changes the device scope: never replay the old draft as a
        // new device, even when its endpoint and certificate are unchanged.
        let repaired = MacClient(credentials: PairedMac(baseURL: client.credentials.baseURL, fingerprint: client.credentials.fingerprint, token: client.credentials.token, name: "Same temporary Mac", deviceID: "new-device"))
        try await store.connect(to: repaired, persistence: disk); await store.refreshRemote()
        await #expect(throws: (any Error).self) { try await store.createRemoteTask(draft) }
        // Actual JSON reload, then a failure clearing the receipt after success.
        store = WorkspaceStore(); try await store.connect(to: client, persistence: disk); await store.refreshRemote()
        #expect(store.preferences.pendingTaskCreation == draft)
        await store.flushPersistence()
        disk.failClear = true
        await #expect(throws: (any Error).self) { try await store.createRemoteTask(draft) }
        #expect(try await disk.load()?.preferences.pendingTaskCreation == draft)
        disk.failClear = false
        let id = try await store.createRemoteTask(draft)
        #expect(store.snapshot.tasks.count == 1)
        #expect(store.snapshot.tasks.first?.id == id)
        #expect(store.snapshot.tasks.first?.repo == "/temporary/repository")
        #expect(try await disk.load()?.preferences.pendingTaskCreation == nil)
        let broken = directory.appending(path: "broken.json"); try Data("not JSON".utf8).write(to: broken)
        await #expect(throws: (any Error).self) { try await store.connect(to: client, persistence: FileWorkspacePersistence(url: broken)) }
        await store.refreshRemote()
        await #expect(throws: (any Error).self) { try await store.createRemoteTask(changed) }
        #expect(try String(contentsOf: broken, encoding: .utf8) == "not JSON")
        try await store.repairRemoteCache()
        #expect(!store.cacheNeedsRepair)
        // Repair restores durable request receipts. Resubmitting the previously
        // confirmed request must still return its original task, never a copy.
        #expect(try await store.createRemoteTask(draft) == id)
        #expect(store.snapshot.tasks.count == 1)
        #expect(try await FileWorkspacePersistence(url: broken).load()?.preferences.pendingTaskCreation == nil)
        try await store.connect(to: client, persistence: disk)
        store.preferences.pendingTaskCreation = changed
        let second = MacClient(credentials: PairedMac(baseURL: client.credentials.baseURL, fingerprint: String(repeating: "e", count: 64), token: "unused", name: "Other Mac", deviceID: "other"))
        try await store.connect(to: second, persistence: MemoryPersistence())
        #expect(store.preferences.pendingTaskCreation == nil)
        #expect(store.snapshot.tasks.isEmpty)
        try await store.connect(to: client, persistence: disk)
        #expect(store.preferences.pendingTaskCreation == changed)
    }
    private func invitation(url: String = "https://100.100.1.2:48847", fingerprint: String = String(repeating: "a", count: 64)) -> String {
        var parts = URLComponents(); parts.scheme = "moshi"; parts.host = "pair"
        parts.queryItems = [URLQueryItem(name: "url", value: url), URLQueryItem(name: "fingerprint", value: fingerprint), URLQueryItem(name: "code", value: String(repeating: "b", count: 43))]
        return parts.string!
    }
    @Test func validatesPairingBoundary() throws {
        let value = try PairingInvitation(invitation())
        #expect(value.baseURL.appending(path: "/v1/pair").path == "/v1/pair")
        for url in ["http://100.100.1.2:48847", "https://example.com", "https://100.63.1.2", "https://100.128.1.2", "https://user:secret@100.100.1.2", "https://100.100.1.2/evil", "https://100.100.1.2?redirect=x"] {
            #expect(throws: MacError.invalidInvitation) { try PairingInvitation(invitation(url: url)) }
        }
        #expect(throws: MacError.invalidInvitation) { try PairingInvitation(invitation(fingerprint: "bad")) }
        #expect(throws: MacError.invalidInvitation) { try PairingInvitation(invitation() + "&code=duplicate") }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["MOSHI_TEST_INVITATION"] != nil))
    @MainActor func liveTLSBridge() async throws {
        let source = try #require(ProcessInfo.processInfo.environment["MOSHI_TEST_INVITATION"])
        let link = try PairingInvitation(source)
        let client = try await MacClient.pair(link, deviceName: "Swift isolated integration")
        let snapshot = try await client.snapshot()
        #expect(snapshot.protocol == 1)
        let stamp = try #require(snapshot.sync)
        #expect(!stamp.instanceID.isEmpty && stamp.revision > 0)
        #expect(snapshot.workspace.hosts.first?.name == "临时 Mac")
        #expect(snapshot.workspace.tasks.first?.title == "跨语言测试")
        let preview = MemoryPersistence(); let live = MemoryPersistence()
        let store = await WorkspaceStore(persistence: preview)
        store.preferences.appearance = .beige
        await store.flushPersistence()
        let before = preview.document
        try await store.connect(to: client, persistence: live)
        #expect(store.snapshot.tasks.isEmpty)
        await store.refreshRemote()
        #expect(store.snapshot.tasks.first?.id == "t")
        store.toggleFocus("t")
        await store.refreshRemote()
        #expect(store.preferences.focusedTaskIDs == ["t"])
        await store.flushPersistence()
        #expect(live.document?.preferences.focusedTaskIDs == ["t"])
        #expect(preview.document == before)
        #expect(snapshot.workspace.hosts.first?.preferredTransport == "mosh")
        try await store.saveHost(name: "临时 Mac", address: "127.0.0.1", username: "test", port: "22", hostID: "h", authKind: "private-key", privateKeyPassphrase: "temporary-test-passphrase")
        await store.flushPersistence()
        #expect(live.document?.snapshot.hosts.first?.preferredTransport == "mosh")
        let changed = try await client.command("task:create", input: ["title": "Swift operation"], requestID: "swift-once")
        #expect(changed.sync?.instanceID == stamp.instanceID)
        #expect(try #require(changed.sync?.revision) > stamp.revision)
        #expect(changed.result["title"].string == "Swift operation")
        #expect(changed.result["authRef"] == .null)
        let impatient = MacClient(credentials: client.credentials, requestTimeout: 0.25)
        let slowReply = try await impatient.command("mobile:discussion-send", input: ["text": "Delayed test reply"])
        #expect(slowReply.result["text"].string == "delayed assistant reply")
        do {
            _ = try await impatient.command("task:create", input: ["title": "slow ordinary operation"])
            Issue.record("Ordinary commands must retain their shorter timeout")
        } catch { #expect((error as? URLError)?.code == .timedOut) }
        let terminal = try await client.openTerminal(hostID: "h", sessionID: "s", columns: 100, rows: 30)
        let output = try await client.pollTerminal(terminal.connectionId, cursor: 0)
        #expect(output.data == "Hello 世界\r\n")
        do {
            let stream = try await client.openTerminalStream(terminal.connectionId, cursor: 0)
            var frames = stream.makeAsyncIterator()
            #expect(try await frames.next() == .data(cursor: output.cursor, text: output.data, truncated: false))
        }
        do {
            let stream = try await client.openTerminalStream(terminal.connectionId, cursor: output.cursor)
            var frames = stream.makeAsyncIterator()
            #expect(try await frames.next() == .heartbeat(cursor: output.cursor))
        }
        try await client.writeTerminal(terminal.connectionId, data: "echo hello\r\u{0}")
        try await client.resizeTerminal(terminal.connectionId, columns: 70, rows: 20)
        await client.closeTerminal(terminal.connectionId)
        let upload = FileManager.default.temporaryDirectory.appending(path: "moshi-test-\(UUID().uuidString).bin")
        try Data([0, 1, 2, 255]).write(to: upload)
        defer { try? FileManager.default.removeItem(at: upload) }
        try await client.uploadFile(upload, hostID: "h", directory: "/tmp")
        let downloaded = try await client.downloadFile(hostID: "h", path: "/tmp/test.bin")
        defer { try? FileManager.default.removeItem(at: downloaded.deletingLastPathComponent()) }
        #expect(try Data(contentsOf: downloaded) == Data([0, 1, 2, 255]))

        let wrongPin = MacClient(credentials: PairedMac(baseURL: client.credentials.baseURL, fingerprint: String(repeating: "0", count: 64), token: client.credentials.token, name: "", deviceID: ""))
        await #expect(throws: (any Error).self) { try await wrongPin.snapshot() }
        let wrongToken = MacClient(credentials: PairedMac(baseURL: client.credentials.baseURL, fingerprint: client.credentials.fingerprint, token: "invalid", name: "", deviceID: ""))
        await #expect(throws: (any Error).self) { try await wrongToken.snapshot() }

        let cacheDirectory = FileManager.default.temporaryDirectory.appending(path: "Moshi-TLS-cache-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: cacheDirectory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: cacheDirectory) }
        let cache = FileWorkspacePersistence(url: cacheDirectory.appending(path: "broken.json"))
        let bytes = Data("bad cache over real TLS".utf8); try bytes.write(to: cache.url)
        await #expect(throws: (any Error).self) { try await store.connect(to: wrongToken, persistence: cache) }
        await #expect(throws: (any Error).self) { try await store.repairRemoteCache() }
        #expect(try Data(contentsOf: cache.url) == bytes)
        #expect(try await cache.recoveryBackups().isEmpty)
        await #expect(throws: (any Error).self) { try await store.connect(to: client, persistence: cache) }
        try await store.repairRemoteCache()
        #expect(try await cache.load()?.snapshot.tasks.first?.id == "t")
        #expect(try Data(contentsOf: #require(store.cacheBackups.first)) == bytes)
        #expect(!store.cacheNeedsRepair && store.persistenceError == nil)
    }
}

func scriptedMacClient(using connection: TestPinnedConnection) -> MacClient {
    let url = URL(string: "https://127.0.0.1")!
    let pin = String(repeating: "a", count: 64)
    let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "token", name: "Mac", deviceID: "test")
    return MacClient(credentials: credentials, requestTimeout: 1, transport: PinnedHTTPTransport(
        origin: url, fingerprint: pin, pool: PinnedConnectionPool(), makeConnection: { _, _, _ in connection }
    ))
}

func scriptedSnapshotResponse(
    _ workspace: WorkspaceSnapshot, revision: UInt64, etag: String? = nil, protocolVersion: Int = 1
) throws -> Data {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .secondsSince1970
    let value = String(decoding: try encoder.encode(workspace), as: UTF8.self)
    let body = Data("""
        {"workspace":\(value),"sync":{"instanceID":"bridge","revision":\(revision)},
         "name":"Test Mac","version":"test","protocol":\(protocolVersion),"capabilities":["daily-chat:snapshot"]}
        """.utf8)
    return scriptedHTTPResponse(body: body, headers: etag.map { "ETag: \($0)\r\n" } ?? "")
}

@MainActor private final class TaskTestPersistence: WorkspacePersistence {
    let disk: FileWorkspacePersistence
    var failAll = false
    var failClear = false
    init(url: URL) { disk = FileWorkspacePersistence(url: url) }
    func load(defaultSnapshot: WorkspaceSnapshot) async throws -> WorkspaceDocument? { try await disk.load(defaultSnapshot: defaultSnapshot) }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) async throws {
        if failAll || (failClear && document.preferences.pendingTaskCreation == nil) { throw CocoaError(.fileWriteUnknown) }
        try await disk.save(document, changes: changes)
    }
}

@MainActor private final class MemoryPersistence: WorkspacePersistence {
    var document: WorkspaceDocument?
    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { document }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws { self.document = document }
}
