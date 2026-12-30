import Foundation
import Network
import Testing
@testable import MoshiCore

struct PinnedConnectionLifecycleTests {
    @Test func permissionWaitResumesWithoutRecreatingOrReplayingRequest() async throws {
        let connection = TestPinnedConnection(.waitThenReady)
        let operation = request(connection)
        let message = Data("POST /v1/pair\r\n\r\none-time-code".utf8)
        let (data, _) = try await operation.run(message, timeout: 1)
        #expect(data == Data("{}".utf8))
        #expect(connection.sent == [message])
        #expect(connection.cancelCount == 1)
    }

    @Test func unavailablePathCanRecoverBeforeDeadline() async throws {
        let connection = TestPinnedConnection(.networkThenReady)
        _ = try await request(connection).run(Data("GET /v1/health".utf8), timeout: 1)
        #expect(connection.sent.count == 1)
    }

    @Test func persistentDenialsProduceSpecificActionableErrors() async throws {
        let cases: [(NWPath.UnsatisfiedReason, MacNetworkAccessError)] = [
            (.localNetworkDenied, .localNetworkDenied), (.wifiDenied, .wifiDenied),
            (.cellularDenied, .cellularDenied), (.notAvailable, .unavailable)
        ]
        for (reason, expected) in cases {
            let connection = TestPinnedConnection(.blocked(reason))
            await #expect(throws: expected) {
                try await request(connection).run(Data(), timeout: 0.03)
            }
            #expect(connection.sent.isEmpty)
            #expect(connection.cancelCount == 1)
        }
    }

    @Test func repeatedReadyDoesNotSendAnOperationTwice() async throws {
        let connection = TestPinnedConnection(.doubleReady)
        _ = try await request(connection).run(Data("POST".utf8), timeout: 1)
        #expect(connection.sent.count == 1)
    }

    @Test func disconnectAfterDispatchFailsWithoutWaitingOrReplay() async throws {
        let connection = TestPinnedConnection(.disconnectAfterSend)
        await #expect(throws: NWError.posix(.ENETDOWN)) {
            try await request(connection).run(Data("POST".utf8), timeout: 1)
        }
        #expect(connection.sent.count == 1)
        #expect(connection.cancelCount == 1)
    }

    @Test func cancellationWhilePermissionPendingTerminatesUnsentRequest() async throws {
        let connection = TestPinnedConnection(.blocked(.localNetworkDenied))
        let operation = request(connection)
        let task = Task {
            try await withTaskCancellationHandler {
                try await operation.run(Data(), timeout: 5)
            } onCancel: { operation.cancel() }
        }
        for _ in 0..<100 where !connection.started { try await Task.sleep(for: .milliseconds(5)) }
        #expect(connection.started)
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(connection.sent.isEmpty)
        #expect(connection.cancelCount == 1)
    }

    @Test func responseTimeoutDoesNotKeepAnOldPermissionDiagnosis() async throws {
        let connection = TestPinnedConnection(.stallAfterReady)
        await #expect(throws: URLError(.timedOut)) {
            try await request(connection).run(Data("GET".utf8), timeout: 0.1)
        }
        #expect(connection.sent.count == 1)
    }

    @Test func terminalFailureDoesNotWaitOrRetry() async throws {
        let connection = TestPinnedConnection(.failed)
        await #expect(throws: NWError.posix(.ECONNREFUSED)) {
            try await request(connection).run(Data(), timeout: 1)
        }
        #expect(connection.sent.isEmpty)
        #expect(connection.cancelCount == 1)
    }

    @Test(arguments: [
        "mobile:bot-snapshot", "mobile:usage", "mobile:inbox", "mobile:agent-history",
        "remote-git:branches", "remote-git:pr-list", "remote-files:search",
        "remote-git:worktrees", "remote-git:issues", "remote-git:pr-comments",
        "remote-mcp:list", "remote-preview:ports", "mobile:diagnostics",
    ]) func retriesReadCommandsAfterFreshConnectionReset(_ command: String) async throws {
        let body = #"{"result":{},"workspace":{"hosts":[],"stages":[],"tasks":[],"sessions":[],"bots":[],"messages":[]}}"#
        let wire = Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)".utf8)
        let reset = TestPinnedConnection(.resetAfterRequest)
        let next = TestPinnedConnection(.scripted([wire]))
        let dials = DialCounter()
        let client = client { _, _, _ in dials.next() == 1 ? reset : next }
        _ = try await client.command(command, requestID: "same-read")
        #expect(dials.count == 2)
        #expect(reset.sent.first == next.sent.first)
        #expect(reset.cancelCount == 1)
    }

    @Test(arguments: ["mobile:bot-send", "mobile:account-switch", "mobile:session-fork", "remote-git:worktree-create", "remote-mcp:toggle"])
    func reportsUncertainWriteAfterFreshConnectionReset(_ command: String) async throws {
        let failedWrite = TestPinnedConnection(.resetAfterRequest)
        let writeDials = DialCounter()
        let writeClient = self.client { _, _, _ in _ = writeDials.next(); return failedWrite }
        do {
            _ = try await writeClient.command(command, requestID: "write-id")
            Issue.record("Write should report its uncertain receipt")
        } catch let error as MacTransportError {
            #expect(error.requestId == "write-id")
            #expect(error.route == .direct && error.phase == .response)
            #expect(error.underlying as? NWError == .posix(.ECONNRESET))
        }
        #expect(writeDials.count == 1)
        #expect(failedWrite.sent.count == 1)
    }

    @Test func expiresIdleConnectionsBeforeReuse() async throws {
        let pool = PinnedConnectionPool()
        let expired = TestPinnedConnection(.keepAlive)
        pool.put(expired, key: "expired", lifetime: 0.01)
        for _ in 0..<50 where expired.cancelCount == 0 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(expired.cancelCount == 1)
        #expect(pool.take("expired") == nil)

        var response = HTTPResponseDecoder()
        try response.append(Data("HTTP/1.1 200 OK\r\nKeep-Alive: timeout=30\r\nContent-Length: 0\r\n\r\n".utf8))
        #expect(response.keepAliveLifetime == 18)
    }

    @Test func pollsWithResyncAndPreservesTerminalGapMetadata() async throws {
        let body = #"{"code":"terminal_output_gap","error":"Terminal output gap"}"#
        let response = TestPinnedConnection(.scripted([
            Data("HTTP/1.1 409 Conflict\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)".utf8),
        ]))
        let client = client { _, _, _ in response }
        await #expect(throws: MacError.http(statusCode: 409, code: "terminal_output_gap", message: "Terminal output gap")) {
            try await client.pollTerminal("terminal", cursor: 3)
        }
        let message = String(decoding: try #require(response.sent.first), as: UTF8.self)
        #expect(message.contains(#""resync":1"#))
    }

    @Test func keptAliveConnectionIsReusedWithoutANewHandshake() async throws {
        let pool = PinnedConnectionPool()
        let first = TestPinnedConnection(.keepAlive)
        var made = 0
        _ = try await request(first, pool: pool).run(Data("POST /a".utf8), timeout: 1)
        #expect(first.cancelCount == 0)
        let second = request(pool: pool) { made += 1; return TestPinnedConnection(.keepAlive) }
        let (data, _) = try await second.run(Data("POST /b".utf8), timeout: 1)
        #expect(data == Data("{}".utf8))
        #expect(made == 0)
        #expect(first.sent == [Data("POST /a".utf8), Data("POST /b".utf8)])
    }

    @Test func idleConnectionClosedByMacIsResentOnceOnAFreshConnection() async throws {
        let pool = PinnedConnectionPool()
        let stale = TestPinnedConnection(.keepAlive)
        _ = try await request(stale, pool: pool).run(Data("POST /a".utf8), timeout: 1)
        stale.closeWhenIdle = true
        let fresh = TestPinnedConnection(.keepAlive)
        let (data, _) = try await request(fresh, pool: pool).run(Data("POST /b".utf8), timeout: 1)
        #expect(data == Data("{}".utf8))
        #expect(stale.cancelCount == 1)
        #expect(fresh.sent == [Data("POST /b".utf8)])
    }

    @Test func failureAfterResponseBytesIsNeverResent() async throws {
        let pool = PinnedConnectionPool()
        let reused = TestPinnedConnection(.keepAlive)
        _ = try await request(reused, pool: pool).run(Data("POST /a".utf8), timeout: 1)
        reused.truncateNext = true
        var made = 0
        await #expect(throws: (any Error).self) {
            try await request(pool: pool) { made += 1; return TestPinnedConnection(.keepAlive) }.run(Data("POST /b".utf8), timeout: 1)
        }
        #expect(made == 0)
    }

    @Test func closeDelimitedOrClosingResponsesAreNotPooled() async throws {
        let pool = PinnedConnectionPool()
        // .waitThenReady answers with eof; the Mac ended that connection.
        let closed = TestPinnedConnection(.waitThenReady)
        _ = try await request(closed, pool: pool).run(Data("POST".utf8), timeout: 1)
        #expect(closed.cancelCount == 1)
        #expect(pool.take("127.0.0.1:443:\(String(repeating: "a", count: 64))") == nil)
        var decoder = HTTPResponseDecoder()
        try decoder.append(Data("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".utf8))
        #expect(decoder.keepAliveLifetime == nil)
        decoder = HTTPResponseDecoder()
        try decoder.append(Data("HTTP/1.1 200 OK\r\nKeep-Alive: timeout=5\r\nContent-Length: 0\r\n\r\n".utf8))
        #expect(decoder.keepAliveLifetime == 3.5)
    }

    @Test func mobilePreviewAndSimulatorFeaturesShareAWarmTLSConnection() async throws {
        let warm = TestPinnedConnection(.keepAlive)
        let isolated = TestPinnedConnection(.keepAlive)
        let dials = DialCounter()
        let client = client { _, _, parameters in
            #expect((parameters.defaultProtocolStack.transportProtocol as? NWProtocolTCP.Options)?.noDelay == true)
            return dials.next() == 1 ? warm : isolated
        }
        let replaySafe: [MobileFeature] = [
            .previewOpen, .previewConnect, .previewWrite, .previewPoll, .previewKeepalive, .previewClose,
            .simulatorList, .simulatorOpen, .simulatorKeepalive, .simulatorClose, .simulatorInput
        ]
        for feature in replaySafe {
            _ = try await client.mobileFeature(feature, input: ["requestId": .string(UUID().uuidString)])
        }
        #expect(dials.count == 1)
        #expect(warm.sent.count == replaySafe.count)
        for (feature, bytes) in zip(replaySafe, warm.sent) {
            let request = String(decoding: bytes, as: UTF8.self)
            #expect(request.hasPrefix("POST \(feature.rawValue) HTTP/1.1\r\n"))
            #expect(request.contains("\r\nConnection: keep-alive\r\n"))
        }

        for feature in [MobileFeature.notificationRegister, .simulatorInput] {
            _ = try await client.mobileFeature(feature)
        }
        #expect(dials.count == 3)
        #expect(isolated.sent.allSatisfy { String(decoding: $0, as: UTF8.self).contains("\r\nConnection: close\r\n") })
    }

    @Test func poolRetainsEightIdleConnectionsPerHostAndPin() {
        let pool = PinnedConnectionPool()
        let connections = (0..<9).map { _ in TestPinnedConnection(.keepAlive) }
        for connection in connections { pool.put(connection, key: "origin-and-pin", lifetime: 10) }
        #expect(connections.last?.cancelCount == 1)
        #expect(pool.take("other-origin-or-pin") == nil)
        for connection in connections.prefix(8).reversed() {
            #expect(pool.take("origin-and-pin") === connection)
        }
        #expect(pool.take("origin-and-pin") == nil)
    }

    @Test func simulatorStreamDecodesChunkedBinaryOnDemand() async throws {
        var partial = Data("nked\r\nContent-Type: application/octet-stream\r\n\r\n5;ext=x\r\n".utf8)
        partial.append(contentsOf: [0, 255])
        var tail = Data([13, 10, 42])
        tail.append(Data("\r\n2\r\n".utf8))
        tail.append(contentsOf: [3, 4])
        tail.append(Data("\r\n0\r\nX-Trailer: fixture\r\n\r\n".utf8))
        let connection = TestPinnedConnection(.scripted([
            Data("HTTP/1.1 200 OK\r\nTransfer-Encoding: chu".utf8), partial, tail
        ]))
        let client = client { _, _, parameters in
            #expect((parameters.defaultProtocolStack.transportProtocol as? NWProtocolTCP.Options)?.noDelay == true)
            return connection
        }
        let video = try await client.openSimulatorStream(simulatorID: "sim&1")
        let message = String(decoding: try #require(connection.sent.first), as: UTF8.self)
        #expect(message.hasPrefix("GET /v1/simulator/stream?simulatorID=sim%261&codec=h264 HTTP/1.1\r\n"))
        #expect(message.contains("\r\nAuthorization: Bearer token\r\n"))
        #expect(message.contains("\r\nConnection: close\r\n"))
        #expect(video.contentType == "application/octet-stream")
        #expect(connection.receiveCount == 2)
        var chunks = video.chunks.makeAsyncIterator()
        #expect(try await chunks.next() == Data([0, 255]))
        #expect(connection.receiveCount == 2)
        #expect(try await chunks.next() == Data([13, 10, 42, 3, 4]))
        #expect(try await chunks.next() == nil)
        #expect(connection.cancelCount == 1)
    }

    @Test func cancellingSimulatorStreamConsumerClosesTheSocket() async throws {
        let connection = TestPinnedConnection(.scripted([
            Data("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\n\r\n".utf8)
        ]))
        let video = try await client { _, _, _ in connection }.openSimulatorStream(simulatorID: "sim", codec: "mjpeg")
        let reader = Task {
            for try await _ in video.chunks {}
        }
        for _ in 0..<100 where connection.receiveCount < 2 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(connection.receiveCount == 2)
        reader.cancel()
        await #expect(throws: CancellationError.self) { try await reader.value }
        #expect(connection.cancelCount == 1)
    }

    @Test func simulatorStreamRejectsUnexpectedStatus() async throws {
        let connection = TestPinnedConnection(.scripted([
            Data("HTTP/1.1 302 Found\r\nContent-Type: application/octet-stream\r\nContent-Length: 0\r\n\r\n".utf8)
        ]))
        await #expect(throws: MacError.server("Mac 请求失败（302）")) {
            try await client { _, _, _ in connection }.openSimulatorStream(simulatorID: "sim")
        }
        #expect(connection.cancelCount == 1)
    }

    private func client(make: @escaping PinnedConnectionFactory) -> MacClient {
        let url = URL(string: "https://127.0.0.1")!
        let pin = String(repeating: "a", count: 64)
        return MacClient(credentials: PairedMac(baseURL: url, fingerprint: pin, token: "token", name: "Mac", deviceID: "phone"),
                         transport: PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool(), makeConnection: make))
    }

    private func request(_ connection: TestPinnedConnection, pool: PinnedConnectionPool) -> PinnedHTTPRequest {
        request(pool: pool) { connection }
    }
    private func request(pool: PinnedConnectionPool, make: @escaping () -> TestPinnedConnection) -> PinnedHTTPRequest {
        nonisolated(unsafe) let make = make
        return PinnedHTTPRequest(host: "127.0.0.1", port: 443, fingerprint: String(repeating: "a", count: 64),
                                 url: URL(string: "https://127.0.0.1")!, pool: pool, makeConnection: { _, _, _ in make() })
    }

    private func request(_ connection: TestPinnedConnection) -> PinnedHTTPRequest {
        PinnedHTTPRequest(host: "127.0.0.1", port: 443, fingerprint: String(repeating: "a", count: 64),
                          url: URL(string: "https://127.0.0.1")!, makeConnection: { _, _, _ in connection })
    }
}

private final class DialCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0
    var count: Int { lock.withLock { value } }
    func next() -> Int { lock.withLock { value += 1; return value } }
}

final class TestPinnedConnection: PinnedConnection, @unchecked Sendable {
    enum Scenario {
        case waitThenReady, networkThenReady, blocked(NWPath.UnsatisfiedReason)
        case doubleReady, disconnectAfterSend, stallAfterReady, failed, keepAlive, resetAfterRequest
        case scripted([Data]), closeDelimited(Data), streamResetAfterHeaders(Data)
    }
    var closeWhenIdle = false
    var truncateNext = false
    let scenario: Scenario
    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)?
    private var queue: DispatchQueue?
    private var reason: NWPath.UnsatisfiedReason?
    private let lock = NSLock()
    private var messages = [Data]()
    private var cancellations = 0
    private var didStart = false
    private var reads = 0
    var sent: [Data] { lock.withLock { messages } }
    var cancelCount: Int { lock.withLock { cancellations } }
    var started: Bool { lock.withLock { didStart } }
    var receiveCount: Int { lock.withLock { reads } }
    var unsatisfiedReason: NWPath.UnsatisfiedReason? { reason }
    init(_ scenario: Scenario) { self.scenario = scenario }
    func start(queue: DispatchQueue) {
        self.queue = queue
        lock.withLock { didStart = true }
        switch scenario {
        case .blocked(let reason):
            self.reason = reason
            stateUpdateHandler?(.waiting(.posix(.ENETDOWN)))
        case .failed:
            stateUpdateHandler?(.failed(.posix(.ECONNREFUSED)))
        case .keepAlive, .scripted, .closeDelimited, .streamResetAfterHeaders, .resetAfterRequest:
            stateUpdateHandler?(.ready)
        default:
            reason = if case .networkThenReady = scenario { .notAvailable } else { .localNetworkDenied }
            stateUpdateHandler?(.waiting(.posix(.ENETDOWN)))
            queue.asyncAfter(deadline: .now() + 0.02) {
                self.reason = nil
                self.stateUpdateHandler?(.ready)
                if case .doubleReady = self.scenario { self.stateUpdateHandler?(.ready) }
            }
        }
    }
    func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
        lock.withLock { messages.append(data) }
        if case .disconnectAfterSend = scenario {
            stateUpdateHandler?(.waiting(.posix(.ENETDOWN)))
        } else { completion(nil) }
    }
    func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
        let index = lock.withLock { let index = reads; reads += 1; return index }
        if case .scripted(let fragments) = scenario {
            if index < fragments.count { queue?.async { completion(fragments[index], false, nil) } }
            return
        }
        if case .closeDelimited(let bytes) = scenario {
            queue?.async { completion(bytes, true, nil) }
            return
        }
        if case .streamResetAfterHeaders(let headers) = scenario {
            queue?.async {
                if index == 0 { completion(headers, false, nil) }
                else { completion(nil, true, .posix(.ECONNRESET)) }
            }
            return
        }
        if case .stallAfterReady = scenario { return }
        if case .resetAfterRequest = scenario {
            queue?.async { completion(nil, true, .posix(.ECONNRESET)) }
            return
        }
        if case .keepAlive = scenario {
            queue?.asyncAfter(deadline: .now() + 0.01) {
                if self.closeWhenIdle { completion(nil, true, nil) }
                else if self.truncateNext { completion(Data("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{".utf8), true, nil) }
                else { completion(Data("HTTP/1.1 200 OK\r\nKeep-Alive: timeout=5\r\nContent-Length: 2\r\n\r\n{}".utf8), false, nil) }
            }
            return
        }
        queue?.asyncAfter(deadline: .now() + 0.01) {
            completion(Data("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}".utf8), true, nil)
        }
    }
    func cancel() { lock.withLock { cancellations += 1 } }
}
