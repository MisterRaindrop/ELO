import CoreMedia
import CoreVideo
import Dispatch
import Foundation
@preconcurrency import WebRTC

// MARK: - IPC Contracts (matches src/main/mobile/mobile-simulator-rtc.ts)

struct RTCIceServerInput: Decodable, Sendable {
    let urls: [String]
    let username: String?
    let credential: String?
}

struct RTCOpenRequest: Decodable, Sendable {
    let generation: Int
    let simulatorID: String
    let preferredFPS: Int?
    let preferredCodec: String?
    let iceRestart: Bool?
    let iceServers: [RTCIceServerInput]?
    let disableEncryption: Bool?
    let minDtlsVersion: String?
    let tcpCandidates: Bool?
    let inputEnabled: Bool?
}

struct RTCAnswerRequest: Decodable, Sendable {
    let generation: Int
    let sdpAnswer: String
    let remoteFingerprint: String
}

struct RTCIceCandidatePayload: Codable, Sendable, Equatable {
    let candidate: String
    let sdpMid: String?
    let sdpMLineIndex: Int?
    let ufrag: String
}

struct RTCIceRequest: Decodable, Sendable {
    let generation: Int
    let candidate: RTCIceCandidatePayload
}

struct RTCFreezeRequest: Decodable, Sendable {
    let generation: Int
}

struct RTCActivateRequest: Decodable, Sendable {
    let generation: Int
    let state: String
    let maxFPS: Int?
    let maxBitrate: Int?
}

struct RTCCloseRequest: Decodable, Sendable {
    let generation: Int
    let fallbackToL3: Bool?
}

struct RTCOfferResult: Encodable, Sendable {
    let sdpOffer: String
}

enum RTCEventPayload: Encodable, Sendable {
    case candidate(generation: Int, candidate: RTCIceCandidatePayload)
    case connected(
        generation: Int,
        local: String,
        remote: String,
        dtlsVersion: String,
        localFingerprint: String,
        remoteFingerprint: String
    )
    case disconnected(generation: Int)
    case stalled(generation: Int)
    case securityError(generation: Int)
    case closed(generation: Int)

    private enum CodingKeys: String, CodingKey {
        case generation, type, candidate, local, remote, dtlsVersion, localFingerprint, remoteFingerprint
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .candidate(generation, candidate):
            try container.encode(generation, forKey: .generation)
            try container.encode("candidate", forKey: .type)
            try container.encode(candidate, forKey: .candidate)
        case let .connected(generation, local, remote, dtlsVersion, localFingerprint, remoteFingerprint):
            try container.encode(generation, forKey: .generation)
            try container.encode("connected", forKey: .type)
            try container.encode(local, forKey: .local)
            try container.encode(remote, forKey: .remote)
            try container.encode(dtlsVersion, forKey: .dtlsVersion)
            try container.encode(localFingerprint, forKey: .localFingerprint)
            try container.encode(remoteFingerprint, forKey: .remoteFingerprint)
        case let .disconnected(generation):
            try container.encode(generation, forKey: .generation)
            try container.encode("disconnected", forKey: .type)
        case let .stalled(generation):
            try container.encode(generation, forKey: .generation)
            try container.encode("stalled", forKey: .type)
        case let .securityError(generation):
            try container.encode(generation, forKey: .generation)
            try container.encode("securityError", forKey: .type)
        case let .closed(generation):
            try container.encode(generation, forKey: .generation)
            try container.encode("closed", forKey: .type)
        }
    }
}

// MARK: - SDP & Candidate Security Helpers

enum WebRTCSDPHelper {
    /// Extracts uppercase SHA-256 fingerprint hex (`AA:BB:...`) from an SDP description.
    static func extractFingerprint(from sdp: String) -> String? {
        for raw in sdp.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.lowercased().hasPrefix("a=fingerprint:sha-256 ") {
                let value = String(line.dropFirst("a=fingerprint:sha-256 ".count)).trimmingCharacters(in: .whitespaces)
                return value.uppercased()
            }
        }
        return nil
    }

    /// Extracts `a=ice-ufrag:` from an SDP description.
    static func extractUfrag(from sdp: String) -> String? {
        for raw in sdp.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.hasPrefix("a=ice-ufrag:") {
                return String(line.dropFirst("a=ice-ufrag:".count)).trimmingCharacters(in: .whitespaces)
            }
        }
        return nil
    }

    /// Normalizes WebRTC stats `tlsVersion` (e.g. "FEFD", "FEFC", "DTLS 1.2", "1.3") to "1.2" or "1.3".
    static func normalizeDTLSVersion(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let upper = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        switch upper {
        case "FEFD", "0XFEFD", "DTLS 1.2", "DTLS1.2", "1.2", "TLSV1.2":
            return "1.2"
        case "FEFC", "0XFEFC", "DTLS 1.3", "DTLS1.3", "1.3", "TLSV1.3":
            return "1.3"
        default:
            return nil
        }
    }

    /// Filters a trickle ICE candidate to UDP-only numeric IP candidates (no TCP, no mDNS `.local`).
    static func sanitizeUDPCandidate(
        sdp: String,
        sdpMid: String?,
        sdpMLineIndex: Int32,
        fallbackUfrag: String
    ) -> RTCIceCandidatePayload? {
        let stripped = sdp.hasPrefix("a=") ? String(sdp.dropFirst(2)) : sdp
        let parts = stripped.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
        guard parts.count >= 8,
              parts[0].hasPrefix("candidate:"),
              parts[1] == "1",
              parts[2].lowercased() == "udp",
              parts[6] == "typ" else { return nil }
        let host = parts[4]
        if host.lowercased().hasSuffix(".local") || host.contains("%") { return nil }
        let ufrag: String
        if let idx = parts.firstIndex(of: "ufrag"), idx + 1 < parts.count {
            ufrag = parts[idx + 1]
        } else {
            ufrag = fallbackUfrag
        }
        guard !ufrag.isEmpty else { return nil }
        let mLine = (0...1).contains(sdpMLineIndex) ? Int(sdpMLineIndex) : nil
        return RTCIceCandidatePayload(
            candidate: stripped,
            sdpMid: sdpMid,
            sdpMLineIndex: mLine,
            ufrag: ufrag
        )
    }

    /// Strips any inline non-UDP or `.local` candidates from SDP before sending across signaling.
    static func sanitizeSDP(_ sdp: String) -> String {
        let lines = sdp.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false)
        var kept: [String] = []
        kept.reserveCapacity(lines.count)
        for raw in lines {
            let line = String(raw)
            if line.isEmpty { continue }
            if line.hasPrefix("a=candidate:") {
                if sanitizeUDPCandidate(sdp: line, sdpMid: nil, sdpMLineIndex: 0, fallbackUfrag: "x") == nil {
                    continue
                }
            }
            kept.append(line)
        }
        return kept.joined(separator: "\r\n") + "\r\n"
    }
}

// MARK: - Hardware H.264 Level 5.1 / 5.2 Encoder Factory

private enum HighFPSH264Codecs {
    static let all: [RTCVideoCodecInfo] = {
        // Explicit H.264 High Level 5.1 (640c33), High Level 5.2 (640c34), and
        // Constrained Baseline Level 5.1 (42e033) to override upstream WebRTC's
        // Level 3.1 (640c1f) default cap and unlock 1080p60-120 hardware encoding.
        ["640c33", "640c34", "42e033"].map { profileID in
            RTCVideoCodecInfo(name: kRTCVideoCodecH264Name, parameters: [
                "profile-level-id": profileID,
                "level-asymmetry-allowed": "1",
                "packetization-mode": "1"
            ])
        }
    }()
}

private final class HighFPSH264EncoderFactory: NSObject, RTCVideoEncoderFactory, @unchecked Sendable {
    func createEncoder(_ info: RTCVideoCodecInfo) -> (any RTCVideoEncoder)? {
        RTCVideoEncoderH264(codecInfo: info)
    }

    func supportedCodecs() -> [RTCVideoCodecInfo] {
        HighFPSH264Codecs.all
    }
}

private final class HighFPSH264DecoderFactory: NSObject, RTCVideoDecoderFactory, @unchecked Sendable {
    func createDecoder(_ info: RTCVideoCodecInfo) -> (any RTCVideoDecoder)? {
        RTCVideoDecoderH264()
    }

    func supportedCodecs() -> [RTCVideoCodecInfo] {
        HighFPSH264Codecs.all
    }
}

// MARK: - Zero-Copy ScreenCaptureKit -> RTCVideoSource Consumer

final class WebRTCVideoConsumer: VideoFrameConsumer, @unchecked Sendable {
    private let source: RTCVideoSource
    private let capturer: RTCVideoCapturer
    private let lock = NSLock()
    private var frameQueue: DispatchQueue?
    private var active = false
    private var maxFPS: Double = 60
    private var latestBuffer: CVPixelBuffer?
    private var latestTimestampNs: Int64 = 0
    private var settleWorkItem: DispatchWorkItem?

    init(source: RTCVideoSource) {
        self.source = source
        self.capturer = RTCVideoCapturer(delegate: source)
    }

    func updateMaxFPS(_ fps: Double) {
        lock.withLock { maxFPS = max(1, min(120, fps)) }
    }

    func configure(_ format: VideoFormat, queue: DispatchQueue) throws {
        lock.withLock {
            frameQueue = queue
            active = true
            let fps = Int32(ceil(min(format.maxFramerate, maxFPS)))
            source.adaptOutputFormat(
                toWidth: Int32(format.size.width),
                height: Int32(format.size.height),
                fps: max(1, fps)
            )
        }
    }

    func consume(_ image: CVPixelBuffer, at time: CMTime) {
        let queue: DispatchQueue? = lock.withLock {
            guard active else { return nil }
            latestBuffer = image
            return frameQueue
        }
        guard let queue else { return }
        pushFrame(image, at: time)
        scheduleSettleFlush(on: queue)
    }

    func requestKeyframe() {
        let buffer: CVPixelBuffer? = lock.withLock { active ? latestBuffer : nil }
        guard let buffer else { return }
        pushFrame(buffer, at: CMClockGetTime(CMClockGetHostTimeClock()))
    }

    func stop() {
        lock.withLock {
            active = false
            settleWorkItem?.cancel()
            settleWorkItem = nil
            latestBuffer = nil
            frameQueue = nil
        }
    }

    private func pushFrame(_ image: CVPixelBuffer, at time: CMTime) {
        let rawNs: Int64
        if time.isValid, time.timescale > 0 {
            rawNs = Int64(CMTimeGetSeconds(time) * 1_000_000_000)
        } else {
            rawNs = Int64(CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())) * 1_000_000_000)
        }
        let timestampNs: Int64 = lock.withLock {
            let monotonic = rawNs > latestTimestampNs ? rawNs : latestTimestampNs + 1_000_000
            latestTimestampNs = monotonic
            return monotonic
        }
        let rtcBuffer = RTCCVPixelBuffer(pixelBuffer: image)
        let frame = RTCVideoFrame(buffer: rtcBuffer, rotation: ._0, timeStampNs: timestampNs)
        source.capturer(capturer, didCapture: frame)
    }

    private func scheduleSettleFlush(on queue: DispatchQueue) {
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let buffer: CVPixelBuffer? = self.lock.withLock {
                self.settleWorkItem = nil
                return self.active ? self.latestBuffer : nil
            }
            if let buffer {
                self.pushFrame(buffer, at: CMClockGetTime(CMClockGetHostTimeClock()))
            }
        }
        lock.withLock {
            settleWorkItem?.cancel()
            settleWorkItem = item
        }
        queue.asyncAfter(deadline: .now() + .milliseconds(55), execute: item)
    }
}

// MARK: - WebRTC Session Controller (Mac Side)

protocol RTCSessionTransportHost: AnyObject, Sendable {
    func switchToWebRTC(consumer: any VideoFrameConsumer, profile: CaptureProfile, maxFPS: Double) throws
    func restoreL3Consumer() throws
}

final class WebRTCSessionController: NSObject, @unchecked Sendable {
    private static let sharedFactory: RTCPeerConnectionFactory = {
        RTCSetMinDebugLogLevel(.none)
        RTCInitializeSSL()
        return RTCPeerConnectionFactory(
            encoderFactory: HighFPSH264EncoderFactory(),
            decoderFactory: HighFPSH264DecoderFactory(),
            audioDevice: nil
        )
    }()

    private let queue = DispatchQueue(label: "elo.capture.webrtc", qos: .userInitiated)
    private let injector: InputInjector
    private let emitEvent: @Sendable (RTCEventPayload) -> Void
    private weak var transportHost: (any RTCSessionTransportHost)?

    private var generation = 0
    private var peerConnection: RTCPeerConnection?
    private var videoSource: RTCVideoSource?
    private var videoTrack: RTCVideoTrack?
    private var videoSender: RTCRtpSender?
    private var videoConsumer: WebRTCVideoConsumer?
    private var reliableChannel: RTCDataChannel?
    private var realtimeChannel: RTCDataChannel?
    private var localUfrag: String?
    private var localFingerprint: String?
    private var expectedRemoteFingerprint: String?
    private var inputEnabled = false
    private var preferredFPS = 60
    private var lastReportedPair: (local: String, remote: String)?
    private var statsTimer: DispatchSourceTimer?
    private var closed = false

    init(
        injector: InputInjector,
        transportHost: (any RTCSessionTransportHost)? = nil,
        emitEvent: @escaping @Sendable (RTCEventPayload) -> Void
    ) {
        self.injector = injector
        self.transportHost = transportHost
        self.emitEvent = emitEvent
        super.init()
    }

    func setTransportHost(_ host: any RTCSessionTransportHost) {
        queue.sync { self.transportHost = host }
    }

    // MARK: - Control Requests

    func handleOpen(_ request: RTCOpenRequest, completion: @escaping @Sendable (Result<RTCOfferResult, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self, !self.closed else {
                completion(.failure(DesktopInputError.closed))
                return
            }
            guard request.disableEncryption != true, request.tcpCandidates != true else {
                completion(.failure(DesktopInputError.invalid))
                return
            }
            let isRestart = request.iceRestart == true && self.peerConnection != nil
            self.generation = request.generation
            self.inputEnabled = false
            self.expectedRemoteFingerprint = nil
            self.lastReportedPair = nil
            self.preferredFPS = max(1, min(120, request.preferredFPS ?? self.preferredFPS))
            self.injector.disconnect()

            if isRestart, let pc = self.peerConnection {
                if let servers = request.iceServers {
                    let config = pc.configuration
                    config.iceServers = Self.makeIceServers(servers)
                    pc.setConfiguration(config)
                }
                self.createAndApplyOffer(on: pc, generation: request.generation, iceRestart: true, completion: completion)
                return
            }

            self.teardownPeerConnection(restoreL3: false)
            let factory = Self.sharedFactory
            let config = RTCConfiguration()
            config.sdpSemantics = .unifiedPlan
            config.bundlePolicy = .maxBundle
            config.rtcpMuxPolicy = .require
            config.tcpCandidatePolicy = .disabled
            config.iceTransportPolicy = .all
            config.continualGatheringPolicy = .gatherContinually
            config.disableLinkLocalNetworks = true
            config.enableDscp = true
            config.keyType = .ECDSA
            config.iceServers = Self.makeIceServers(request.iceServers ?? [])

            let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
            guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
                completion(.failure(DesktopInputError.unavailable))
                return
            }

            let source = factory.videoSource(forScreenCast: true)
            let track = factory.videoTrack(with: source, trackId: "elo-screen-0")
            track.isEnabled = true

            let transceiverInit = RTCRtpTransceiverInit()
            transceiverInit.direction = .sendOnly
            transceiverInit.streamIds = ["elo-screen"]
            guard let transceiver = pc.addTransceiver(with: track, init: transceiverInit) else {
                pc.close()
                completion(.failure(DesktopInputError.unavailable))
                return
            }

            let reliableConfig = RTCDataChannelConfiguration()
            reliableConfig.isOrdered = true
            reliableConfig.maxRetransmits = -1
            let realtimeConfig = RTCDataChannelConfiguration()
            realtimeConfig.isOrdered = false
            realtimeConfig.maxRetransmits = 0

            guard let reliable = pc.dataChannel(forLabel: InputChannel.reliable.rawValue, configuration: reliableConfig),
                  let realtime = pc.dataChannel(forLabel: InputChannel.realtime.rawValue, configuration: realtimeConfig) else {
                pc.close()
                completion(.failure(DesktopInputError.unavailable))
                return
            }
            reliable.delegate = self
            realtime.delegate = self

            self.peerConnection = pc
            self.videoSource = source
            self.videoTrack = track
            self.videoSender = transceiver.sender
            self.videoConsumer = WebRTCVideoConsumer(source: source)
            self.reliableChannel = reliable
            self.realtimeChannel = realtime

            self.createAndApplyOffer(on: pc, generation: request.generation, iceRestart: false, completion: completion)
        }
    }

    func handleAnswer(_ request: RTCAnswerRequest, completion: @escaping @Sendable (Result<Void, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self, !self.closed, request.generation == self.generation, let pc = self.peerConnection else {
                completion(.failure(DesktopInputError.invalid))
                return
            }
            self.expectedRemoteFingerprint = request.remoteFingerprint.uppercased()
            let desc = RTCSessionDescription(type: .answer, sdp: request.sdpAnswer)
            pc.setRemoteDescription(desc) { [weak self] error in
                guard let self else { return }
                self.queue.async {
                    guard request.generation == self.generation else {
                        completion(.failure(DesktopInputError.invalid))
                        return
                    }
                    if let error {
                        completion(.failure(error))
                        return
                    }
                    completion(.success(()))
                    self.startStatsWatch(generation: request.generation)
                    self.checkAndEmitConnected(generation: request.generation)
                }
            }
        }
    }

    func handleIce(_ request: RTCIceRequest, completion: @escaping @Sendable (Result<Void, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self, !self.closed, request.generation == self.generation, let pc = self.peerConnection else {
                completion(.failure(DesktopInputError.invalid))
                return
            }
            let cand = RTCIceCandidate(
                sdp: request.candidate.candidate,
                sdpMLineIndex: Int32(request.candidate.sdpMLineIndex ?? 0),
                sdpMid: request.candidate.sdpMid
            )
            pc.add(cand) { error in
                if let error {
                    completion(.failure(error))
                } else {
                    completion(.success(()))
                }
            }
        }
    }

    func handleFreeze(_ request: RTCFreezeRequest, completion: @escaping @Sendable (Result<Void, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self, !self.closed, request.generation == self.generation else {
                completion(.failure(DesktopInputError.invalid))
                return
            }
            self.inputEnabled = false
            self.injector.disconnect()
            completion(.success(()))
        }
    }

    func handleActivate(_ request: RTCActivateRequest, completion: @escaping @Sendable (Result<Void, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self, !self.closed, request.generation == self.generation,
                  let consumer = self.videoConsumer, let sender = self.videoSender else {
                completion(.failure(DesktopInputError.invalid))
                return
            }
            let isRelay = request.state == "L2"
            let fps = max(1, min(120, request.maxFPS ?? (isRelay ? 30 : self.preferredFPS)))
            let maxBitrate = request.maxBitrate ?? (isRelay ? 2_500_000 : (fps > 60 ? 12_000_000 : 6_000_000))
            let minBitrate = isRelay ? 400_000 : 1_000_000

            let params = sender.parameters
            params.degradationPreference = NSNumber(value: RTCDegradationPreference.maintainFramerate.rawValue)
            if let encoding = params.encodings.first {
                encoding.maxBitrateBps = NSNumber(value: maxBitrate)
                encoding.minBitrateBps = NSNumber(value: minBitrate)
                encoding.maxFramerate = NSNumber(value: fps)
                encoding.networkPriority = .high
            }
            sender.parameters = params
            consumer.updateMaxFPS(Double(fps))

            let profile: CaptureProfile = isRelay ? .default : .highFPS
            if let host = self.transportHost {
                do {
                    try host.switchToWebRTC(consumer: consumer, profile: profile, maxFPS: Double(fps))
                } catch {
                    completion(.failure(error))
                    return
                }
            }
            self.inputEnabled = true
            completion(.success(()))
        }
    }

    func handleClose(_ request: RTCCloseRequest, completion: @escaping @Sendable (Result<Void, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self else {
                completion(.failure(DesktopInputError.closed))
                return
            }
            self.inputEnabled = false
            self.injector.disconnect()
            let fallback = request.fallbackToL3 == true
            self.teardownPeerConnection(restoreL3: fallback)
            completion(.success(()))
        }
    }

    func revoke() {
        queue.async { [weak self] in
            guard let self else { return }
            self.closed = true
            self.inputEnabled = false
            self.injector.disconnect()
            self.teardownPeerConnection(restoreL3: false)
        }
    }

    // MARK: - Internal Helpers

    private static func makeIceServers(_ input: [RTCIceServerInput]) -> [RTCIceServer] {
        input.compactMap { server in
            guard !server.urls.isEmpty else { return nil }
            if let username = server.username, let credential = server.credential {
                return RTCIceServer(urlStrings: server.urls, username: username, credential: credential)
            }
            return RTCIceServer(urlStrings: server.urls)
        }
    }

    private func createAndApplyOffer(
        on pc: RTCPeerConnection,
        generation: Int,
        iceRestart: Bool,
        completion: @escaping @Sendable (Result<RTCOfferResult, Error>) -> Void
    ) {
        var mandatory = [
            "OfferToReceiveAudio": "false",
            "OfferToReceiveVideo": "false"
        ]
        if iceRestart {
            mandatory["IceRestart"] = "true"
        }
        let constraints = RTCMediaConstraints(mandatoryConstraints: mandatory, optionalConstraints: nil)
        pc.offer(for: constraints) { [weak self] sdp, error in
            guard let self else { return }
            self.queue.async {
                guard !self.closed, generation == self.generation, let sdp, error == nil else {
                    completion(.failure(error ?? DesktopInputError.unavailable))
                    return
                }
                let sanitized = WebRTCSDPHelper.sanitizeSDP(sdp.sdp)
                let offerDesc = RTCSessionDescription(type: .offer, sdp: sanitized)
                pc.setLocalDescription(offerDesc) { [weak self] setError in
                    guard let self else { return }
                    self.queue.async {
                        guard !self.closed, generation == self.generation, setError == nil else {
                            completion(.failure(setError ?? DesktopInputError.unavailable))
                            return
                        }
                        self.localFingerprint = WebRTCSDPHelper.extractFingerprint(from: sanitized)
                        self.localUfrag = WebRTCSDPHelper.extractUfrag(from: sanitized)
                        completion(.success(RTCOfferResult(sdpOffer: sanitized)))
                    }
                }
            }
        }
    }

    private func teardownPeerConnection(restoreL3: Bool) {
        statsTimer?.cancel()
        statsTimer = nil
        videoConsumer?.stop()
        videoConsumer = nil
        reliableChannel?.delegate = nil
        reliableChannel?.close()
        reliableChannel = nil
        realtimeChannel?.delegate = nil
        realtimeChannel?.close()
        realtimeChannel = nil
        videoSender = nil
        videoTrack?.isEnabled = false
        videoTrack = nil
        videoSource = nil
        peerConnection?.delegate = nil
        peerConnection?.close()
        peerConnection = nil
        localUfrag = nil
        localFingerprint = nil
        expectedRemoteFingerprint = nil
        lastReportedPair = nil
        if restoreL3 {
            try? transportHost?.restoreL3Consumer()
        }
    }

    private func startStatsWatch(generation: Int) {
        statsTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(300), repeating: .seconds(1))
        timer.setEventHandler { [weak self] in
            self?.checkAndEmitConnected(generation: generation)
        }
        timer.resume()
        statsTimer = timer
    }

    private func checkAndEmitConnected(generation: Int) {
        guard !closed, generation == self.generation, let pc = peerConnection else { return }
        let iceOK = pc.iceConnectionState == .connected || pc.iceConnectionState == .completed
        let connOK = pc.connectionState == .connected || iceOK
        let channelsOK = reliableChannel?.readyState == .open && realtimeChannel?.readyState == .open
        guard connOK, channelsOK, let expectedRemote = expectedRemoteFingerprint else { return }

        pc.statistics { [weak self] report in
            guard let self else { return }
            self.queue.async {
                guard !self.closed, generation == self.generation else { return }
                let stats = report.statistics
                var transport: RTCStatistics?
                for stat in stats.values where stat.type == "transport" {
                    if stat.values["selectedCandidatePairId"] != nil {
                        transport = stat
                        break
                    }
                }
                guard let transport,
                      let pairID = transport.values["selectedCandidatePairId"] as? String,
                      let pair = stats[pairID],
                      let localCandID = pair.values["localCandidateId"] as? String,
                      let remoteCandID = pair.values["remoteCandidateId"] as? String,
                      let localType = stats[localCandID]?.values["candidateType"] as? String,
                      let remoteType = stats[remoteCandID]?.values["candidateType"] as? String,
                      let localCertID = transport.values["localCertificateId"] as? String,
                      let remoteCertID = transport.values["remoteCertificateId"] as? String,
                      let localFP = (stats[localCertID]?.values["fingerprint"] as? String)?.uppercased(),
                      let remoteFP = (stats[remoteCertID]?.values["fingerprint"] as? String)?.uppercased()
                else { return }

                guard let dtlsVersion = WebRTCSDPHelper.normalizeDTLSVersion(transport.values["tlsVersion"] as? String),
                      remoteFP == expectedRemote,
                      self.localFingerprint == nil || localFP == self.localFingerprint else {
                    self.inputEnabled = false
                    self.injector.disconnect()
                    self.emitEvent(.securityError(generation: generation))
                    self.teardownPeerConnection(restoreL3: false)
                    return
                }

                if self.lastReportedPair?.local == localType && self.lastReportedPair?.remote == remoteType {
                    return
                }
                self.lastReportedPair = (localType, remoteType)
                self.emitEvent(.connected(
                    generation: generation,
                    local: localType,
                    remote: remoteType,
                    dtlsVersion: dtlsVersion,
                    localFingerprint: localFP,
                    remoteFingerprint: remoteFP
                ))
            }
        }
    }

    // MARK: - DataChannel Input Handling

    private struct GenerationField: Decodable {
        let generation: Int?
    }

    private struct InputAck: Encodable {
        let ack = true
        let opId: String
        let hostReceived: Double
        let hostSent: Double
    }

    private func handleDataChannelMessage(_ data: Data, channel: InputChannel) {
        guard !closed, inputEnabled, data.count <= DesktopInputEnvelope.maxBytes else { return }
        let received = Date().timeIntervalSince1970
        let decoder = JSONDecoder()
        guard let meta = try? decoder.decode(GenerationField.self, from: data),
              meta.generation == generation,
              let envelope = try? decoder.decode(DesktopInputEnvelope.self, from: data) else { return }
        for event in envelope.events {
            do {
                try event.validate(channel: channel)
            } catch {
                return
            }
        }
        let opId = envelope.events.last?.opId
        injector.submit(envelope.events) { [weak self] result in
            guard let self, case .success = result, let opId else { return }
            self.queue.async { [weak self] in
                guard let self, !self.closed, self.inputEnabled,
                      let reliable = self.reliableChannel, reliable.readyState == .open else { return }
                let ack = InputAck(opId: opId, hostReceived: received, hostSent: Date().timeIntervalSince1970)
                guard let payload = try? JSONEncoder().encode(ack) else { return }
                _ = reliable.sendData(RTCDataBuffer(data: payload, isBinary: false))
            }
        }
    }
}

// MARK: - RTCPeerConnectionDelegate & RTCDataChannelDelegate

extension WebRTCSessionController: RTCPeerConnectionDelegate {
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        queue.async { [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection else { return }
            switch newState {
            case .connected, .completed:
                self.checkAndEmitConnected(generation: self.generation)
            case .disconnected, .failed:
                self.inputEnabled = false
                self.injector.disconnect()
                self.emitEvent(.disconnected(generation: self.generation))
            case .closed:
                self.inputEnabled = false
                self.injector.disconnect()
            default:
                break
            }
        }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        queue.async { [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection else { return }
            switch newState {
            case .connected:
                self.checkAndEmitConnected(generation: self.generation)
            case .disconnected, .failed:
                self.inputEnabled = false
                self.injector.disconnect()
                self.emitEvent(.disconnected(generation: self.generation))
            case .closed:
                self.inputEnabled = false
                self.injector.disconnect()
            default:
                break
            }
        }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        queue.async { [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection,
                  let ufrag = self.localUfrag,
                  let sanitized = WebRTCSDPHelper.sanitizeUDPCandidate(
                    sdp: candidate.sdp,
                    sdpMid: candidate.sdpMid,
                    sdpMLineIndex: candidate.sdpMLineIndex,
                    fallbackUfrag: ufrag
                  ) else { return }
            self.emitEvent(.candidate(generation: self.generation, candidate: sanitized))
        }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        // Mac is the offerer and creates both input channels; close any unsolicited remote channel.
        dataChannel.close()
    }
}

extension WebRTCSessionController: RTCDataChannelDelegate {
    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        queue.async { [weak self] in
            guard let self, !self.closed else { return }
            guard dataChannel === self.reliableChannel || dataChannel === self.realtimeChannel else {
                dataChannel.close()
                return
            }
            if dataChannel.readyState == .open {
                self.checkAndEmitConnected(generation: self.generation)
            } else if dataChannel.readyState == .closed || dataChannel.readyState == .closing {
                self.inputEnabled = false
                self.injector.disconnect()
            }
        }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        let data = buffer.data
        queue.async { [weak self] in
            guard let self else { return }
            if dataChannel === self.reliableChannel {
                self.handleDataChannelMessage(data, channel: .reliable)
            } else if dataChannel === self.realtimeChannel {
                self.handleDataChannelMessage(data, channel: .realtime)
            } else {
                dataChannel.close()
            }
        }
    }
}
