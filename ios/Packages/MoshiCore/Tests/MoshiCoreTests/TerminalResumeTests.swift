import CryptoKit
import Foundation
import Network
import os
import Testing
@testable import MoshiCore

struct TerminalResumeTests {
    private static let legacyResponse = #"{"connectionId":"terminal","transport":"ssh"}"#
    private static let pollResponse = #"{"cursor":48,"data":"output"}"#
    private static let origin = URL(string: "https://127.0.0.1")!
    private static let pin = String(repeating: "a", count: 64)
    private static let poolKey = "|127.0.0.1:443:\(pin)"
    private static let resumedResponse = """
        {
          "connectionId": "terminal", "transport": "ssh", "attachmentId": "attachment",
          "generation": "generation-2", "resumed": true,
          "initialOutput": {"cursor": 48, "data": "resumed output", "reset": true, "truncated": true}
        }
        """

    @Test func decodesLegacyResponseAndDefaults() throws {
        let opened = try JSONDecoder().decode(TerminalOpened.self, from: Data(Self.legacyResponse.utf8))
        #expect(opened.connectionId == "terminal")
        #expect(opened.transport == "ssh")
        #expect(opened.initialOutput == nil)
        #expect(opened.attachmentId == nil)
        #expect(opened.generation == nil)
        #expect(!opened.resumed)

        let legacyOutput = #"{"connectionId":"terminal","transport":"ssh","initialOutput":{"cursor":1,"data":"hello"}}"#
        let withOutput = try JSONDecoder().decode(TerminalOpened.self, from: Data(legacyOutput.utf8))
        #expect(withOutput.initialOutput?.data == "hello")
        #expect(!withOutput.resumed)
    }

    @Test func decodesFullResumeResponse() throws {
        let opened = try JSONDecoder().decode(TerminalOpened.self, from: Data(Self.resumedResponse.utf8))
        #expect(opened.connectionId == "terminal")
        #expect(opened.transport == "ssh")
        #expect(opened.attachmentId == "attachment")
        #expect(opened.generation == "generation-2")
        #expect(opened.resumed)
        let output = try #require(opened.initialOutput)
        #expect(output.cursor == 48)
        #expect(output.data == "resumed output")
        #expect(output.reset && output.truncated)
    }

    @Test func memberwiseInitializerDefaults() {
        let opened = TerminalOpened(connectionId: "terminal", transport: "ssh")
        #expect(opened.connectionId == "terminal")
        #expect(opened.transport == "ssh")
        #expect(opened.initialOutput == nil)
        #expect(opened.attachmentId == nil)
        #expect(opened.generation == nil)
        #expect(!opened.resumed)
    }

    @Test func sendsExplicitResumeArguments() async throws {
        let (client, connection) = stubbedClient(response: Self.resumedResponse)
        let opened = try await client.openTerminal(
            hostID: "host", sessionID: "session", columns: 100, rows: 30,
            requestID: "explicit-request", attachmentId: "attachment", lastCursor: 47, generation: "generation-2"
        )
        let (headers, body) = try sentRequest(connection)
        #expect(headers.hasPrefix("post /v1/terminal/open http/1.1\r\n"))
        #expect(headers.contains("\r\nx-request-id: explicit-request"))
        #expect(body == [
            "requestId": "explicit-request", "hostID": "host", "sessionID": "session",
            "columns": 100, "rows": 30, "initialOutput": 1,
            "attachmentId": "attachment", "lastCursor": 47, "generation": "generation-2",
        ])
        #expect(opened.resumed && opened.attachmentId == "attachment")
    }

    @Test func legacyOpenOmitsResumeFields() async throws {
        let (client, connection) = stubbedClient(response: Self.legacyResponse)
        let legacyClient: any LegacyTerminalOpening = client
        let opened = try await legacyClient.openTerminal(hostID: "host", sessionID: "session", columns: 80, rows: 24)
        let (headers, body) = try sentRequest(connection)
        let requestID = try #require(body["requestId"]?.string)
        #expect(UUID(uuidString: requestID) != nil)
        #expect(headers.contains("\r\nx-request-id: \(requestID.lowercased())"))
        #expect(body == [
            "requestId": .string(requestID), "hostID": "host", "sessionID": "session",
            "columns": 80, "rows": 24, "initialOutput": 1,
        ])
        #expect(!opened.resumed)
    }

    @Test func openReplaysFrozenResumeRequestAcrossTwoResets() async throws {
        let pool = PinnedConnectionPool()
        let idle = TestPinnedConnection(.keepAlive)
        pool.put(idle, key: Self.poolKey, lifetime: 5)
        let first = TestPinnedConnection(.resetAfterRequest)
        let second = TestPinnedConnection(.resetAfterRequest)
        let last = responseConnection(body: Self.resumedResponse)
        let client = stubbedClient([first, second, last], pool: pool)

        let opened = try await client.openTerminal(
            hostID: "host", sessionID: "session", columns: 100, rows: 30,
            requestID: "replayed-request", attachmentId: "attachment", lastCursor: 47, generation: "generation-2"
        )

        #expect(opened.resumed && opened.initialOutput?.cursor == 48)
        #expect(idle.sent.isEmpty)
        let message = try #require(first.sent.first)
        #expect([first, second, last].allSatisfy { $0.started && $0.sent == [message] })
        let (headers, body) = try sentRequest(last)
        #expect(headers.contains("\r\nconnection: close"))
        #expect(headers.contains("\r\nx-request-id: replayed-request"))
        #expect(body == [
            "requestId": "replayed-request", "hostID": "host", "sessionID": "session",
            "columns": 100, "rows": 30, "initialOutput": 1,
            "attachmentId": "attachment", "lastCursor": 47, "generation": "generation-2",
        ])
    }

    @Test func pollRetriesBypassRemainingIdleConnections() async throws {
        let pool = PinnedConnectionPool()
        let spare = TestPinnedConnection(.keepAlive)
        let stale = TestPinnedConnection(.keepAlive)
        for connection in [spare, stale] {
            let warmup = PinnedHTTPRequest(host: "127.0.0.1", port: 443, fingerprint: Self.pin, url: Self.origin, pool: pool,
                                          makeConnection: { _, _, _ in connection })
            _ = try await warmup.run(Data("warmup".utf8), timeout: 1)
            #expect(pool.take(Self.poolKey) === connection)
            connection.closeWhenIdle = true
        }
        for connection in [spare, stale] { pool.put(connection, key: Self.poolKey, lifetime: 5) }

        let freshReset = TestPinnedConnection(.resetAfterRequest)
        let freshSuccess = responseConnection(body: Self.pollResponse)
        let client = stubbedClient([freshReset, freshSuccess], pool: pool)
        let output = try await client.pollTerminal("terminal", cursor: 47)
        #expect(output.cursor == 48)
        #expect(spare.sent == [Data("warmup".utf8)])
        let replayed = try #require(stale.sent.last)
        #expect(stale.sent.count == 2)
        #expect(freshReset.started && freshReset.sent == [replayed])
        #expect(freshSuccess.started && freshSuccess.sent == [replayed])
        #expect(pool.take(Self.poolKey) === spare)
    }

    @Test(arguments: [false, true]) func pollSendsImmediateOnlyWhenRequested(_ immediate: Bool) async throws {
        let (client, connection) = stubbedClient(response: Self.pollResponse)
        if immediate { _ = try await client.pollTerminal("terminal", cursor: 47, immediate: true) }
        else {
            let legacyClient: any LegacyTerminalPolling = client
            _ = try await legacyClient.pollTerminal("terminal", cursor: 47)
        }
        let (_, body) = try sentRequest(connection)
        var expected: [String: JSONValue] = ["connectionID": "terminal", "cursor": 47, "resync": 1]
        if immediate { expected["immediate"] = 1 }
        #expect(body == expected)
    }

    @Test(arguments: [401, 403, 404, 429, 503]) func openPreservesHTTPStatusWithoutServerCode(_ status: Int) async throws {
        let (client, _) = stubbedClient(status: status, response: #"{"error":"Terminal open failed"}"#)
        await #expect(throws: MacError.http(statusCode: status, code: nil, message: "Terminal open failed")) {
            try await client.openTerminal(hostID: "host", sessionID: "session", columns: 80, rows: 24)
        }
    }

    @Test func stopsForRevokedAuthorizationOrProtocolMismatch() {
        let authErrors: [any Error] = [
            RelaySessionError.revoked,
            MacError.http(statusCode: 401, code: nil, message: "Unauthorized"),
            MacError.http(statusCode: 403, code: nil, message: "Forbidden"),
        ]
        for error in authErrors {
            guard case .stop(let message) = TerminalReconnectPolicy.classify(error, attempt: 0) else {
                Issue.record("Expected a stop for \(error)")
                continue
            }
            #expect(message.contains("重新配对"))
        }
        #expect(TerminalReconnectPolicy.classify(MacError.protocolMismatch, attempt: 0) ==
            .stop(userMessage: MacError.protocolMismatch.localizedDescription))
    }

    @Test func waitsForSnapshotWhenSessionIsMissing() {
        for error in [
            MacError.http(statusCode: 404, code: "terminal_session_missing", message: "Missing terminal"),
            MacError.http(statusCode: 404, code: nil, message: "Session not found"),
            MacError.http(statusCode: 400, code: nil, message: "Session not found"),
            MacError.http(statusCode: 400, code: nil, message: "后台进程会话“work”已不存在"),
            MacError.server("Session not found"),
        ] {
            #expect(TerminalReconnectPolicy.classify(error, attempt: 4) == .waitForSnapshot)
        }
    }

    @Test func waitsForSlotWithCappedBackoff() {
        let error = MacError.http(statusCode: 429, code: nil, message: "Terminal slots exhausted")
        for (attempt, seconds) in [(Int.min, 3), (0, 3), (1, 4), (2, 8), (3, 16), (Int.max, 16)] {
            #expect(TerminalReconnectPolicy.classify(error, attempt: attempt) == .waitForSlot(delaySeconds: seconds))
        }
    }

    @Test func retriesTransientErrorsWithCappedBackoff() {
        let errors: [any Error] = [
            RelaySessionError.disconnected,
            URLError(.timedOut),
            MacError.http(statusCode: 503, code: nil, message: "Unavailable"),
        ]
        for error in errors {
            for (attempt, seconds) in [(Int.min, 1), (0, 1), (1, 2), (2, 4), (3, 8), (4, 15), (5, 30), (Int.max, 30)] {
                #expect(TerminalReconnectPolicy.classify(error, attempt: attempt) == .retry(baseDelaySeconds: seconds))
            }
        }
    }

    @Test func jitterStaysWithinTwentyPercent() {
        for seed in [-Double.infinity, -1, 0, 0.25, 0.5, 0.75, 1, 2, .infinity, .nan] {
            let delay = TerminalReconnectPolicy.jitteredDelay(baseSeconds: 10, seed: seed)
            #expect((8.0...12.0).contains(delay))
        }
        #expect(TerminalReconnectPolicy.jitteredDelay(baseSeconds: 10, seed: 0) == 8)
        #expect(TerminalReconnectPolicy.jitteredDelay(baseSeconds: 10, seed: 0.5) == 10)
        #expect(TerminalReconnectPolicy.jitteredDelay(baseSeconds: 10, seed: 1) == 12)
        #expect(TerminalReconnectPolicy.jitteredDelay(baseSeconds: 0, seed: 1) == 0)
    }

    @Test func diagnosesAndClassifiesWrappedHTTPErrors() {
        let error = MacTransportError(
            requestId: "poll-42", route: .direct, phase: .response,
            underlying: MacError.http(statusCode: 404, code: "terminal_attachment_expired", message: "Expired attachment")
        )
        let summary = TerminalReconnectPolicy.diagnosticSummary(phase: "poll", error: error)
        for field in ["requestId=poll-42", "route=direct", "phase=poll", "transportPhase=response", "httpStatus=404", "code=terminal_attachment_expired"] {
            #expect(summary.contains(field))
        }
        #expect(TerminalReconnectPolicy.classify(error, attempt: 1) == .retry(baseDelaySeconds: 2))
        #expect(TerminalReconnectPolicy.shouldReplaceOpenRequestID(after: error))
        #expect(!TerminalReconnectPolicy.shouldReplaceOpenRequestID(after: URLError(.timedOut)))
        #expect(!TerminalReconnectPolicy.shouldReplaceOpenRequestID(after:
            MacError.http(statusCode: 504, code: nil, message: "Still opening")))
        #expect(TerminalReconnectPolicy.classify(
            MacError.http(statusCode: 404, code: nil, message: "终端连接已结束，请重新打开会话"), attempt: 0
        ) == .retry(baseDelaySeconds: 1))
    }

    @Test func diagnosesAndClassifiesWrappedRelayErrors() {
        let error = MacTransportError(
            requestId: "open-42", route: .relay, phase: .route,
            underlying: RelaySessionError.revoked
        )
        let summary = TerminalReconnectPolicy.diagnosticSummary(phase: "open", error: error)
        for field in ["requestId=open-42", "route=relay", "phase=open", "transportPhase=route", "relayCode=revoked"] {
            #expect(summary.contains(field))
        }
        #expect(TerminalReconnectPolicy.classify(error, attempt: 3) ==
            .stop(userMessage: RelaySessionError.revoked.localizedDescription))

        let close = RelayWebSocketError.closed(code: .privateCode(4401), reason: nil)
        #expect(TerminalReconnectPolicy.diagnosticSummary(phase: "open", error: close).contains("relayCloseCode=4401"))
    }

    @Test(arguments: [
        (NWProtocolWebSocket.CloseCode.protocolCode(.internalServerError), UInt16(1011)),
        (.protocolCode(.abnormalClosure), 1006), (.privateCode(4401), 4401), (.privateCode(4404), 4404),
        (.privateCode(4503), 4503), (.privateCode(4504), 4504),
    ]) func terminalDiagnosticsPreserveRelayCloseCodes(_ closeCode: NWProtocolWebSocket.CloseCode, _ number: UInt16) async throws {
        let close = RelayWebSocketError.closed(code: closeCode, reason: "peer reason")
        let client = try relayClient { _, _, _, _, _ in throw close }
        let error = await #expect(throws: MacTransportError.self) {
            _ = try await client.openTerminal(hostID: "host", sessionID: "session", columns: 80, rows: 24)
        }
        let transport = try #require(error)
        #expect(transport.phase == .route)
        #expect(transport.underlying as? RelayWebSocketError == close)
        #expect(transport.shortCause == "relay-\(number)")
        #expect(transport.errorDescription?.contains("peer reason") == false)
        for failure in [close as any Error, transport] {
            let summary = TerminalReconnectPolicy.diagnosticSummary(phase: "open", error: failure)
            #expect(summary.contains("relayCloseCode=\(number)"))
            #expect(summary.contains("cause=relay-\(number)"))
            #expect(!summary.contains("peer reason"))
        }
        if number == 4401 {
            #expect(TerminalReconnectPolicy.classify(transport, attempt: 0) ==
                .stop(userMessage: RelaySessionError.revoked.localizedDescription))
        }
    }

    @Test func transportDiagnosticsDistinguishResetCauses() {
        let errors: [(any Error, String)] = [
            (RelayWebSocketError.closed(code: nil, reason: nil), "relay-disconnected"),
            (RelaySessionError.networkChanged, "network-changed"),
            (StreamMuxError.reset(1), "mux-rst"),
            (NWError.posix(.ECONNRESET), "conn-reset"),
        ]
        for (error, code) in errors {
            let transport = MacTransportError(requestId: "request", route: .relay, phase: .response, underlying: error)
            #expect(transport.shortCause == code)
            #expect(TerminalReconnectPolicy.diagnosticSummary(phase: "poll", error: transport).contains("cause=\(code)"))
        }
    }

    @Test(.timeLimit(.minutes(1)), arguments: [true, false])
    func relayCloseInvalidatesGenerationBeforeOpenReplay(_ succeeds: Bool) async throws {
        let connections = AsyncStream.makeStream(of: (StreamMuxSession, TerminalMuxPeer).self)
        defer { connections.continuation.finish() }
        let client = try relayClient { _, _, _, _, onClose in
            let pair = try TerminalMuxPeer.makeSession(role: .initiator, onClose: onClose)
            connections.continuation.yield(pair)
            return pair.0
        }
        let request = Task {
            try await client.openTerminal(hostID: "host", sessionID: "session", columns: 90, rows: 28, requestID: "relay-replay")
        }
        defer { request.cancel() }
        let close = RelayWebSocketError.closed(code: .protocolCode(.internalServerError), reason: "overloaded")
        var iterator = connections.stream.makeAsyncIterator()
        var messages: [Data] = []
        for attempt in 0..<3 {
            let (session, peer) = try #require(await iterator.next())
            let open = try await peer.takeFrames(1)[0]
            #expect(open.kind == .open && open.streamID == 1)
            try await peer.send(.init(kind: .openAck, streamID: open.streamID, value: 128 * 1024), to: session)
            let data = try await peer.takeFrames(1)[0]
            #expect(data.kind == .data)
            messages.append(data.payload)
            if attempt == 2 && succeeds {
                try await peer.send(.init(kind: .data, streamID: data.streamID, payload: Self.responseBytes(body: Self.legacyResponse)),
                                    to: session)
            } else {
                await session.close(close)
            }
        }
        #expect(messages.dropFirst().allSatisfy { $0 == messages.first })
        if succeeds {
            #expect(try await request.value.connectionId == "terminal")
        } else {
            let error = await #expect(throws: MacTransportError.self) { _ = try await request.value }
            let transport = try #require(error)
            #expect(transport.requestId == "relay-replay")
            #expect(transport.underlying as? RelayWebSocketError == close)
            #expect(transport.shortCause == "relay-1011")
            #expect(TerminalReconnectPolicy.diagnosticSummary(phase: "open", error: transport).contains("relayCloseCode=1011"))
        }
    }

    @Test func relayMuxAdvertises64KiBOnOpenAndAccept() async throws {
        #expect(StreamMuxFrame.window == 128 * 1024)
        #expect(RelayWebSocketClient.initialReceiveWindow == 64 * 1024)
        let (server, peer) = try TerminalMuxPeer.makeSession(role: .responder, onStream: { _ in })
        try await peer.send(.init(kind: .open, streamID: 1, value: 128 * 1024), to: server)
        #expect(try await peer.takeFrames(1) == [.init(kind: .openAck, streamID: 1, value: 64 * 1024)])
        await server.close()
    }

    @Test(.timeLimit(.minutes(1))) func eventStreamReopensAfterRelay1011AndResetsOnCancellation() async throws {
        let connections = AsyncStream.makeStream(of: (StreamMuxSession, TerminalMuxPeer).self)
        defer { connections.continuation.finish() }
        let client = try relayClient { _, _, _, _, onClose in
            let pair = try TerminalMuxPeer.makeSession(role: .initiator, onClose: onClose)
            connections.continuation.yield(pair)
            return pair.0
        }
        var sessions = connections.stream.makeAsyncIterator()
        let close = RelayWebSocketError.closed(code: .protocolCode(.internalServerError), reason: "overloaded")
        for attempt in 0..<2 {
            let opening = Task { try await client.openEventStream() }
            defer { opening.cancel() }
            let (session, peer) = try #require(await sessions.next())
            let open = try await peer.takeFrames(1)[0]
            #expect(open.kind == .open && open.streamID == 1)
            try await peer.send(.init(kind: .openAck, streamID: 1, value: UInt32(StreamMuxFrame.window)), to: session)
            let request = try await peer.takeFrames(1)[0]
            #expect(request.kind == .data)
            #expect(String(decoding: request.payload, as: UTF8.self).hasPrefix("GET /v1/events HTTP/1.1\r\n"))
            let payload = Data("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n\r\n{\"type\":\"hello\"}\n".utf8)
            try await peer.send(.init(kind: .data, streamID: 1, payload: payload), to: session)
            let stream = try await opening.value
            let firstEvent = AsyncStream.makeStream(of: MacPushEvent?.self)
            let consumer = Task {
                var events = stream.makeAsyncIterator()
                defer { firstEvent.continuation.finish() }
                firstEvent.continuation.yield(try await events.next())
                return try await events.next()
            }
            defer { consumer.cancel() }
            var delivered = firstEvent.stream.makeAsyncIterator()
            #expect((await delivered.next() ?? nil)?.type == "hello")
            let consumed = try await peer.takeFrames(1)[0]
            #expect(consumed == .init(kind: .window, streamID: 1, value: UInt32(payload.count)))
            if attempt == 0 {
                await session.close(close)
                await #expect(throws: close) { try await consumer.value }
            } else {
                consumer.cancel()
                #expect((try? await consumer.value) == nil)
                let reset = try await peer.takeFrames(1)[0]
                #expect(reset.kind == .rst && reset.streamID == 1)
                await session.close()
            }
        }
    }

    @Test func relayMuxPacesDataAcrossStreamsAndAllowsControlFrames() async throws {
        let (session, peer) = try TerminalMuxPeer.makeSession(role: .initiator)
        let first = try await openMuxStream(session, peer: peer, id: 1)
        let second = try await openMuxStream(session, peer: peer, id: 3)
        let firstPayload = Data(repeating: 1, count: 96 * 1024)
        let secondPayload = Data(repeating: 2, count: 96 * 1024)
        try await first.send(firstPayload)
        let firstFrames = try await peer.takeFrames(3)
        #expect(firstFrames.allSatisfy { $0.kind == .data && $0.streamID == first.id })
        #expect(firstFrames.reduce(into: Data()) { $0.append($1.payload) } == firstPayload)

        let sending = Task { try await second.send(secondPayload) }
        defer { sending.cancel() }
        let blocked = try await peer.takeFrames(1)[0]
        #expect(blocked.kind == .data && blocked.streamID == second.id)
        #expect(firstPayload.count + blocked.payload.count == 128 * 1024)

        let finishing = Task { try await first.finish() }
        defer { finishing.cancel() }
        try await peer.send(.init(kind: .ping, streamID: 0, value: 19), to: session)
        let controls = try await peer.takeFrames(2)
        #expect(controls.contains(.init(kind: .pong, streamID: 0, value: 19)))
        #expect(controls.contains(.init(kind: .fin, streamID: first.id)))
        try await finishing.value

        // Credit on a different stream wakes the blocked writer. Reset releases
        // the remaining reservation without waiting for an ACK on the old stream.
        try await peer.send(.init(kind: .window, streamID: first.id, value: 7 * 1024), to: session)
        let credited = try await peer.takeFrames(1)[0]
        #expect(credited.kind == .data && credited.streamID == second.id && credited.payload.count == 7 * 1024)
        try await peer.send(.init(kind: .rst, streamID: first.id, value: 1), to: session)
        let remaining = try await peer.takeFrames(2)
        #expect(remaining.allSatisfy { $0.kind == .data && $0.streamID == second.id })
        let sent = remaining.reduce(into: blocked.payload + credited.payload) { $0.append($1.payload) }
        #expect(sent == secondPayload)
        try await sending.value
        await session.close()
    }

    private func openMuxStream(_ session: StreamMuxSession, peer: TerminalMuxPeer, id: UInt32) async throws -> RelayMuxStream {
        let opening = Task { try await session.open(timeout: .seconds(1)) }
        defer { opening.cancel() }
        #expect(try await peer.takeFrames(1) == [.init(kind: .open, streamID: id, value: 64 * 1024)])
        try await peer.send(.init(kind: .openAck, streamID: id, value: 128 * 1024), to: session)
        return try await opening.value
    }

    private func stubbedClient(status: Int = 200, response: String) -> (MacClient, TestPinnedConnection) {
        let connection = responseConnection(status: status, body: response)
        return (stubbedClient([connection]), connection)
    }

    private func stubbedClient(_ connections: [TestPinnedConnection], pool: PinnedConnectionPool = .init()) -> MacClient {
        let remaining = OSAllocatedUnfairLock(initialState: connections)
        let credentials = PairedMac(baseURL: Self.origin, fingerprint: Self.pin, token: "token", name: "Mac", deviceID: "phone")
        let transport = PinnedHTTPTransport(origin: Self.origin, fingerprint: Self.pin, pool: pool, makeConnection: { _, _, _ in
            remaining.withLock { $0.isEmpty ? TestPinnedConnection(.failed) : $0.removeFirst() }
        })
        return MacClient(credentials: credentials, requestTimeout: 1, transport: transport)
    }

    private func relayClient(connect: @escaping RelaySessionManager.Connect) throws -> MacClient {
        let key = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
        let encodedKey = key.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let code = String(repeating: "z", count: 43)
        let invitation = try PairingInvitation("moshi://pair?v=2&id=test-mac&pk=\(encodedKey)&relay=wss://relay.example.com/ws&ra=access&code=\(code)")
        let endpoint = try #require(invitation.relay)
        let credentials = PairedMac(baseURL: invitation.baseURL, fingerprint: invitation.fingerprint,
                                    token: "token", name: "Mac", deviceID: "phone", relay: endpoint)
        var transport = PinnedHTTPTransport(origin: invitation.baseURL, fingerprint: invitation.fingerprint, pool: PinnedConnectionPool())
        transport.relay = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: transport.pool, monitorNetwork: false, connect: connect)
        return MacClient(credentials: credentials, requestTimeout: 1, transport: transport)
    }

    private func responseConnection(status: Int = 200, body: String) -> TestPinnedConnection {
        TestPinnedConnection(.scripted([Self.responseBytes(status: status, body: body)]))
    }

    private static func responseBytes(status: Int = 200, body: String) -> Data {
        Data("HTTP/1.1 \(status) Response\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)".utf8)
    }

    private func sentRequest(_ connection: TestPinnedConnection) throws -> (String, [String: JSONValue]) {
        let request = String(decoding: try #require(connection.sent.first), as: UTF8.self)
        let separator = try #require(request.range(of: "\r\n\r\n"))
        let headers = request[..<separator.lowerBound].lowercased()
        let body = try JSONDecoder().decode([String: JSONValue].self, from: Data(request[separator.upperBound...].utf8))
        return (headers, body)
    }
}

private protocol LegacyTerminalOpening {
    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened
}

extension MacClient: LegacyTerminalOpening {}

private protocol LegacyTerminalPolling {
    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput
}

extension MacClient: LegacyTerminalPolling {}

private actor TerminalMuxPeer {
    private let noise: NoiseTransport
    private var outgoing: [StreamMuxFrame] = []

    init(noise: NoiseTransport) { self.noise = noise }

    static func makeSession(
        role: StreamMuxSession.Role, onStream: (@Sendable (RelayMuxStream) -> Void)? = nil,
        onClose: (@Sendable (any Error) -> Void)? = nil
    ) throws -> (StreamMuxSession, TerminalMuxPeer) {
        let key = Curve25519.KeyAgreement.PrivateKey()
        let initiator = NoiseNKInitiator(responderPublicKey: key.publicKey.rawRepresentation, prologue: Data())
        let response = try NoiseNK.respond(staticKey: key, prologue: Data(), initiation: initiator.start(Data())) { _ in Data() }
        let peer = TerminalMuxPeer(noise: response.transport)
        let session = StreamMuxSession(role: role, noise: try initiator.finish(response.message).transport,
                                       initialWindow: RelayWebSocketClient.initialReceiveWindow,
                                       send: { try await peer.receive($0) }, close: {}, onStream: onStream, onClose: onClose)
        return (session, peer)
    }

    private func receive(_ bytes: Data) throws {
        outgoing.append(try StreamMuxFrame.decode(noise.open(bytes)))
    }

    func send(_ frame: StreamMuxFrame, to session: StreamMuxSession) async throws {
        await session.receive(try noise.seal(frame.encode()))
    }

    func takeFrames(_ count: Int) async throws -> [StreamMuxFrame] {
        let deadline = ContinuousClock.now + .seconds(1)
        while outgoing.count < count, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(2))
        }
        let frames = Array(outgoing.prefix(count))
        _ = try #require(frames.count == count)
        outgoing.removeFirst(count)
        return frames
    }
}
