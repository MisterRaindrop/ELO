import CryptoKit
import Foundation
import Testing
@testable import MoshiCore

private typealias Key = Curve25519.KeyAgreement.PrivateKey
private func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

private func handshake(offered: UInt8 = 2, supported: UInt8 = 2) throws -> (NoiseIKSession, NoiseIKSession) {
    let client = Key(), host = Key()
    let (initiator, first) = try NoiseIKInitiator.start(clientPrivateKey: client, hostPublicKey: host.publicKey.rawRepresentation,
                                                       spaceID: "s", hostID: "h", offeredFlags: offered)
    let (second, server) = try NoiseIKResponder.respond(hostPrivateKey: host, spaceID: "s", hostID: "h",
                                                       message: first, supportedFlags: supported) { $0 == client.publicKey.rawRepresentation }
    let session = try initiator.finish(second)
    #expect(session.peer == host.publicKey.rawRepresentation)
    #expect(server.peer == client.publicKey.rawRepresentation)
    #expect(session.handshakeHash == server.handshakeHash)
    return (session, server)
}

@Suite(.timeLimit(.minutes(1)))
struct NoiseIKTests {
    @Test func rustIKGoldenVector() throws {
        // crates/elo-relay-transport/src/ik.rs, snow 0.9.7. Inject only
        // .fixed_ephemeral_key_for_testing_only(&[3;32]) / (&[4;32]) on its two builders.
        func key(_ n: UInt8) throws -> Key { try Key(rawRepresentation: Data(repeating: n, count: 32)) }
        let client = try key(1), host = try key(2)
        let (initiator, first) = try NoiseIKInitiator.start(
            clientPrivateKey: client, hostPublicKey: host.publicKey.rawRepresentation,
            spaceID: "spc_demo", hostID: "host_1", offeredFlags: 2, ephemeral: key(3))
        #expect(first.count == 102)
        #expect(hex(first) == "02015dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22d5ea48b87c259312e4124f5b8ab09dbabfeeac5b1a722c5a59f272aaf50460068fe56a7d56b9976c671dd2a38e2a5c4e717639517a360e0644e8ce13bc75b4dace3de99a")
        let (second, server) = try NoiseIKResponder.respond(
            hostPrivateKey: host, spaceID: "spc_demo", hostID: "host_1", message: first,
            supportedFlags: 2, ephemeral: key(4)) { $0 == client.publicKey.rawRepresentation }
        #expect(second.count == 54)
        #expect(hex(second) == "0202ac01b2209e86354fb853237b5de0f4fab13c7fcbf433a61c019369617fecf10b5c6ff3f4914af3bc60be8026928c404c84ded462")
        let session = try initiator.finish(second)
        #expect(throws: NoiseIKError.invalidMessage) { try initiator.finish(second) }
        #expect(hex(session.handshakeHash) == "92fce49f823e814ebee48348dc1b2452d97e3ce611897aead4222dec9e116458")
        let ready = try session.seal(.ready(session.handshakeHash))
        #expect(hex(ready) == "c05023954267728e23f2fa12ed4cb4b2229ffd8053390d1b5323a5278109411549b276e361d52903d8f3b15cf9f933a90d")
        try server.verifyReady(ready)
        #expect(throws: (any Error).self) { try server.verifyReady(ready) }
        let ack = try server.seal(.readyAck(ok: 1, err: ""))
        #expect(hex(ack) == "4d675eb0e372d2188f00a9c9ecfd46556eb7")
        try session.verifyReadyAck(ack)
        let mux = try NoiseIKFrameTransport(session: session)
        let ping = try StreamMuxFrame(kind: .ping, streamID: 0, value: 42).encode()
        let wires = try mux.sealFrames(ping)
        #expect(wires.map(hex) == ["644562579bc4d043371d6c175bd3c665c949f6d2b68fd61876f2ff0b"])
        #expect(try server.open(wires[0]) == .data(Data([0, 9]) + ping))
        let fin = try server.seal(.fin)
        #expect(hex(fin) == "77d199f319be6f2a7a3df081c9e4940ab2")
        #expect(try session.open(fin) == .fin)
    }

    @Test func negotiationAndValidation() throws {
        let (client, server) = try handshake(offered: 7, supported: 12)
        #expect(client.selectedFlags == 4 && server.selectedFlags == 4)
        #expect(throws: NoiseIKError.coreUnsupported) { try handshake(supported: 0) }
        let (ssh, _) = try handshake(offered: NoiseIK.flagMuxSSH)
        #expect(throws: NoiseIKError.coreUnsupported) { try NoiseIKFrameTransport(session: ssh) }
        #expect(throws: NoiseIKError.invalidFlags) { try NoiseIK.flags(Data([2, 0, 1, 0])) }
        #expect(throws: NoiseIKError.invalidMessage) { try server.verifyReady(client.seal(.ready(Data(repeating: 0, count: 32)))) }
        for malformed: [UInt8] in [[], [1, 2], [2], [2, 2], [2, 0, 255], [4, 0], [5, 1], [6]] {
            #expect(throws: NoiseIKError.invalidMessage) { try NoiseIKFrame.decode(Data(malformed)) }
        }
        #expect(throws: NoiseIKError.invalidMessage) { try client.seal(.data(Data(count: 65_501))) }
        #expect(throws: NoiseIKError.invalidMessage) { try client.open(Data(count: 65_518)) }
    }

    @Test func rejectsInvalidPeersContextReplayAndTamper() throws {
        let client = Key(), host = Key()
        func start(_ pub: Data, _ id: String = "s") throws -> (NoiseIKInitiator, Data) {
            try NoiseIKInitiator.start(clientPrivateKey: client, hostPublicKey: pub, spaceID: id, hostID: "h", offeredFlags: 2)
        }
        for x: UInt8 in [0, 1] {
            #expect(throws: NoiseIKError.invalidKey) { try start(Data([x]) + Data(count: 31)) }
        }
        #expect(throws: NoiseIKError.invalidMessage) { try start(host.publicKey.rawRepresentation, "s\0x") }
        let (init1, first) = try start(host.publicKey.rawRepresentation)
        func respond(_ message: Data, space: String = "s", allow: Bool = true) throws -> (Data, NoiseIKSession) {
            try NoiseIKResponder.respond(hostPrivateKey: host, spaceID: space, hostID: "h",
                                         message: message, supportedFlags: 2) { _ in allow }
        }
        #expect(throws: NoiseIKError.unauthorized) { try respond(first, allow: false) }
        #expect(throws: (any Error).self) { try respond(first, space: "wrong") }
        for offset in [0, 1, 2, 50, 82, 101] {
            var bad = first
            bad[offset] ^= 1
            #expect(throws: (any Error).self) { try respond(bad) }
        }
        let (second, _) = try respond(first)
        let s = try init1.finish(second)
        let (_, replay) = try respond(first)
        #expect(throws: (any Error).self) { try replay.verifyReady(s.seal(.ready(s.handshakeHash))) }
        for offset in [0, 1, 2, 34, 53] {
            let (initiator, message) = try start(host.publicKey.rawRepresentation)
            var bad = try respond(message).0
            bad[offset] ^= 1
            #expect(throws: (any Error).self) { try initiator.finish(bad) }
        }
    }

    @Test func splitCoalescedAndKeepalive() throws {
        let (client, server) = try handshake()
        var mux = try NoiseIKFrameTransport(session: client)
        let a = try StreamMuxFrame(kind: .ping, streamID: 0, value: 42).encode()
        let b = try StreamMuxFrame(kind: .data, streamID: 1, payload: Data([7, 8])).encode()
        #expect(try mux.openFrames(server.seal(.data(Data([0])))) == [])
        #expect(try mux.openFrames(server.seal(.keepalive)) == [])
        #expect(try mux.openFrames(server.seal(.data(Data([9]) + a.prefix(3)))) == [])
        let rest = a.dropFirst(3) + Data([0, 11]) + b + Data([0, 9]) + a
        #expect(try mux.openFrames(server.seal(.data(rest))) == [a, b, a])
        #expect(try mux.openFrames(server.seal(.fin)) == nil)
    }

    @Test(arguments: [65_498, 65_499, 65_501, 65_518])
    func maximumMuxRecords(length: Int) throws {
        let (client, server) = try handshake()
        let sender = try NoiseIKFrameTransport(session: client)
        var receiver = try NoiseIKFrameTransport(session: server)
        let record = try StreamMuxFrame(kind: .data, streamID: 3, payload: Data(repeating: 7, count: length - 9)).encode()
        let wires = try sender.sealFrames(record)
        #expect(wires.count == (length + 2 > 65_500 ? 2 : 1))
        #expect(wires.allSatisfy { $0.count <= 65_517 })
        var received: [Data] = []
        for wire in wires { received += try #require(try receiver.openFrames(wire)) }
        #expect(received == [record])
    }

    @Test(arguments: [0, 8, 65_519, 65_535])
    func invalidRecordLength(length: Int) throws {
        let (client, server) = try handshake()
        var receiver = try NoiseIKFrameTransport(session: client)
        let prefix = withUnsafeBytes(of: UInt16(length).bigEndian) { Data($0) }
        #expect(throws: StreamMuxError.invalidFrame) { try receiver.openFrames(server.seal(.data(prefix))) }
        #expect(throws: StreamMuxError.invalidFrame) { try receiver.sealFrames(Data(count: length)) }
    }

    @Test func readyAckAndDowngradeAtSocketBoundary() async throws {
        for (supported, reason, expected): (UInt8, String, NoiseIKError?) in [
            (0, "", .coreUnsupported), (2, "core_not_enabled", .coreNotEnabled),
            (2, "core_unavailable", .coreUnavailable), (2, "busy", .readyRejected("busy")), (2, "", nil)
        ] {
            let host = Key(), peer = IKPeer(key: host, supported: supported, reason: reason)
            do {
                _ = try await RelayWebSocketClient.handshakeUplinkCore(
                    clientPrivateKey: Key(), hostPublicKey: host.publicKey.rawRepresentation, spaceID: "s", hostID: "h",
                    send: { try await peer.send($0) }, receive: { try await peer.receive() })
                #expect(expected == nil)
            } catch { #expect(error as? NoiseIKError == expected) }
            #expect(await peer.sent == (supported == 0 ? 1 : 2))
        }
    }

    @Test func deadlineIncludesReadyAck() async throws {
        let host = Key(), peer = IKPeer(key: host, supported: 2, reason: "timeout")
        await #expect(throws: RelayWebSocketError.handshakeTimedOut) {
            try await RelayWebSocketClient.handshakeUplinkCore(
                clientPrivateKey: Key(), hostPublicKey: host.publicKey.rawRepresentation, spaceID: "s", hostID: "h",
                timeout: .milliseconds(200), send: { try await peer.send($0) }, receive: { try await peer.receive() })
        }
        #expect(await peer.sent == 2)
    }
}

private actor IKPeer {
    let key: Key
    let supported: UInt8
    let reason: String
    var sent = 0
    private var session: NoiseIKSession?
    private var reply = Data()

    init(key: Key, supported: UInt8, reason: String) {
        self.key = key
        self.supported = supported
        self.reason = reason
    }

    func send(_ bytes: Data) throws {
        sent += 1
        if let session {
            try session.verifyReady(bytes)
            reply = try session.seal(.readyAck(ok: reason.isEmpty ? 1 : 0, err: reason))
        } else {
            (reply, session) = try NoiseIKResponder.respond(hostPrivateKey: key, spaceID: "s", hostID: "h",
                                                            message: bytes, supportedFlags: supported) { _ in true }
        }
    }

    func receive() async throws -> Data {
        if sent == 2 && reason == "timeout" { try await Task.sleep(for: .seconds(60)) }
        return reply
    }
}
