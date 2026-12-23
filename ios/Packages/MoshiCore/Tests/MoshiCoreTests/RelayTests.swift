import CryptoKit
import Foundation
import Network
import Testing
@testable import MoshiCore

private extension Data {
    init(hex: String) {
        let bytes = Array(hex.utf8)
        self = Data(stride(from: 0, to: bytes.count, by: 2).map {
            UInt8(String(decoding: bytes[$0..<$0 + 2], as: UTF8.self), radix: 16)!
        })
    }
}

private struct RelayVectors: Decodable {
    struct Vector: Decodable {
        struct Message: Decodable { let payload, ciphertext: String }
        let init_prologue, init_ephemeral, init_remote_static, resp_ephemeral, resp_static: String
        let handshake_hash: String?
        let messages: [Message]
    }
    struct Moshi: Decodable {
        struct Frame: Decodable {
            let type: UInt8
            let streamId, value: UInt32
            let payload: String?
            let frame, wire: String
        }
        let serverId, prologue, handshakeHash, `init`, response: String
        let kind: String
        let offered, selected: UInt8
        let frames: [Frame]
    }
    let vectors: [Vector]
    let moshi: Moshi

    static func load() throws -> Self {
        let root = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let url = root.appendingPathComponent("tests/fixtures/moshi-noise-nk-vectors.json")
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
    }
}

private func privateKey(_ hex: String) throws -> Curve25519.KeyAgreement.PrivateKey {
    try .init(rawRepresentation: Data(hex: hex))
}

private func noisePair() throws -> (NoiseTransport, NoiseTransport) {
    let secret = Curve25519.KeyAgreement.PrivateKey()
    let initiator = NoiseNKInitiator(responderPublicKey: secret.publicKey.rawRepresentation,
                                     prologue: try NoiseNK.prologue(serverID: "a", kind: .interactive))
    let response = try NoiseNK.respondRelay(staticKey: secret, serverID: "a", kind: .interactive,
                                           initiation: initiator.startRelay())
    let completed = try initiator.finishRelay(response.message)
    return (completed.transport, response.transport)
}

private actor MuxLink {
    var client: StreamMuxSession?
    var server: StreamMuxSession?
    func set(client: StreamMuxSession, server: StreamMuxSession) {
        self.client = client; self.server = server
    }
    func toClient(_ data: Data) async { await client?.receive(data) }
    func toServer(_ data: Data) async { await server?.receive(data) }
    func close() { client = nil; server = nil }
}

private func muxPair() async throws -> (StreamMuxSession, StreamMuxSession, AsyncStream<RelayMuxStream>, MuxLink) {
    let (left, right) = try noisePair()
    let link = MuxLink()
    let incoming = AsyncStream.makeStream(of: RelayMuxStream.self)
    let client = StreamMuxSession(role: .initiator, noise: left, send: link.toServer, close: {})
    let server = StreamMuxSession(role: .responder, noise: right, send: link.toClient,
                                  close: { incoming.continuation.finish() },
                                  onStream: { incoming.continuation.yield($0) })
    await link.set(client: client, server: server)
    return (client, server, incoming.stream, link)
}

private actor CompletionFlag {
    private(set) var done = false
    func complete() { done = true }
}

@Suite(.timeLimit(.minutes(1)))
struct RelayTests {
    @Test func sharedNoiseAndMuxGoldenVectors() throws {
        let fixture = try RelayVectors.load()
        for vector in fixture.vectors {
            let prologue = Data(hex: vector.init_prologue)
            let initiator = NoiseNKInitiator(responderPublicKey: Data(hex: vector.init_remote_static), prologue: prologue)
            let first = try initiator.start(Data(hex: vector.messages[0].payload), ephemeral: privateKey(vector.init_ephemeral))
            #expect(first == Data(hex: vector.messages[0].ciphertext))
            let responder = try NoiseNK.respond(staticKey: privateKey(vector.resp_static), prologue: prologue,
                                                initiation: first, ephemeral: privateKey(vector.resp_ephemeral)) {
                #expect($0 == Data(hex: vector.messages[0].payload))
                return Data(hex: vector.messages[1].payload)
            }
            #expect(responder.message == Data(hex: vector.messages[1].ciphertext))
            let client = try initiator.finish(responder.message)
            #expect(client.payload == Data(hex: vector.messages[1].payload))
            #expect(client.handshakeHash == responder.handshakeHash)
            if let hash = vector.handshake_hash { #expect(client.handshakeHash == Data(hex: hash)) }
            for (index, message) in vector.messages.dropFirst(2).enumerated() {
                let (send, receive) = index % 2 == 0
                    ? (client.transport, responder.transport) : (responder.transport, client.transport)
                let encrypted = try send.encrypt(Data(hex: message.payload))
                #expect(encrypted == Data(hex: message.ciphertext))
                #expect(try receive.decrypt(encrypted) == Data(hex: message.payload))
            }
        }

        let vector = fixture.moshi
        let keys = fixture.vectors[0]
        let kind = try #require(RelayKind(rawValue: vector.kind))
        let prologue = try NoiseNK.prologue(serverID: vector.serverId, kind: kind)
        #expect(prologue == Data(hex: vector.prologue))
        let initiator = NoiseNKInitiator(responderPublicKey: Data(hex: keys.init_remote_static), prologue: prologue)
        let initiation = try initiator.startRelay(offeredFlags: vector.offered, ephemeral: privateKey(keys.init_ephemeral))
        #expect(initiation == Data(hex: vector.`init`))
        let responder = try NoiseNK.respondRelay(staticKey: privateKey(keys.resp_static), serverID: vector.serverId,
                                                 kind: kind, initiation: initiation, supportedFlags: vector.selected,
                                                 ephemeral: privateKey(keys.resp_ephemeral))
        #expect(responder.message == Data(hex: vector.response))
        let client = try initiator.finishRelay(responder.message)
        #expect(client.selectedFlags == vector.selected)
        #expect(client.handshakeHash == Data(hex: vector.handshakeHash))
        for (index, frame) in vector.frames.enumerated() {
            let (send, receive) = index % 2 == 0
                ? (client.transport, responder.transport) : (responder.transport, client.transport)
            let type = try #require(StreamMuxFrame.Kind(rawValue: frame.type))
            let decoded = StreamMuxFrame(kind: type, streamID: frame.streamId, value: frame.value,
                                         payload: Data(hex: frame.payload ?? ""))
            let plain = try decoded.encode()
            #expect(plain == Data(hex: frame.frame))
            let wire = try send.seal(plain)
            #expect(wire == Data(hex: frame.wire))
            #expect(try StreamMuxFrame.decode(receive.open(wire)) == decoded)
        }
    }

    @Test func nonceBoundaryTamperReplayAndLowOrder() throws {
        let (client, server) = try noisePair()
        let one = try client.seal(Data([1]))
        let two = try client.seal(Data([2]))
        var damaged = one
        damaged[damaged.count - 1] ^= 1
        #expect(throws: (any Error).self) { try server.open(damaged) }
        #expect(throws: (any Error).self) { try server.open(two) }
        #expect(try server.open(one) == Data([1]))
        #expect(throws: (any Error).self) { try server.open(one) }
        #expect(try server.open(two) == Data([2]))
        #expect(try client.seal(Data(repeating: 0, count: 65_518)).count == 65_535)
        #expect(throws: NoiseNKError.invalidSize) { try client.seal(Data(repeating: 0, count: 65_519)) }
        #expect(try NoiseNK.nonce(0x0102_0304_0506_0708) == Data(hex: "000000000807060504030201"))
        #expect(throws: NoiseNKError.nonceExhausted) { try NoiseNK.nonce(.max) }
        let lowOrder = NoiseNKInitiator(responderPublicKey: Data(repeating: 0, count: 32), prologue: Data())
        #expect(throws: (any Error).self) { try lowOrder.startRelay() }
        client.close()
        #expect(throws: NoiseNKError.invalidState) { try client.seal(Data([1])) }
    }

    @Test func openAckAndCreditInBothDirections() async throws {
        let (client, server, incoming, link) = try await muxPair()
        let local = try await client.open()
        var iterator = incoming.makeAsyncIterator()
        let remote = try #require(await iterator.next())
        let size = StreamMuxFrame.window + 1
        let request = Data(repeating: 42, count: size)
        let response = Data(repeating: 5, count: size)
        let upload = CompletionFlag()
        let download = CompletionFlag()
        async let sending: Void = { try await local.send(request); await upload.complete() }()
        async let receiving: Void = { try await remote.send(response); await download.complete() }()
        try await Task.sleep(for: .milliseconds(40))
        #expect(await !upload.done)
        #expect(await !download.done)
        var up = Data()
        var down = Data()
        while up.count < size || down.count < size {
            if up.count < size { up.append(try #require(await remote.read())) }
            if down.count < size { down.append(try #require(await local.read())) }
        }
        try await sending
        try await receiving
        #expect(up == request)
        #expect(down == response)
        try await local.finish()
        #expect(try await remote.read() == nil)
        try await remote.finish()
        #expect(try await local.read() == nil)
        await client.close()
        await server.close()
        await link.close()
    }

    @Test(arguments: [StreamMuxFrame.chunk, StreamMuxSession.maxSessionInflightData])
    func halfCloseReturnsSharedCreditExactlyOnce(drained: Int) async throws {
        let (client, server, incoming, link) = try await muxPair()
        var iterator = incoming.makeAsyncIterator()
        let first = try await client.open()
        let reader = try #require(await iterator.next())
        let second = try await client.open()
        let other = try #require(await iterator.next())
        let limit = StreamMuxSession.maxSessionInflightData
        try await first.send(Data(repeating: 1, count: limit))
        try await first.finish() // The loopback has delivered FIN before the first read.
        #expect(await client.inflightData == limit)

        #expect(try await reader.read(maximum: drained)?.count == drained)
        // PING follows queued WINDOW frames, so its PONG is a delivery barrier.
        try await server.checkLiveness()
        try #require(await client.inflightData == limit - drained)
        let payload = Data(repeating: 2, count: drained)
        try await second.send(payload)
        #expect(await client.inflightData == limit)

        if drained == limit {
            #expect(try await reader.read() == nil)
            try await reader.send(Data([3]))
            try await reader.finish()
            #expect(try await first.read() == Data([3]))
            #expect(try await first.read() == nil)
        } else {
            await reader.reset()
            try await server.checkLiveness()
        }
        #expect(await client.inflightData == drained)
        #expect(try await other.read(maximum: limit) == payload)
        try await server.checkLiveness()
        #expect(await client.inflightData == 0)
        await client.close()
        await server.close()
        await link.close()
    }

    @Test func sixteenFullReceiveWindowsFitAndExtraByteExceedsStreamCredit() async throws {
        let (wire, noise) = try noisePair()
        let incoming = AsyncStream.makeStream(of: RelayMuxStream.self)
        let outgoing = AsyncStream.makeStream(of: Data.self)
        let server = StreamMuxSession(role: .responder, noise: noise,
                                      send: { outgoing.continuation.yield($0) },
                                      close: { outgoing.continuation.finish(); incoming.continuation.finish() },
                                      onStream: { stream in
                                          incoming.continuation.yield(stream)
                                      })
        var frames = outgoing.stream.makeAsyncIterator()
        var streams = incoming.stream.makeAsyncIterator()
        let chunk = Data(repeating: 7, count: 32_768)
        var last: RelayMuxStream?
        #expect(StreamMuxFrame.window == 131_072)
        for id in stride(from: UInt32(1), through: 31, by: 2) {
            await server.receive(try wire.seal(StreamMuxFrame(kind: .open, streamID: id, value: 131_072).encode()))
            let ack = try #require(await frames.next())
            #expect(try StreamMuxFrame.decode(wire.open(ack)) == .init(kind: .openAck, streamID: id, value: 131_072))
            last = await streams.next()
            for _ in 0..<4 {
                await server.receive(try wire.seal(StreamMuxFrame(kind: .data, streamID: id, payload: chunk).encode()))
            }
        }
        await server.receive(try wire.seal(StreamMuxFrame(kind: .open, streamID: 33, value: 131_072).encode()))
        let denied = try #require(await frames.next())
        #expect(try StreamMuxFrame.decode(wire.open(denied)) == .init(kind: .rst, streamID: 33, value: 1))
        await server.receive(try wire.seal(StreamMuxFrame(kind: .ping, streamID: 0, value: 7).encode()))
        let pong = try #require(await frames.next())
        #expect(try StreamMuxFrame.decode(wire.open(pong)) == .init(kind: .pong, streamID: 0, value: 7))

        let stream = try #require(last)
        // Leave room in the session budget while stream 1 still has zero credit.
        #expect(try await stream.read(maximum: 131_072) == Data(repeating: 7, count: 131_072))
        await server.receive(try wire.seal(StreamMuxFrame(kind: .data, streamID: 1, payload: Data([8])).encode()))
        await #expect(throws: StreamMuxError.creditExceeded) { _ = try await stream.read() }
        wire.close()
    }

    @Test func openTimeoutAndCancellationReleaseStreams() async throws {
        let (noise, wire) = try noisePair()
        let output = AsyncStream.makeStream(of: Data.self)
        let session = StreamMuxSession(role: .initiator, noise: noise,
                                       send: { output.continuation.yield($0) }, close: { output.continuation.finish() })
        var frames = output.stream.makeAsyncIterator()
        await #expect(throws: StreamMuxError.openTimedOut) { _ = try await session.open(timeout: .milliseconds(30)) }
        for kind in [StreamMuxFrame.Kind.open, .rst] {
            let frame = try #require(await frames.next())
            #expect(try StreamMuxFrame.decode(wire.open(frame)).kind == kind)
        }
        let pending = Task { try await session.open() }
        let open = try #require(await frames.next())
        #expect(try StreamMuxFrame.decode(wire.open(open)).streamID == 3)
        pending.cancel()
        await #expect(throws: StreamMuxError.reset(1)) { _ = try await pending.value }
        let reset = try #require(await frames.next())
        #expect(try StreamMuxFrame.decode(wire.open(reset)) == .init(kind: .rst, streamID: 3, value: 1))
        await session.close()
    }

    @Test func fullControlQueueAndSessionCloseReleasePendingOperations() async throws {
        let (noise, wire) = try noisePair()
        let output = AsyncStream.makeStream(of: Data.self)
        let release = AsyncStream.makeStream(of: Void.self)
        let session = StreamMuxSession(role: .initiator, noise: noise, send: { data in
            output.continuation.yield(data)
            if try StreamMuxFrame.decode(wire.open(data)).kind == .data {
                var gate = release.stream.makeAsyncIterator()
                _ = await gate.next()
            }
        }, close: { output.continuation.finish(); release.continuation.finish() })
        var frames = output.stream.makeAsyncIterator()
        let opened = Task { try await session.open() }
        _ = try #require(await frames.next())
        await session.receive(try wire.seal(StreamMuxFrame(kind: .openAck, streamID: 1, value: 131_072).encode()))
        let stream = try await opened.value
        let writing = Task { try await stream.send(Data(repeating: 1, count: 131_073)) }
        _ = try #require(await frames.next())
        let finishing = Task { try await stream.finish() }
        let reading = Task { try await stream.read() }
        let opening = Task { try await session.open() }
        for _ in 0...256 { await session.ping() }
        await #expect(throws: StreamMuxError.queueFull) { try await writing.value }
        await #expect(throws: StreamMuxError.queueFull) { try await finishing.value }
        await #expect(throws: StreamMuxError.queueFull) { _ = try await reading.value }
        await #expect(throws: StreamMuxError.queueFull) { _ = try await opening.value }
    }

    @Test func resetWakesPendingReadAndPreservesOtherStreams() async throws {
        let (client, server, incoming, link) = try await muxPair()
        let local = try await client.open()
        var iterator = incoming.makeAsyncIterator()
        let remote = try #require(await iterator.next())
        let adapter = NoiseStreamConnection(session: client)
        try await withCheckedThrowingContinuation { (ready: CheckedContinuation<Void, any Error>) in
            adapter.stateUpdateHandler = { state in
                if case .ready = state { ready.resume() }
            }
            adapter.start(queue: DispatchQueue(label: "moshi.relay.adapter-test"))
        }
        adapter.stateUpdateHandler = nil
        let second = try #require(await iterator.next())
        async let sent: Void = withCheckedThrowingContinuation { (done: CheckedContinuation<Void, any Error>) in
            adapter.send(Data([77])) { error in
                if let error { done.resume(throwing: error) }
                else { done.resume() }
            }
        }
        #expect(try await second.read() == Data([77]))
        try await sent
        await #expect(throws: StreamMuxError.reset(42)) {
            async let rst: Void = {
                try? await Task.sleep(for: .milliseconds(20))
                await remote.reset(code: 42)
            }()
            _ = try await local.read()
            await rst
        }
        try await second.send(Data([13]))
        let reply = await withCheckedContinuation { done in
            adapter.receive { data, eof, error in
                #expect(!eof && error == nil)
                done.resume(returning: data)
            }
        }
        #expect(reply == Data([13]))
        adapter.cancel()
        await client.close()
        await server.close()
        await link.close()
    }

    @Test func noiseConnectionQueuesReadsAndWritesFIFOAndReportsSessionFailure() async throws {
        let (client, server, incoming, link) = try await muxPair()
        let adapter = NoiseStreamConnection(session: client)
        let states = AsyncStream.makeStream(of: String.self)
        var state = states.stream.makeAsyncIterator()
        adapter.stateUpdateHandler = {
            switch $0 {
            case .ready: states.continuation.yield("ready")
            case .failed(.posix(.ECONNRESET)): states.continuation.yield("failed")
            default: break
            }
        }
        adapter.start(queue: DispatchQueue(label: "moshi.relay.fifo-test"))
        #expect(await state.next() == "ready")
        var iterator = incoming.makeAsyncIterator()
        let remote = try #require(await iterator.next())

        let callbacks = AsyncStream.makeStream(of: Int.self)
        var completion = callbacks.stream.makeAsyncIterator()
        let payload = Data(repeating: 3, count: StreamMuxFrame.window + 1)
        adapter.send(payload) { callbacks.continuation.yield($0 == nil ? 1 : -1) }
        adapter.send(Data([4])) { callbacks.continuation.yield($0 == nil ? 2 : -2) }
        var read = Data()
        while read.count <= payload.count { read.append(try #require(await remote.read())) }
        #expect(read == payload + Data([4]))
        #expect(await completion.next() == 1)
        #expect(await completion.next() == 2)

        for value in [UInt8(5), 6] {
            adapter.receive { bytes, eof, error in
                callbacks.continuation.yield(bytes == Data([value]) && !eof && error == nil ? Int(value) : -Int(value))
            }
        }
        try await remote.send(Data([5]))
        #expect(await completion.next() == 5)
        try await remote.send(Data([6]))
        #expect(await completion.next() == 6)
        adapter.receive { _, _, error in callbacks.continuation.yield(error == .posix(.ECONNRESET) ? 7 : -7) }
        await client.close()
        #expect(await state.next() == "failed")
        #expect(await completion.next() == 7)
        adapter.cancel()
        await server.close()
        await link.close()
    }
}

extension RelayTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["MOSHI_RELAY_SWIFT_URL"] != nil))
    func relayLiveOverIPv4() async throws {
        let env = ProcessInfo.processInfo.environment
        let url = try #require(URL(string: env["MOSHI_RELAY_SWIFT_URL"] ?? ""))
        let fingerprint = try #require(env["MOSHI_RELAY_SWIFT_PIN"])
        let token = try #require(env["MOSHI_RELAY_SWIFT_TOKEN"])
        let publicKey = try #require(env["MOSHI_RELAY_SWIFT_PUBLIC_KEY"])
        let id = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "serverId" })?.value)
        let wrongPin = (fingerprint.first == "0" ? "1" : "0") + fingerprint.dropFirst()
        let blocked = try RelayWebSocketClient(url: url, fingerprint: wrongPin, token: token)
        await #expect(throws: (any Error).self) { try await blocked.start(timeout: .seconds(3)) }
        blocked.close()

        let probe = try #require(URL(string: env["MOSHI_RELAY_SWIFT_PING_URL"] ?? ""))
        try await checkWebSocketPingPong(url: probe, fingerprint: fingerprint, token: token)
        async let badToken: Void = assertRelayClose(url: url, fingerprint: fingerprint, token: "invalid-test-token", code: 4401)
        async let macOffline: Void = assertRelayClose(url: replacingQuery(url, "serverId", "offline"),
                                                      fingerprint: fingerprint, token: token, code: 4404)
        async let allowlistNotReady: Void = assertRelayClose(url: replacingQuery(url, "serverId", "not-ready"),
                                                              fingerprint: fingerprint, token: token, code: 4503)
        async let timedOut: Void = assertRelayClose(url: replacingQuery(url, "kind", "video"),
                                                     fingerprint: fingerprint, token: token, code: 4504)
        let session = try await RelayWebSocketClient.connect(url: url, fingerprint: fingerprint, token: token,
                                                             serverID: id, kind: .interactive,
                                                             responderPublicKey: Data(hex: publicKey))
        let a = try await session.open()
        let b = try await session.open()
        let c = try await session.open()
        let payload = Data(repeating: 91, count: 512 * 1024 + 19)
        async let upload = self.http(a, method: "POST", body: payload)
        async let simple = self.http(b, method: "GET", body: Data())
        async let parallel = self.http(c, method: "POST", body: payload)
        #expect(try await upload == payload)
        #expect(try await simple == Data("ok".utf8))
        #expect(try await parallel == payload)
        #expect(try await http(b, method: "GET", body: Data()) == Data("ok".utf8))
        await session.close()
        try await badToken
        try await macOffline
        try await allowlistNotReady
        try await timedOut
    }

    private func replacingQuery(_ url: URL, _ name: String, _ value: String) throws -> URL {
        var components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        components.queryItems = components.queryItems?.map { $0.name == name ? .init(name: name, value: value) : $0 }
        return try #require(components.url)
    }

    private func assertRelayClose(url: URL, fingerprint: String, token: String, code: UInt16) async throws {
        let socket = try RelayWebSocketClient(url: url, fingerprint: fingerprint, token: token)
        defer { socket.close() }
        try await socket.start()
        do {
            _ = try await socket.receive()
            Issue.record("Expected WebSocket close code \(code)")
        } catch RelayWebSocketError.closed(let actual, _) {
            #expect(actual == .privateCode(code))
        }
    }

    private func checkWebSocketPingPong(url: URL, fingerprint: String, token: String) async throws {
        let socket = try RelayWebSocketClient(url: url, fingerprint: fingerprint, token: token)
        defer { socket.close() }
        try await socket.start()
        #expect(try await socket.receive() == Data([9]))
    }

    private func http(_ stream: RelayMuxStream, method: String, body: Data) async throws -> Data {
        let header = Data("\(method) /echo HTTP/1.1\r\nHost: moshi.local\r\nContent-Length: \(body.count)\r\n\r\n".utf8)
        async let sent: Void = stream.send(header + body)
        var response = Data()
        var bodyOffset: Int?
        let size = method == "GET" ? 2 : body.count
        while bodyOffset == nil || response.count < bodyOffset! + size {
            response.append(try #require(await stream.read()))
            if bodyOffset == nil, let delimiter = response.range(of: Data("\r\n\r\n".utf8)) {
                bodyOffset = delimiter.upperBound
                #expect(String(decoding: response.prefix(delimiter.lowerBound), as: UTF8.self).hasPrefix("HTTP/1.1 200"))
            }
        }
        try await sent
        return Data(response.dropFirst(try #require(bodyOffset)))
    }
}
