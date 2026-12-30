import Foundation
import Network

public enum SimulatorTransportState: Equatable, Sendable {
    public enum Target: Sendable { case rtc, l3 }
    case negotiating, l1, l2, switching(Target), l3, closed

    public var isRTC: Bool { self == .l1 || self == .l2 }
    public var acceptsInput: Bool { isRTC || self == .l3 }
}

/// The SDK adapter must check the remote DTLS fingerprint against the authenticated
/// offer and report .ready only after both input channels are open. Never retain
/// or log the SDP, candidate addresses or ICE credentials beyond negotiation.
@MainActor public protocol SimulatorRTCPeer: AnyObject {
    func answer(_ offer: SimulatorRTCOffer, emit: @escaping @MainActor (SimulatorPeerEvent) -> Void) async throws -> String
    func add(_ candidate: SimulatorICECandidate) throws
    func send(_ payload: JSONValue, on channel: SimulatorInputChannel) throws
    func close()
}

public enum SimulatorPeerEvent: Sendable {
    case ready(localRelay: Bool, remoteRelay: Bool)
    case candidate(SimulatorICECandidate)
    case failed(SimulatorRTCError)
    case sourceFPS(capture: Double, encode: Double)
    case acknowledged(opId: String, hostReceived: TimeInterval?, hostSent: TimeInterval?)
}

/// Owns the control plane for exactly one already-open simulator. The transport
/// generation is issued by the Mac. A separate local attempt fences late callbacks
/// while a new offer is still in flight.
@MainActor public final class SimulatorTransport {
    public let simulatorID: String
    public private(set) var state: SimulatorTransportState = .negotiating
    public private(set) var generation = 0
    public private(set) var signalingSuspended = false
    public var onChange: ((SimulatorTransportState) -> Void)?
    public var onSourceFPS: ((Double?, Double?) -> Void)?
    public var onAcknowledgement: ((String, TimeInterval?, TimeInterval?) -> Void)?

    private let client: any SimulatorRTCSignaling
    private let peer: (any SimulatorRTCPeer)?
    private let now: () -> TimeInterval
    private let monitor: NWPathMonitor?
    private var path: RelaySessionManager.PathIdentity?
    private var attempt = 0
    private var answered = false
    private var macPhase: SimulatorRTCPhase?
    private var selected: SimulatorTransportState?
    private var deadline: TimeInterval?
    private var upgradeAfter: TimeInterval = 0
    private var signalingTask: Task<Void, Never>?
    private var iceTask: Task<Void, Never>?
    private var localCandidates: [SimulatorICECandidate] = []
    private var candidateCount = 0
    private var timer: Task<Void, Never>?
    private var preferredFPS = 60

    public init(simulatorID: String, client: any SimulatorRTCSignaling, peer: (any SimulatorRTCPeer)?,
                monitorNetwork: Bool = true, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.simulatorID = simulatorID
        self.client = client
        self.peer = peer
        self.now = now
        monitor = monitorNetwork && peer != nil ? NWPathMonitor() : nil
    }

    deinit {
        monitor?.cancel()
        timer?.cancel()
        signalingTask?.cancel()
        iceTask?.cancel()
    }

    public func start(preferredFPS: Int = 60) {
        guard attempt == 0, state != .closed else { return }
        self.preferredFPS = min(120, max(1, preferredFPS))
        guard peer != nil else {
            attempt += 1
            transition(.l3)
            return
        }
        monitor?.pathUpdateHandler = { [weak self] path in
            let interfaces = path.availableInterfaces.filter { path.usesInterfaceType($0.type) }
            let identity = RelaySessionManager.PathIdentity(status: path.status, interfaces: Set(interfaces.map(\.name)),
                                                            gateways: Set(path.gateways))
            Task { @MainActor in
                guard let self else { return }
                let previous = self.path
                self.path = identity
                if let previous, identity != previous, identity.status == .satisfied { self.networkPathChanged() }
            }
        }
        monitor?.start(queue: DispatchQueue(label: "moshi.simulator.rtc.path"))
        timer = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                self?.tick()
            }
        }
        negotiate(restart: false)
    }

    public func networkPathChanged() {
        if state.isRTC {
            negotiate(restart: true)
        } else if state == .l3, peer != nil, now() >= upgradeAfter {
            negotiate(restart: false)
        }
    }

    /// First-frame and sustained-stall detection can also be provided by the peer.
    public func receivedFrame(generation: Int) {
        if state.isRTC, generation == self.generation { deadline = nil }
    }

    func tick() {
        if let deadline, now() >= deadline {
            fallback()
        } else if state == .l2, selected == .l1, now() >= upgradeAfter {
            activateSelectedPair()
        }
    }

    private func transition(_ next: SimulatorTransportState) {
        guard state != .closed, state != next else { return }
        state = next
        onChange?(next)
    }

    private func invalidateAttempt() {
        attempt += 1
        signalingTask?.cancel()
        signalingTask = nil
        iceTask?.cancel()
        iceTask = nil
        localCandidates.removeAll()
        candidateCount = 0
        answered = false
        macPhase = nil
        selected = nil
        deadline = nil
        signalingSuspended = false
    }

    private func negotiate(restart: Bool) {
        guard let peer else { return }
        invalidateAttempt()
        if state != .negotiating { transition(.switching(.rtc)) }
        deadline = now() + 5
        let token = attempt
        let previous = generation
        signalingTask = Task { [weak self, client, simulatorID, preferredFPS] in
            do {
                try Task.checkCancellation()
                let offer = try await restart
                    ? client.restartSimulatorRTC(simulatorID: simulatorID, generation: previous)
                    : client.openSimulatorRTC(simulatorID: simulatorID, preferredFPS: preferredFPS, preferredCodec: .h264)
                guard self?.attempt == token else { return }
                guard (offer.simulatorID ?? simulatorID) == simulatorID, offer.generation > previous else {
                    throw SimulatorRTCError.invalidBinding
                }
                self?.generation = offer.generation
                let answer = try await peer.answer(offer) { [weak self] event in
                    guard let self, self.attempt == token else { return }
                    self.handle(event)
                }
                guard self?.attempt == token else { return }
                try await client.answerSimulatorRTC(simulatorID: simulatorID, generation: offer.generation, sdpAnswer: answer)
                guard self?.attempt == token else { return }
                let generation = offer.generation
                self?.answered = true
                self?.sendCandidates()
                self?.activateSelectedPair()
                var cursor = 0
                while self?.attempt == token {
                    do {
                        let update = try await client.pollSimulatorRTC(simulatorID: simulatorID, generation: generation, cursor: cursor)
                        guard let self, self.attempt == token else { return }
                        self.signalingSuspended = false
                        guard update.generation == self.generation, (update.simulatorID ?? simulatorID) == simulatorID,
                              update.cursor >= cursor else { throw SimulatorRTCError.invalidBinding }
                        if update.state == .closed || update.error.map(SimulatorRTCError.isTerminalCode) == true {
                            throw SimulatorRTCError.sessionClosed
                        }
                        if update.state == .l3 || update.error != nil { throw SimulatorRTCError.transportFailed }
                        self.macPhase = update.state
                        if update.state == .switching, self.state.isRTC {
                            self.deadline = self.now() + 5
                            self.transition(.switching(.rtc))
                        }
                        self.activateSelectedPair()
                        for candidate in update.candidates { try peer.add(candidate) }
                        self.onSourceFPS?(update.captureFPS, update.encodeFPS)
                        if update.cursor == cursor { try await Task.sleep(for: .milliseconds(100)) }
                        cursor = update.cursor
                    } catch {
                        guard self?.attempt == token, SimulatorRTCError.isTransient(error) else { throw error }
                        // A relay reset invalidates signaling only. Keep the verified
                        // peer and its input channels alive, resume at the same cursor.
                        self?.signalingSuspended = true
                        try await Task.sleep(for: .milliseconds(300))
                    }
                }
            } catch {
                guard self?.attempt == token else { return }
                self?.failed(error)
            }
        }
    }

    private func handle(_ event: SimulatorPeerEvent) {
        switch event {
        case let .ready(local, remote):
            selected = local || remote ? .l2 : .l1
            activateSelectedPair()
        case .candidate(let candidate):
            guard candidateCount < 64 else { return }
            candidateCount += 1
            localCandidates.append(candidate)
            sendCandidates()
        case .failed(let error): failed(error)
        case let .sourceFPS(capture, encode):
            if state.isRTC { onSourceFPS?(capture, encode) }
        case let .acknowledged(id, received, sent):
            if state.isRTC { onAcknowledgement?(id, received, sent) }
        }
    }

    private func activateSelectedPair() {
        guard answered, let selected, state != selected,
              macPhase == (selected == .l1 ? .l1 : .l2) else { return }
        if state == .l2, selected == .l1, now() < upgradeAfter { return }
        if state.isRTC { transition(.switching(.rtc)) }
        upgradeAfter = now() + 15
        deadline = now() + 5
        transition(selected)
    }

    private func sendCandidates() {
        guard answered, iceTask == nil, !localCandidates.isEmpty else { return }
        let token = attempt
        iceTask = Task { [weak self, client, simulatorID, generation] in
            defer { if self?.attempt == token { self?.iceTask = nil } }
            while let self, self.attempt == token, !self.localCandidates.isEmpty {
                let candidate = self.localCandidates.removeFirst()
                do {
                    try await client.sendSimulatorICE(simulatorID: simulatorID, generation: generation, candidate: candidate)
                } catch {
                    guard self.attempt == token else { return }
                    if SimulatorRTCError.isTransient(error), self.state.isRTC { continue }
                    self.failed(error)
                    return
                }
            }
        }
    }

    public func send(_ packet: SimulatorInputPacket, generation: Int) throws {
        guard let peer, state.isRTC, self.generation == generation else { throw SimulatorRTCError.transportFailed }
        try peer.send(packet.payload(generation: generation), on: packet.channel)
    }

    public func failed(_ error: any Error) {
        guard state != .closed else { return }
        if SimulatorRTCError.isTerminal(error) || state == .l3 || state == .switching(.l3) {
            close()
        } else {
            fallback()
        }
    }

    public func requestL3() {
        fallback()
    }

    private func fallback() {
        guard state != .closed, state != .l3, state != .switching(.l3) else { return }
        invalidateAttempt()
        transition(.switching(.l3))
        peer?.close()
        let token = attempt
        signalingTask = Task { [weak self, client, simulatorID, generation] in
            do {
                try Task.checkCancellation()
                if generation > 0 {
                    try await client.closeSimulatorRTC(simulatorID: simulatorID, generation: generation, fallbackToL3: true)
                }
                guard let self, self.attempt == token else { return }
                self.upgradeAfter = self.now() + 15
                self.transition(.l3)
            } catch {
                if self?.attempt == token { self?.close() }
            }
        }
    }

    public func close() {
        guard state != .closed else { return }
        let needsClose = generation > 0 && state != .l3
        invalidateAttempt()
        monitor?.cancel()
        timer?.cancel()
        peer?.close()
        transition(.closed)
        if needsClose {
            Task { [client, simulatorID, generation] in
                try? await client.closeSimulatorRTC(simulatorID: simulatorID, generation: generation, fallbackToL3: false)
            }
        }
    }
}
