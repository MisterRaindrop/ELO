import CoreImage
import CryptoKit
import Foundation
import Network
import Testing
import Vision
@testable import MoshiCore

@Suite struct RelayPhase2Tests {
    private let pin = String(repeating: "a", count: 64)
    private let publicKey = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation

    private func invitation(_ endpoint: String = "wss://127.0.0.1:8443/ws", fingerprint: String? = nil,
                            key: Data? = nil) throws -> PairingInvitation {
        var parts = URLComponents(string: "moshi://pair")!
        parts.queryItems = [
            .init(name: "v", value: "2"), .init(name: "id", value: "test-mac"), .init(name: "pk", value: Self.encodedKey(key ?? publicKey)),
            .init(name: "relay", value: endpoint), .init(name: "ra", value: "access"),
            .init(name: "code", value: String(repeating: "z", count: 43)),
        ]
        if let fingerprint { parts.queryItems?.append(.init(name: "rf", value: fingerprint)) }
        return try PairingInvitation(parts.string!)
    }

    private static func encodedKey(_ key: Data) -> String {
        key.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    @Test func checksRelayInvitationAndLegacyCredentialDecoding() throws {
        let parsed = try invitation(fingerprint: pin)
        #expect(parsed.baseURL.absoluteString == "https://moshi.local")
        #expect(parsed.fingerprint == SHA256.hash(data: publicKey).map { String(format: "%02x", $0) }.joined())
        #expect(parsed.relay?.relayFingerprint == pin)
        #expect(try invitation("wss://relay.example.com/ws").relay?.relayFingerprint == nil)
        #expect(throws: MacError.invalidInvitation) { try invitation() }
        for endpoint in ["ws://relay.example.com/ws", "wss://relay.example.com:0/ws", "wss://relay.example.com:65536/ws",
                         "wss://user@relay.example.com/ws", "wss://relay.example.com/ws?role=server", "wss://relay.example.com/ws#fragment"] {
            #expect(throws: MacError.invalidInvitation) { try invitation(endpoint, fingerprint: pin) }
        }
        let code = String(repeating: "z", count: 43)
        let encoded = Self.encodedKey(publicKey)
        let qr = "moshi://pair?v=2&id=test-mac&pk=\(encoded)&relay=wss://relay.example.com/ws&ra=access&code=\(code)"
        for suffix in ["&v=2", "&ra=second", "&unknown=a&unknown=b", "&rf", "&rf=UPPER"] {
            #expect(throws: MacError.invalidInvitation) { try PairingInvitation(qr + suffix) }
        }
        #expect(throws: MacError.invalidInvitation) { try PairingInvitation(qr.replacingOccurrences(of: encoded, with: "too-short")) }
        for key in [Data(repeating: 0, count: 32), Data([1]) + Data(repeating: 0, count: 31),
                    Data([0xed]) + Data(repeating: 0xff, count: 30) + Data([0x7f])] {
            #expect(throws: MacError.invalidInvitation) { try invitation(fingerprint: pin, key: key) }
        }
        let decoded = try JSONDecoder().decode(PairedMac.self, from: Data("""
            {"baseURL":"https://mac.example.ts.net","fingerprint":"\(pin)","name":"previous","deviceID":"v1","token":"legacy"}
            """.utf8))
        #expect(decoded.relay == nil)
        var paired = decoded
        paired.relay = parsed.relay
        #expect(try JSONDecoder().decode(PairedMac.self, from: JSONEncoder().encode(paired)) == paired)
    }

    @Test func routesKindsAndInvalidatesOldPoolScopes() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let pool = PinnedConnectionPool()
        let observed = AsyncStream.makeStream(of: RelayKind.self)
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool, monitorNetwork: false) { url, _, kind, _, close in
            #expect(url.path == "/ws")
            #expect(url.query?.contains("kind=\(kind.rawValue)") == true)
            observed.continuation.yield(kind)
            // No streams are opened by this test. Derive transport keys with a separate fixture key pair.
            let fixture = Curve25519.KeyAgreement.PrivateKey()
            let peer = NoiseNKInitiator(responderPublicKey: fixture.publicKey.rawRepresentation, prologue: Data())
            let first = try peer.start(Data())
            let reply = try NoiseNK.respond(staticKey: fixture, prologue: Data(), initiation: first) { _ in Data() }
            let session = try peer.finish(reply.message).transport
            return StreamMuxSession(role: .initiator, noise: session, send: { _ in }, close: {}, onClose: close)
        }
        let one = try await manager.route(for: "/v1/snapshot")
        #expect(try await manager.route(for: "/v1/terminal/poll").poolScope == one.poolScope)
        let bulk = try await manager.route(for: "/v1/files/upload")
        #expect(try await manager.route(for: "/v1/voice/import").poolScope == bulk.poolScope)
        let video = try await manager.route(for: "/v1/simulator/stream")
        #expect(Set([one.poolScope, bulk.poolScope, video.poolScope]).count == 3)
        var kinds = observed.stream.makeAsyncIterator()
        #expect(await kinds.next() == .interactive)
        #expect(await kinds.next() == .bulk)
        #expect(await kinds.next() == .video)
        let old = Phase2Connection()
        pool.put(old, key: one.poolScope + "test", lifetime: 10, scope: one.poolScope)
        let wifi = RelaySessionManager.PathIdentity(status: .satisfied, interfaces: ["en0"], gateways: [])
        await manager.pathChanged(wifi)
        await manager.pathChanged(wifi)
        #expect(!old.wasCancelled)
        #expect(try await manager.route(for: "/v1/snapshot").poolScope == one.poolScope)
        await manager.pathChanged(.init(status: .satisfied, interfaces: ["pdp_ip0"], gateways: []))
        #expect(old.wasCancelled)
        let late = Phase2Connection()
        pool.put(late, key: one.poolScope + "test", lifetime: 10, scope: one.poolScope)
        #expect(late.wasCancelled)
        #expect(pool.take(one.poolScope + "test") == nil)
        #expect(try await manager.route(for: "/v1/snapshot").poolScope != one.poolScope)
    }

    @Test func requestTimeoutProbesSilentPeerAndReplacesSession() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let fixture = Phase2RelayFixture(firstResponds: false)
        let pool = PinnedConnectionPool()
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool, monitorNetwork: false,
                                          probeTimeout: .milliseconds(60)) { _, _, _, _, onClose in
            try await fixture.connect(onClose)
        }
        let origin = URL(string: "https://moshi.local")!
        let transport = PinnedHTTPTransport(origin: origin, fingerprint: pin, pool: pool, relay: manager)
        let dead = try await manager.route(for: "/v1/snapshot")
        let request = URLRequest(url: origin.appending(path: "/v1/snapshot"), timeoutInterval: 0.2)
        await #expect(throws: URLError(.timedOut)) { try await transport.data(for: request) }
        #expect(await fixture.peers[0].requests == 1)
        #expect(await fixture.peers[0].pings == 1)
        #expect(!pool.isActive(dead.poolScope))
        let (body, response) = try await transport.data(for: URLRequest(url: request.url!, timeoutInterval: 2))
        #expect(body == Data("ok".utf8))
        #expect((response as? HTTPURLResponse)?.statusCode == 200)
        #expect(await fixture.peers.count == 2)
    }

    @Test func idleReuseProbesAndReconnectsWithoutWaitingForARequest() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let fixture = Phase2RelayFixture(firstResponds: false)
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: PinnedConnectionPool(), monitorNetwork: false,
                                          idleProbeAfter: .zero, probeTimeout: .milliseconds(60)) { _, _, _, _, onClose in
            try await fixture.connect(onClose)
        }
        let first = try await manager.route(for: "/v1/snapshot")
        let second = try await manager.route(for: "/v1/snapshot")
        #expect(first.poolScope != second.poolScope)
        #expect(await fixture.peers[0].pings == 1)
        #expect(await fixture.peers[0].requests == 0)
        #expect(try await manager.route(for: "/v1/snapshot").poolScope == second.poolScope)
        #expect(await fixture.peers[1].pings == 1)
    }

    @Test func freshRequestEvictsAnIdleStreamAtCapacity() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let fixture = Phase2RelayFixture(firstResponds: true)
        let pool = PinnedConnectionPool()
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool, monitorNetwork: false) { _, _, _, _, onClose in
            try await fixture.connect(onClose)
        }
        let origin = URL(string: "https://moshi.local")!
        let transport = PinnedHTTPTransport(origin: origin, fingerprint: pin, pool: pool, relay: manager)
        let request = URLRequest(url: origin.appending(path: "/v1/snapshot"), timeoutInterval: 2)
        _ = try await transport.data(for: request, replaySafe: true)
        let session = try #require(await fixture.peers[0].session)
        for _ in 0..<15 { _ = try await session.open() }
        await #expect(throws: StreamMuxError.streamLimit) { try await session.open() }
        let (body, _) = try await transport.data(for: request)
        #expect(body == Data("ok".utf8))
        #expect(await fixture.peers[0].resets.contains(1))
        #expect(await fixture.peers.count == 1)
    }

    @Test(arguments: [401, 413]) func fileUploadReadsEarlyRejectionWhileSendIsBlocked(status: Int) async throws {
        let connection = Phase2Connection(status: status)
        var transport = PinnedHTTPTransport(origin: URL(string: "https://moshi.local")!, fingerprint: pin)
        transport.makeConnection = { _, _, _ in connection }
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try Data().write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let handle = try FileHandle(forWritingTo: file)
        try handle.truncate(atOffset: 64 * 1024 * 1024)
        try handle.close()
        var request = URLRequest(url: transport.origin.appending(path: "/v1/files/upload"), timeoutInterval: 1)
        request.httpMethod = "POST"
        let (_, response) = try await transport.upload(for: request, fromFile: file)
        #expect((response as? HTTPURLResponse)?.statusCode == status)
        #expect(connection.bytesSent < 100_000)
        #expect(connection.wasCancelled)
    }

    @Test func decoderStillBoundsCumulativeDownloadBytesAfterDraining() throws {
        var decoder = HTTPResponseDecoder(maximumBody: 6)
        try decoder.append(Data("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nabcd\r\n".utf8))
        #expect(decoder.drainBody() == Data("abcd".utf8))
        #expect(throws: MacError.invalidResponse) { try decoder.append(Data("3\r\nabc\r\n".utf8)) }
    }

    @Test func relayCloseCodesYieldActionableErrors() {
        for (code, expected) in [(4404, RelaySessionError.macOffline), (4503, .syncing), (4401, .revoked), (4504, .macTimedOut)] {
            #expect(RelaySessionError.map(RelayWebSocketError.closed(code: .privateCode(UInt16(code)), reason: nil)) as? RelaySessionError == expected)
        }
        #expect(RelaySessionError.map(RelayWebSocketError.timedOut) as? RelaySessionError == .relayConnectTimedOut)
        #expect(RelaySessionError.map(RelayWebSocketError.handshakeTimedOut) as? RelaySessionError == .handshakeTimedOut)
    }

    @Test func relayRetriesOnceOnTransientMacTimeout4504() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let fixture = Phase2RelayFixture(firstResponds: true)
        let pool = PinnedConnectionPool()
        let attempts = AttemptCounter()
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool,
                                          monitorNetwork: false, macTimeoutRetryDelay: .zero) { _, _, _, _, onClose in
            if await attempts.next() == 1 {
                throw RelayWebSocketError.closed(code: .privateCode(4504), reason: "Mac did not claim the connection")
            }
            return try await fixture.connect(onClose)
        }
        let route = try await manager.route(for: "/v1/snapshot")
        #expect(route.poolScope.contains("interactive"))
        #expect(await attempts.count == 2)
    }

    @Test func relayStopsAfterSingleRetryOnPersistentMacTimeout4504() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let pool = PinnedConnectionPool()
        let attempts = AttemptCounter()
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool,
                                          monitorNetwork: false, macTimeoutRetryDelay: .zero) { _, _, _, _, _ in
            _ = await attempts.next()
            throw RelayWebSocketError.closed(code: .privateCode(4504), reason: "Mac did not claim the connection")
        }
        do {
            _ = try await manager.route(for: "/v1/snapshot")
            Issue.record("Expected persistent 4504 to throw")
        } catch {
            #expect(RelaySessionError.map(error) as? RelaySessionError == .macTimedOut)
        }
        #expect(await attempts.count == 2)
    }

    @Test func relayHandshakeTimeoutLeavesMarginAboveRelayClaimTimeout() {
        #expect(RelayWebSocketClient.defaultHandshakeTimeout >= .seconds(10))
    }

    @Test func relayHandlesMixedSyncing4503ThenMacTimeout4504Sequence() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let fixture = Phase2RelayFixture(firstResponds: true)
        let pool = PinnedConnectionPool()
        let attempts = AttemptCounter()
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool,
                                          monitorNetwork: false, macTimeoutRetryDelay: .zero) { _, _, _, _, onClose in
            switch await attempts.next() {
            case 1: throw RelayWebSocketError.closed(code: .privateCode(4503), reason: "allowlist not ready")
            case 2: throw RelayWebSocketError.closed(code: .privateCode(4504), reason: "Mac did not claim the connection")
            default: return try await fixture.connect(onClose)
            }
        }
        let route = try await manager.route(for: "/v1/snapshot")
        #expect(route.poolScope.contains("interactive"))
        #expect(await attempts.count == 3)
    }

    @Test func relayCancellingOneWaiterDoesNotBlockOrAbortSharedDial() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let fixture = Phase2RelayFixture(firstResponds: true)
        let pool = PinnedConnectionPool()
        let gate = DialGate()
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool,
                                          monitorNetwork: false, macTimeoutRetryDelay: .zero) { _, _, _, _, onClose in
            await gate.wait()
            return try await fixture.connect(onClose)
        }
        let waiter1 = Task { try await manager.route(for: "/v1/snapshot") }
        let waiter2 = Task { try await manager.route(for: "/v1/snapshot") }
        await gate.waitUntilParked()
        while await manager.pendingDialWaiterCount(for: .interactive) < 2 {
            try await Task.sleep(for: .milliseconds(2))
        }
        waiter1.cancel()
        do {
            _ = try await waiter1.value
            Issue.record("Expected cancelled waiter to throw CancellationError immediately")
        } catch is CancellationError {
            // Expected: cancelled caller unblocks while shared dial is still in flight.
        }
        #expect(await manager.pendingDialWaiterCount(for: .interactive) == 1)
        await gate.release()
        let route = try await waiter2.value
        #expect(route.poolScope.contains("interactive"))
        #expect(await manager.pendingDialWaiterCount(for: .interactive) == 0)
        #expect(await fixture.peers.count == 1)
    }

    @Test func relayRetrySleepRespectsCancellation() async throws {
        let endpoint = try #require(invitation(fingerprint: pin).relay)
        let pool = PinnedConnectionPool()
        let attempts = AttemptCounter()
        let manager = RelaySessionManager(endpoint: endpoint, deviceID: "phone", pool: pool,
                                          monitorNetwork: false, macTimeoutRetryDelay: .seconds(5)) { _, _, _, _, _ in
            _ = await attempts.next()
            throw RelayWebSocketError.closed(code: .privateCode(4504), reason: "Mac did not claim the connection")
        }
        let task = Task { try await manager.route(for: "/v1/snapshot") }
        while await attempts.count < 1 { try await Task.sleep(for: .milliseconds(5)) }
        task.cancel()
        await #expect(throws: CancellationError.self) { _ = try await task.value }
        #expect(await attempts.count == 1)
    }
}

private actor DialGate {
    private var parked = false
    private var released = false
    private var dialContinuation: CheckedContinuation<Void, Never>?
    private var parkedContinuation: CheckedContinuation<Void, Never>?

    func wait() async {
        parked = true
        parkedContinuation?.resume()
        parkedContinuation = nil
        if released { return }
        await withCheckedContinuation { dialContinuation = $0 }
    }

    func waitUntilParked() async {
        if parked { return }
        await withCheckedContinuation { parkedContinuation = $0 }
    }

    func release() {
        released = true
        dialContinuation?.resume()
        dialContinuation = nil
    }
}

private actor AttemptCounter {
    private(set) var count = 0
    func next() -> Int {
        count += 1
        return count
    }
}

private actor Phase2RelayFixture {
    let firstResponds: Bool
    private(set) var peers: [Phase2RelayPeer] = []

    init(firstResponds: Bool) { self.firstResponds = firstResponds }

    func connect(_ onClose: @escaping @Sendable (any Error) -> Void) async throws -> StreamMuxSession {
        let key = Curve25519.KeyAgreement.PrivateKey()
        let client = NoiseNKInitiator(responderPublicKey: key.publicKey.rawRepresentation, prologue: Data())
        let reply = try NoiseNK.respond(staticKey: key, prologue: Data(), initiation: client.start(Data())) { _ in Data() }
        let peer = Phase2RelayPeer(noise: reply.transport, responds: firstResponds || !peers.isEmpty)
        let session = StreamMuxSession(role: .initiator, noise: try client.finish(reply.message).transport,
                                       send: peer.receive, close: {}, onClose: onClose)
        peers.append(peer)
        await peer.attach(session)
        return session
    }
}

private actor Phase2RelayPeer {
    let noise: NoiseTransport
    let responds: Bool
    private(set) weak var session: StreamMuxSession?
    private(set) var requests = 0
    private(set) var pings = 0
    private(set) var resets: [UInt32] = []

    init(noise: NoiseTransport, responds: Bool) { self.noise = noise; self.responds = responds }
    func attach(_ session: StreamMuxSession) { self.session = session }

    func receive(_ bytes: Data) async throws {
        let frame = try StreamMuxFrame.decode(noise.open(bytes))
        switch frame.kind {
        case .open:
            try await send(.init(kind: .openAck, streamID: frame.streamID, value: UInt32(StreamMuxFrame.window)))
        case .data:
            requests += 1
            if responds {
                let payload = Data("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok".utf8)
                try await send(.init(kind: .data, streamID: frame.streamID, payload: payload))
            }
        case .ping:
            pings += 1
            if responds { try await send(.init(kind: .pong, streamID: 0, value: frame.value)) }
        case .rst: resets.append(frame.streamID)
        default: break
        }
    }

    private func send(_ frame: StreamMuxFrame) async throws { await session?.receive(try noise.seal(frame.encode())) }
}

private final class Phase2Connection: PinnedConnection, @unchecked Sendable {
    let status: Int
    private let lock = NSLock()
    private var _bytes = 0
    private var _cancelled = false
    private var queue: DispatchQueue?
    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)?
    var unsatisfiedReason: NWPath.UnsatisfiedReason? { nil }
    var bytesSent: Int { lock.withLock { _bytes } }
    var wasCancelled: Bool { lock.withLock { _cancelled } }

    init(status: Int = 200) { self.status = status }

    func start(queue: DispatchQueue) {
        self.queue = queue
        queue.async { self.stateUpdateHandler?(.ready) }
    }
    func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
        let first = lock.withLock { let prior = _bytes; _bytes += data.count; return prior == 0 }
        if first { completion(nil) }
        // Subsequent upload chunks stay blocked until the response cancels the connection.
    }
    func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
        queue?.async {
            completion(Data("HTTP/1.1 \(self.status) Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8), false, nil)
        }
    }
    func cancel() { lock.withLock { _cancelled = true } }
}

@Test(.enabled(if: ProcessInfo.processInfo.environment["MOSHI_PHASE2_ROOT"] != nil))
func phase2MacClientOverRelay() async throws {
    let directory = try #require(ProcessInfo.processInfo.environment["MOSHI_PHASE2_ROOT"])
    let root = URL(fileURLWithPath: directory, isDirectory: true)
    func wait(_ name: String) async throws -> String {
        let file = root.appending(path: name)
        for _ in 0..<2400 {
            if let contents = try? String(contentsOf: file, encoding: .utf8), !contents.isEmpty { return contents }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw CocoaError(.fileReadNoSuchFile, userInfo: [NSFilePathErrorKey: name])
    }
    func mark(_ name: String) throws { try Data("ready".utf8).write(to: root.appending(path: name), options: .atomic) }
    func pair(_ file: String, name: String) async throws -> MacClient {
        try await MacClient.pair(PairingInvitation(wait(file)), deviceName: name)
    }
    func withToken(_ token: String, on client: MacClient) -> MacClient {
        let value = client.credentials
        return MacClient(credentials: PairedMac(baseURL: value.baseURL, fingerprint: value.fingerprint, token: token,
                                                name: value.name, deviceID: value.deviceID, relay: value.relay))
    }
    let qr = try #require(CIImage(contentsOf: root.appending(path: "primary.png")))
    let scaled = qr.transformed(by: CGAffineTransform(scaleX: 5, y: 5))
    let white = CIImage(color: .white).cropped(to: scaled.extent.insetBy(dx: -24, dy: -24))
    let detection = VNDetectBarcodesRequest()
    detection.symbologies = [.qr]
    try VNImageRequestHandler(ciImage: scaled.composited(over: white)).perform([detection])
    let invitationText = try #require(detection.results?.first?.payloadStringValue)
    let invitation = try PairingInvitation(invitationText)
    let client = try await MacClient.pair(invitation, deviceName: "First Relay iPhone")
    let endpoint = try #require(client.credentials.relay)
    #expect(endpoint.relayAccessToken != invitation.relay?.relayAccessToken)
    let snapshot = try await client.snapshot()
    #expect(snapshot.protocol == 1)
    #expect(snapshot.capabilities.contains("mobile:relay"))
    do {
        var events = try await client.openEventStream().makeAsyncIterator()
        #expect(try await events.next()?.type == "hello")
    }
    #expect(try await client.command("task:create", input: ["title": "relay command"]).result["title"].string == "relay command")
    let terminal = try await client.openTerminal(hostID: "test-host", sessionID: "test-session", columns: 100, rows: 30)
    let ready = try await client.pollTerminal(terminal.connectionId, cursor: 0)
    #expect(ready.data == "relay-ready\r\n")
    _ = try await client.mobileFeature(.notificationRegister, input: [
        "bundle": "com.misterraindrop.moshi.ios.dev", "sandbox": true,
        "token": .string(String(repeating: "a", count: 64)), "kind": "bot_needs_you",
    ])

    let previewPort = try #require(Int(ProcessInfo.processInfo.environment["MOSHI_PHASE2_PREVIEW_PORT"] ?? ""))
    let preview = try await client.mobileFeature(.previewOpen, input: ["hostID": "test-host", "port": .number(Double(previewPort)), "requestId": "phase2-preview"])
    let leaseID = try #require(preview["leaseID"].string)
    let channel = try await client.mobileFeature(.previewConnect, input: ["leaseID": .string(leaseID), "requestId": "phase2-channel"])
    let channelID = try #require(channel["channelID"].string)
    let pollInput: JSONValue = ["channelID": .string(channelID), "cursor": 0]
    let poll = Task { try await client.mobileFeature(.previewPoll, input: pollInput) }
    try mark("preview-open")
    try await Task.sleep(for: .milliseconds(150))
    poll.cancel()
    await #expect(throws: CancellationError.self) { try await poll.value }
    try mark("preview-cancelled")
    let afterCancel = try await client.mobileFeature(.previewPoll, input: pollInput)
    #expect(afterCancel["data"].string == Data("preview-after-cancellation".utf8).base64EncodedString())
    _ = try await client.mobileFeature(.previewClose, input: ["leaseID": .string(leaseID)])

    let big = root.appending(path: "transfer.bin")
    async let upload: Void = client.uploadFile(big, hostID: "test-host", directory: "/uploads")
    async let download = client.downloadFile(hostID: "test-host", path: "/transfer.bin")
    async let output = client.pollTerminal(terminal.connectionId, cursor: ready.cursor)
    try await client.writeTerminal(terminal.connectionId, data: "relay-terminal-write")
    #expect(try await output.data == "relay-terminal-write")
    let (_, downloaded) = try await (upload, download)
    defer { try? FileManager.default.removeItem(at: downloaded.deletingLastPathComponent()) }
    let file = try FileHandle(forReadingFrom: downloaded)
    #expect(try file.seekToEnd() == 64 * 1024 * 1024)
    try file.seek(toOffset: 64 * 1024 * 1024 - 1)
    #expect(try file.read(upToCount: 1) == Data([123]))
    try file.close()
    await client.closeTerminal(terminal.connectionId)
    let incorrect = withToken("incorrect-http-token", on: client)
    await #expect(throws: MacError.server("设备授权已失效，请重新配对")) {
        try await incorrect.uploadFile(big, hostID: "test-host", directory: "/uploads")
    }
    let oversized = root.appending(path: "oversized.bin")
    try Data().write(to: oversized)
    let writer = try FileHandle(forWritingTo: oversized)
    try writer.truncate(atOffset: 64 * 1024 * 1024 + 1)
    try writer.close()
    var transport = PinnedHTTPTransport(origin: client.credentials.baseURL, fingerprint: client.credentials.fingerprint)
    transport.relay = RelaySessionManager(endpoint: endpoint, deviceID: client.credentials.deviceID, pool: transport.pool)
    var request = URLRequest(url: URL(string: "https://moshi.local/v1/files/upload?hostId=test-host&directory=/uploads&name=oversized.bin")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(client.credentials.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    let (_, rejected) = try await transport.upload(for: request, fromFile: oversized)
    #expect((rejected as? HTTPURLResponse)?.statusCode == 413)

    let cancelled = Task { try await client.downloadFile(hostID: "test-host", path: "/cancel.bin") }
    _ = try await wait("cancel-download")
    cancelled.cancel()
    await #expect(throws: CancellationError.self) { try await cancelled.value }
    try mark("download-cancelled")
    #expect(try await client.snapshot().protocol == 1)
    try mark("transfers-done")

    let second = try await pair("second.invitation", name: "Second Relay iPhone")
    try mark("second-paired")
    let input: JSONValue = ["title": "resume test"]
    let interrupted = Task { try await client.command("task:create", input: input, requestID: "stable-after-reconnect") }
    _ = try await wait("resumed")
    // The Mac runs a request id once, so the phone resends the interrupted command by itself.
    #expect(try await interrupted.value.result["title"].string == "resume test")
    #expect(try await client.command("task:create", input: input, requestID: "stable-after-reconnect").result["title"].string == "resume test")
    try mark("replay-done")

    let https = try await pair("https.invitation", name: "HTTPS iPhone")
    try mark("https-paired")
    _ = try await wait("both-ready")
    #expect(try await https.snapshot().protocol == 1)
    #expect(try await client.snapshot().protocol == 1)
    await #expect(throws: MacError.server("设备授权已失效，请重新配对")) {
        try await withToken(https.credentials.token, on: client).snapshot()
    }
    #expect(try await withToken(client.credentials.token, on: https).snapshot().protocol == 1)
    let advertised = try #require(try await client.snapshot().directEndpoints)
    #expect(advertised.contains(where: { $0.kind == .tailscale }))
    await client.updateDirectEndpoints(advertised)
    try await waitForPhase2 { await client.routeStatus.kind == .tailscale }
    try mark("isolation-done")

    _ = try await wait("one-revoked")
    await #expect(throws: RelaySessionError.revoked) { try await MacClient(credentials: client.credentials).snapshot() }
    await #expect(throws: MacError.server("设备授权已失效，请重新配对")) {
        try await withToken(client.credentials.token, on: https).snapshot()
    }
    #expect(try await second.snapshot().protocol == 1)
    #expect(try await https.snapshot().protocol == 1)
    try mark("one-verified")
    _ = try await wait("all-revoked")
    await #expect(throws: RelaySessionError.revoked) { try await MacClient(credentials: second.credentials).snapshot() }
    await #expect(throws: MacError.server("设备授权已失效，请重新配对")) {
        try await MacClient(credentials: https.credentials).snapshot()
    }
}
