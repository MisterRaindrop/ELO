import Foundation
import Testing
@testable import MoshiCore

@MainActor private final class TestSimulatorPeer: SimulatorRTCPeer {
    var callbacks: [@MainActor (SimulatorPeerEvent) -> Void] = []
    var received = [SimulatorICECandidate]()
    var sent = [(JSONValue, SimulatorInputChannel)]()
    var closes = 0
    var ready: SimulatorPeerEvent? = .ready(localRelay: false, remoteRelay: false)

    func answer(_ offer: SimulatorRTCOffer, emit: @escaping @MainActor (SimulatorPeerEvent) -> Void) async throws -> String {
        callbacks.append(emit)
        emit(.candidate(.init(candidate: "local", ufrag: "abcd")))
        if let ready { emit(ready) }
        return "answer"
    }

    func add(_ candidate: SimulatorICECandidate) throws { received.append(candidate) }
    func send(_ payload: JSONValue, on channel: SimulatorInputChannel) throws { sent.append((payload, channel)) }
    func close() { closes += 1 }
}

@MainActor private final class TestSimulatorSignals: SimulatorRTCSignaling {
    var now: TimeInterval = 0
    var opens = [String]()
    var restarts = [Int]()
    var answers = [Int]()
    var ice = [Int]()
    var cursors = [Int]()
    var fallbacks = [Bool]()
    var phases: [SimulatorRTCPhase] = []
    var pollFailure: (any Error)?
    var openFailure: (any Error)?
    var lastGeneration = 0

    func openSimulatorRTC(simulatorID: String, preferredFPS: Int, preferredCodec: SimulatorRTCCodec) async throws -> SimulatorRTCOffer {
        opens.append(simulatorID)
        if let openFailure { throw openFailure }
        return offer(simulatorID)
    }

    func restartSimulatorRTC(simulatorID: String, generation: Int) async throws -> SimulatorRTCOffer {
        restarts.append(generation)
        return offer(simulatorID)
    }

    private func offer(_ simulatorID: String) -> SimulatorRTCOffer {
        lastGeneration += 1
        return .init(simulatorID: simulatorID, generation: lastGeneration, sdpOffer: "offer", iceServers: [])
    }

    func answerSimulatorRTC(simulatorID: String, generation: Int, sdpAnswer: String) async throws {
        answers.append(generation)
    }

    func sendSimulatorICE(simulatorID: String, generation: Int, candidate: SimulatorICECandidate) async throws {
        #expect(answers.last == generation)
        ice.append(generation)
    }

    func pollSimulatorRTC(simulatorID: String, generation: Int, cursor: Int) async throws -> SimulatorRTCPoll {
        cursors.append(cursor)
        while phases.isEmpty && pollFailure == nil { try await Task.sleep(for: .milliseconds(2)) }
        try Task.checkCancellation()
        if let pollFailure {
            self.pollFailure = nil
            throw pollFailure
        }
        return .init(simulatorID: simulatorID, generation: generation, cursor: cursor + 1,
                     candidates: [.init(candidate: "remote", ufrag: "abcd")], state: phases.removeFirst(),
                     error: nil, captureFPS: 60, encodeFPS: 55)
    }

    func closeSimulatorRTC(simulatorID: String, generation: Int, fallbackToL3: Bool) async throws {
        fallbacks.append(fallbackToL3)
    }

    func make(_ peer: TestSimulatorPeer?) -> SimulatorTransport {
        .init(simulatorID: "sim", client: self, peer: peer, monitorNetwork: false, now: { self.now })
    }
}

@MainActor struct SimulatorTransportTests {
    private func wait(sourceLocation: SourceLocation = #_sourceLocation, _ predicate: () -> Bool) async throws {
        let timeout = ContinuousClock.now + .seconds(3)
        while !predicate(), ContinuousClock.now < timeout { try await Task.sleep(for: .milliseconds(2)) }
        try #require(predicate(), sourceLocation: sourceLocation)
    }

    @Test func noPeerSkipsNegotiationAndNeverReopensClosedSession() {
        let signals = TestSimulatorSignals()
        let session = signals.make(nil)
        session.start()
        #expect(session.state == .l3)
        #expect(session.state.acceptsInput)
        session.networkPathChanged()
        session.close()
        session.start()
        #expect(session.state == .closed)
        #expect(!session.state.acceptsInput)
        #expect(signals.opens.isEmpty)
    }

    @Test func requiresMatchingPeerAndMacThenRestartsOnPathChange() async throws {
        let signals = TestSimulatorSignals()
        let peer = TestSimulatorPeer()
        let session = signals.make(peer)
        defer { session.close() }
        var states: [SimulatorTransportState] = []
        session.onChange = { states.append($0) }
        session.start()
        try await wait { signals.ice == [1] }
        #expect(session.state == .negotiating)
        #expect(!session.state.acceptsInput)
        signals.phases = [.l1]
        try await wait { session.state == .l1 }
        #expect(peer.received.first?.candidate == "remote")
        var input = SimulatorInputSequencer(desktop: false)
        let beginResult = input.make(["type": "begin", "x": 0, "y": 1])
        let begin = try #require(beginResult)
        try session.send(begin, generation: 1)
        #expect(peer.sent.first?.1 == .reliable)
        let moveResult = input.make(["type": "move", "x": 1, "y": 1])
        let move = try #require(moveResult)
        try session.send(move, generation: 1)
        #expect(peer.sent.last?.1 == .realtime)
        #expect(peer.sent.last?.0["inputSeq"] == 2)
        peer.ready = .ready(localRelay: false, remoteRelay: true)
        session.networkPathChanged()
        session.networkPathChanged()
        #expect(session.state == .switching(.rtc))
        #expect(!session.state.acceptsInput)
        #expect(throws: SimulatorRTCError.transportFailed) { try session.send(move, generation: 1) }
        try await wait { signals.answers == [1, 2] }
        peer.callbacks[0](.failed(.transportFailed))
        peer.callbacks[0](.ready(localRelay: false, remoteRelay: false))
        #expect(session.state == .switching(.rtc))
        signals.phases = [.l2]
        try await wait { session.state == .l2 }
        #expect(session.generation == 2)
        #expect(signals.opens == ["sim"])
        #expect(signals.restarts == [1])
        #expect(states == [.l1, .switching(.rtc), .l2])
        #expect(throws: SimulatorRTCError.transportFailed) { try session.send(move, generation: 1) }
        let releaseResult = input.disconnected()
        let release = try #require(releaseResult)
        try session.send(release, generation: 2)
        #expect(peer.sent.last?.0["generation"] == 2)
        #expect(peer.sent.last?.0["gestureId"] == peer.sent.first?.0["gestureId"])
        #expect(peer.sent.last?.0["type"] == "end")
    }

    @Test func directPromotionWaitsFifteenSecondsButFailureDoesNot() async throws {
        let signals = TestSimulatorSignals()
        let peer = TestSimulatorPeer()
        peer.ready = .ready(localRelay: true, remoteRelay: false)
        signals.phases = [.l2]
        let session = signals.make(peer)
        defer { session.close() }
        session.start()
        try await wait { session.state == .l2 }
        session.receivedFrame(generation: 1)
        peer.callbacks[0](.ready(localRelay: false, remoteRelay: false))
        signals.phases = [.l1]
        try await wait { peer.received.count == 2 }
        signals.now = 14.99
        session.tick()
        #expect(session.state == .l2)
        signals.now = 15
        session.tick()
        #expect(session.state == .l1)
        peer.callbacks[0](.failed(.transportFailed))
        #expect(session.state == .switching(.l3))
        try await wait { session.state == .l3 }
        #expect(signals.fallbacks == [true])
        signals.now = 29
        session.networkPathChanged()
        #expect(session.state == .l3)
        signals.now = 30
        peer.ready = .ready(localRelay: false, remoteRelay: false)
        session.networkPathChanged()
        signals.phases = [.l1]
        try await wait { session.state == .l1 }
        #expect(signals.opens == ["sim", "sim"])
        #expect(session.generation == 2)
    }

    @Test(arguments: [true, false])
    func iceOrFirstFrameTimeoutFallsBackOnSameID(connected: Bool) async throws {
        let signals = TestSimulatorSignals()
        let peer = TestSimulatorPeer()
        let session = signals.make(peer)
        defer { session.close() }
        signals.phases = [connected ? .l1 : .negotiating]
        session.start()
        try await wait { !peer.received.isEmpty }
        session.receivedFrame(generation: 0)
        signals.now = 4.99
        session.tick()
        #expect(session.state == (connected ? .l1 : .negotiating))
        signals.now = 5
        session.tick()
        try await wait { session.state == .l3 }
        #expect(signals.opens == ["sim"])
        #expect(signals.fallbacks == [true])
        #expect(peer.closes == 1)
    }

    @Test func transientPollLossKeepsInputsAndResumesFromLastCursor() async throws {
        let signals = TestSimulatorSignals()
        let peer = TestSimulatorPeer()
        let session = signals.make(peer)
        defer { session.close() }
        signals.phases = [.l1]
        session.start()
        try await wait { session.state == .l1 }
        session.receivedFrame(generation: 1)
        signals.pollFailure = RelaySessionError.networkChanged
        try await wait { session.signalingSuspended }
        #expect(session.state == .l1)
        #expect(session.state.acceptsInput)
        #expect(peer.closes == 0)
        signals.phases = [.l1]
        try await wait { !session.signalingSuspended }
        #expect(Array(signals.cursors.prefix(3)) == [0, 1, 1])
        #expect(signals.restarts.isEmpty)
        #expect(signals.fallbacks.isEmpty)
        #expect(SimulatorRTCError.isTransient(MacError.http(statusCode: 503, code: nil, message: "")))
        #expect(SimulatorRTCError.isTransient(URLError(.cancelled)))
        signals.pollFailure = MacError.http(statusCode: 403, code: nil, message: "")
        try await wait { session.state == .closed }
        #expect(!signals.fallbacks.contains(true))
    }

    @Test(arguments: [SimulatorRTCError.fingerprintMismatch, .revoked, .unauthorized, .sessionClosed, .invalidBinding])
    func securityFailureIsImmediatelyTerminal(error: SimulatorRTCError) async throws {
        let signals = TestSimulatorSignals()
        let peer = TestSimulatorPeer()
        signals.phases = [.l1]
        let session = signals.make(peer)
        session.start()
        try await wait { session.state == .l1 }
        peer.callbacks[0](.failed(error))
        #expect(session.state == .closed)
        #expect(peer.closes == 1)
        session.requestL3()
        session.networkPathChanged()
        session.tick()
        try await wait { !signals.fallbacks.isEmpty }
        #expect(signals.fallbacks == [false])
        #expect(session.state == .closed)
    }

    @Test func closeFromPollAndRevocationDuringOpenNeverActivateL3() async throws {
        let signals = TestSimulatorSignals()
        signals.phases = [.closed]
        let session = signals.make(TestSimulatorPeer())
        session.start()
        try await wait { session.state == .closed }
        #expect(!signals.fallbacks.contains(true))
        let revoked = TestSimulatorSignals()
        revoked.openFailure = RelaySessionError.revoked
        let rejected = revoked.make(TestSimulatorPeer())
        rejected.start()
        try await wait { rejected.state == .closed }
        #expect(revoked.fallbacks.isEmpty)
        #expect(SimulatorRTCError.isTerminal(URLError(.serverCertificateUntrusted)))
        #expect(!SimulatorRTCError.isTransient(RelaySessionError.revoked))
    }
}
