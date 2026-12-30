import AVFoundation
import CoreMedia
import CoreVideo
import Foundation
import MoshiCore
@preconcurrency import WebRTC

// MARK: - Zero-Copy WebRTC Video Renderer -> CMSampleBuffer

private final class SampleBufferVideoRenderer: NSObject, RTCVideoRenderer, @unchecked Sendable {
    private let generation: Int
    private let onReceived: @Sendable (Int) -> Void
    private let onDecoded: @Sendable (Int, CMSampleBuffer) -> Void

    init(
        generation: Int,
        onReceived: @escaping @Sendable (Int) -> Void,
        onDecoded: @escaping @Sendable (Int, CMSampleBuffer) -> Void
    ) {
        self.generation = generation
        self.onReceived = onReceived
        self.onDecoded = onDecoded
        super.init()
    }

    func setSize(_ size: CGSize) {}

    func renderFrame(_ frame: RTCVideoFrame?) {
        guard let frame else { return }
        onReceived(generation)
        guard let pixelBuffer = Self.pixelBuffer(from: frame),
              let sample = Self.makeDisplaySample(from: pixelBuffer) else { return }
        onDecoded(generation, sample)
    }

    private static func pixelBuffer(from frame: RTCVideoFrame) -> CVPixelBuffer? {
        if let cv = frame.buffer as? RTCCVPixelBuffer {
            return cv.pixelBuffer
        }
        let i420 = frame.buffer.toI420()
        let width = Int(i420.width)
        let height = Int(i420.height)
        guard width > 0, height > 0 else { return nil }
        var output: CVPixelBuffer?
        let attrs: [CFString: Any] = [
            kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any]
        ]
        guard CVPixelBufferCreate(
            kCFAllocatorDefault, width, height,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            attrs as CFDictionary, &output
        ) == kCVReturnSuccess, let buffer = output else { return nil }

        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }

        if let yDst = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) {
            let dstStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
            let srcStride = Int(i420.strideY)
            for row in 0..<height {
                memcpy(yDst.advanced(by: row * dstStride), i420.dataY.advanced(by: row * srcStride), min(width, dstStride))
            }
        }
        if let uvDst = CVPixelBufferGetBaseAddressOfPlane(buffer, 1)?.assumingMemoryBound(to: UInt8.self) {
            let dstStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1)
            let uStride = Int(i420.strideU)
            let vStride = Int(i420.strideV)
            let chromaW = (width + 1) / 2
            let chromaH = (height + 1) / 2
            for row in 0..<chromaH {
                let uRow = i420.dataU.advanced(by: row * uStride)
                let vRow = i420.dataV.advanced(by: row * vStride)
                let dstRow = uvDst.advanced(by: row * dstStride)
                for col in 0..<chromaW {
                    dstRow[col * 2] = uRow[col]
                    dstRow[col * 2 + 1] = vRow[col]
                }
            }
        }
        return buffer
    }

    private static func makeDisplaySample(from pixelBuffer: CVPixelBuffer) -> CMSampleBuffer? {
        var format: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &format
        ) == noErr, let format else { return nil }
        var timing = CMSampleTimingInfo(
            duration: .invalid,
            presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()),
            decodeTimeStamp: .invalid
        )
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescription: format,
            sampleTiming: &timing,
            sampleBufferOut: &sample
        ) == noErr, let sample else { return nil }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(
                dict,
                Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                Unmanaged.passUnretained(kCFBooleanTrue!).toOpaque()
            )
        }
        return sample
    }
}

private enum HighFPSH264Codecs {
    static let all: [RTCVideoCodecInfo] = {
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

    func supportedCodecs() -> [RTCVideoCodecInfo] { HighFPSH264Codecs.all }
}

private final class HighFPSH264DecoderFactory: NSObject, RTCVideoDecoderFactory, @unchecked Sendable {
    func createDecoder(_ info: RTCVideoCodecInfo) -> (any RTCVideoDecoder)? {
        RTCVideoDecoderH264()
    }

    func supportedCodecs() -> [RTCVideoCodecInfo] { HighFPSH264Codecs.all }
}

// MARK: - iOS Hardware H.264 WebRTC Peer Adapter

@MainActor
final class WebRTCSimulatorPeer: NSObject, SimulatorVideoPeer {
    private static let sharedFactory: RTCPeerConnectionFactory = {
        RTCSetMinDebugLogLevel(.none)
        RTCInitializeSSL()
        // Never allow WebRTC ADM to touch AVAudioSession (protects PiP and system audio).
        let audioSession = RTCAudioSession.sharedInstance()
        audioSession.lockForConfiguration()
        audioSession.useManualAudio = true
        audioSession.isAudioEnabled = false
        audioSession.unlockForConfiguration()
        return RTCPeerConnectionFactory(
            encoderFactory: HighFPSH264EncoderFactory(),
            decoderFactory: HighFPSH264DecoderFactory(),
            audioDevice: nil
        )
    }()

    var onVideoReceived: ((Int) -> Void)?
    var onVideoDecoded: ((Int, CMSampleBuffer) -> Void)?

    private var generation = 0
    private var peerConnection: RTCPeerConnection?
    private var videoTrack: RTCVideoTrack?
    private var renderer: SampleBufferVideoRenderer?
    private var reliableChannel: RTCDataChannel?
    private var realtimeChannel: RTCDataChannel?
    private var emit: ((SimulatorPeerEvent) -> Void)?
    private var expectedRemoteFingerprint: String?
    private var localUfrag: String?
    private var lastReportedRelay: (local: Bool, remote: Bool)?
    private var statsTask: Task<Void, Never>?
    private var closed = false

    func answer(_ offer: SimulatorRTCOffer, emit: @escaping @MainActor (SimulatorPeerEvent) -> Void) async throws -> String {
        guard !closed else { throw SimulatorRTCError.sessionClosed }
        guard let remoteFingerprint = Self.extractFingerprint(from: offer.sdpOffer) else {
            throw SimulatorRTCError.fingerprintMismatch
        }
        self.emit = emit
        self.generation = offer.generation
        self.expectedRemoteFingerprint = remoteFingerprint
        self.lastReportedRelay = nil

        let pc: RTCPeerConnection
        if let existing = peerConnection {
            let config = existing.configuration
            config.iceServers = Self.makeIceServers(offer.iceServers)
            existing.setConfiguration(config)
            pc = existing
        } else {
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
            config.iceServers = Self.makeIceServers(offer.iceServers)
            let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
            guard let created = Self.sharedFactory.peerConnection(with: config, constraints: constraints, delegate: self) else {
                throw SimulatorRTCError.transportFailed
            }
            self.peerConnection = created
            pc = created
        }

        let remoteDesc = RTCSessionDescription(type: .offer, sdp: offer.sdpOffer)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            pc.setRemoteDescription(remoteDesc) { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            }
        }
        guard !closed, offer.generation == generation else { throw SimulatorRTCError.sessionClosed }

        let answerConstraints = RTCMediaConstraints(
            mandatoryConstraints: ["OfferToReceiveAudio": "false", "OfferToReceiveVideo": "true"],
            optionalConstraints: nil
        )
        let answerDesc = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<RTCSessionDescription, Error>) in
            pc.answer(for: answerConstraints) { sdp, error in
                if let error { continuation.resume(throwing: error) }
                else if let sdp { continuation.resume(returning: sdp) }
                else { continuation.resume(throwing: SimulatorRTCError.transportFailed) }
            }
        }
        guard !closed, offer.generation == generation else { throw SimulatorRTCError.sessionClosed }

        let sanitized = Self.sanitizeSDP(answerDesc.sdp)
        let localDesc = RTCSessionDescription(type: .answer, sdp: sanitized)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            pc.setLocalDescription(localDesc) { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            }
        }
        guard !closed, offer.generation == generation else { throw SimulatorRTCError.sessionClosed }

        self.localUfrag = Self.extractUfrag(from: sanitized)
        attachRemoteVideoTrackIfPresent(on: pc, generation: offer.generation)
        startStatsMonitor(generation: offer.generation)
        return sanitized
    }

    func add(_ candidate: SimulatorICECandidate) throws {
        guard !closed, let pc = peerConnection else { throw SimulatorRTCError.sessionClosed }
        let rtcCandidate = RTCIceCandidate(
            sdp: candidate.candidate,
            sdpMLineIndex: Int32(candidate.sdpMLineIndex ?? 0),
            sdpMid: candidate.sdpMid
        )
        pc.add(rtcCandidate) { _ in }
    }

    func send(_ payload: JSONValue, on channel: SimulatorInputChannel) throws {
        guard !closed else { throw SimulatorRTCError.sessionClosed }
        let dc = channel == .reliable ? reliableChannel : realtimeChannel
        guard let dc, dc.readyState == .open else { throw SimulatorRTCError.transportFailed }
        let data = try JSONEncoder().encode(payload)
        guard dc.sendData(RTCDataBuffer(data: data, isBinary: false)) else {
            throw SimulatorRTCError.transportFailed
        }
    }

    func close() {
        closed = true
        statsTask?.cancel()
        statsTask = nil
        if let videoTrack, let renderer {
            videoTrack.remove(renderer)
        }
        renderer = nil
        videoTrack = nil
        reliableChannel?.delegate = nil
        reliableChannel?.close()
        reliableChannel = nil
        realtimeChannel?.delegate = nil
        realtimeChannel?.close()
        realtimeChannel = nil
        peerConnection?.delegate = nil
        peerConnection?.close()
        peerConnection = nil
        emit = nil
        expectedRemoteFingerprint = nil
        localUfrag = nil
        lastReportedRelay = nil
    }

    // MARK: - Video Track & Stats Attestation

    private func attachRemoteVideoTrackIfPresent(on pc: RTCPeerConnection, generation: Int) {
        guard let track = pc.transceivers.compactMap({ $0.receiver.track as? RTCVideoTrack }).first else { return }
        attach(track: track, generation: generation)
    }

    private func attach(track: RTCVideoTrack, generation: Int) {
        if let existingTrack = videoTrack, let existingRenderer = renderer {
            existingTrack.remove(existingRenderer)
        }
        let nextRenderer = SampleBufferVideoRenderer(
            generation: generation,
            onReceived: { [weak self] gen in
                Task { @MainActor [weak self] in
                    self?.onVideoReceived?(gen)
                }
            },
            onDecoded: { [weak self] gen, sample in
                // CMSampleBuffer holds an immutable decoded CVPixelBuffer ready for immediate enqueue.
                let box = SampleBox(sample: sample)
                Task { @MainActor [weak self] in
                    self?.onVideoDecoded?(gen, box.sample)
                }
            }
        )
        track.isEnabled = true
        track.add(nextRenderer)
        self.videoTrack = track
        self.renderer = nextRenderer
    }

    private struct SampleBox: @unchecked Sendable {
        let sample: CMSampleBuffer
    }

    private func startStatsMonitor(generation: Int) {
        statsTask?.cancel()
        statsTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                self?.pollStats(generation: generation)
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            }
        }
    }

    private func pollStats(generation: Int) {
        guard !closed, generation == self.generation, let pc = peerConnection else { return }
        let iceOK = pc.iceConnectionState == .connected || pc.iceConnectionState == .completed
        let connOK = pc.connectionState == .connected || iceOK
        let channelsOK = reliableChannel?.readyState == .open && realtimeChannel?.readyState == .open
        guard connOK, channelsOK, let expectedRemote = expectedRemoteFingerprint else { return }

        pc.statistics { [weak self] report in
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
                  let remoteCertID = transport.values["remoteCertificateId"] as? String,
                  let remoteFP = (stats[remoteCertID]?.values["fingerprint"] as? String)?.uppercased()
            else { return }

            let dtlsOK = Self.isAcceptableDTLS(transport.values["tlsVersion"] as? String)
            let localRelay = localType == "relay"
            let remoteRelay = remoteType == "relay"
            Task { @MainActor [weak self] in
                guard let self, !self.closed, generation == self.generation else { return }
                guard dtlsOK, remoteFP == expectedRemote else {
                    self.emit?(.failed(.fingerprintMismatch))
                    self.close()
                    return
                }
                if self.lastReportedRelay?.local == localRelay && self.lastReportedRelay?.remote == remoteRelay {
                    return
                }
                self.lastReportedRelay = (localRelay, remoteRelay)
                self.emit?(.ready(localRelay: localRelay, remoteRelay: remoteRelay))
            }
        }
    }

    // MARK: - SDP / ICE Helpers

    private static func makeIceServers(_ input: [SimulatorICEServer]) -> [RTCIceServer] {
        input.compactMap { server in
            guard !server.urls.isEmpty else { return nil }
            if let username = server.username, let credential = server.credential {
                return RTCIceServer(urlStrings: server.urls, username: username, credential: credential)
            }
            return RTCIceServer(urlStrings: server.urls)
        }
    }

    nonisolated static func extractFingerprint(from sdp: String) -> String? {
        for raw in sdp.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.lowercased().hasPrefix("a=fingerprint:sha-256 ") {
                return String(line.dropFirst("a=fingerprint:sha-256 ".count)).trimmingCharacters(in: .whitespaces).uppercased()
            }
        }
        return nil
    }

    nonisolated static func extractUfrag(from sdp: String) -> String? {
        for raw in sdp.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.hasPrefix("a=ice-ufrag:") {
                return String(line.dropFirst("a=ice-ufrag:".count)).trimmingCharacters(in: .whitespaces)
            }
        }
        return nil
    }

    nonisolated static func isAcceptableDTLS(_ raw: String?) -> Bool {
        guard let raw else { return false }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "FEFD", "0XFEFD", "DTLS 1.2", "DTLS1.2", "1.2", "TLSV1.2",
             "FEFC", "0XFEFC", "DTLS 1.3", "DTLS1.3", "1.3", "TLSV1.3":
            return true
        default:
            return false
        }
    }

    nonisolated static func sanitizeUDPCandidate(
        sdp: String,
        sdpMid: String?,
        sdpMLineIndex: Int32,
        fallbackUfrag: String
    ) -> SimulatorICECandidate? {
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
        return SimulatorICECandidate(candidate: stripped, sdpMid: sdpMid, sdpMLineIndex: mLine, ufrag: ufrag)
    }

    nonisolated static func sanitizeSDP(_ sdp: String) -> String {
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

// MARK: - RTCPeerConnectionDelegate & RTCDataChannelDelegate

extension WebRTCSimulatorPeer: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didStartReceivingOn transceiver: RTCRtpTransceiver) {
        guard let track = transceiver.receiver.track as? RTCVideoTrack else { return }
        Task { @MainActor [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection else { return }
            self.attach(track: track, generation: self.generation)
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection else { return }
            switch newState {
            case .connected, .completed:
                self.pollStats(generation: self.generation)
            case .disconnected, .failed:
                self.emit?(.failed(.transportFailed))
            default:
                break
            }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        Task { @MainActor [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection else { return }
            switch newState {
            case .connected:
                self.pollStats(generation: self.generation)
            case .disconnected, .failed:
                self.emit?(.failed(.transportFailed))
            default:
                break
            }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let sdp = candidate.sdp
        let mid = candidate.sdpMid
        let mLine = candidate.sdpMLineIndex
        Task { @MainActor [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection,
                  let ufrag = self.localUfrag,
                  let sanitized = Self.sanitizeUDPCandidate(sdp: sdp, sdpMid: mid, sdpMLineIndex: mLine, fallbackUfrag: ufrag) else { return }
            self.emit?(.candidate(sanitized))
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        let label = dataChannel.label
        Task { @MainActor [weak self] in
            guard let self, !self.closed, peerConnection === self.peerConnection else {
                dataChannel.close()
                return
            }
            switch label {
            case SimulatorInputChannel.reliable.rawValue:
                self.reliableChannel?.delegate = nil
                self.reliableChannel = dataChannel
                dataChannel.delegate = self
                self.pollStats(generation: self.generation)
            case SimulatorInputChannel.realtime.rawValue:
                self.realtimeChannel?.delegate = nil
                self.realtimeChannel = dataChannel
                dataChannel.delegate = self
                self.pollStats(generation: self.generation)
            default:
                dataChannel.close()
            }
        }
    }
}

extension WebRTCSimulatorPeer: RTCDataChannelDelegate {
    private struct AckPacket: Decodable {
        let ack: Bool?
        let opId: String
        let hostReceived: TimeInterval?
        let hostSent: TimeInterval?
    }

    nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        Task { @MainActor [weak self] in
            guard let self, !self.closed else { return }
            if dataChannel.readyState == .open {
                self.pollStats(generation: self.generation)
            } else if dataChannel.readyState == .closed {
                self.emit?(.failed(.transportFailed))
            }
        }
    }

    nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        let data = buffer.data
        guard data.count <= 4096,
              let ack = try? JSONDecoder().decode(AckPacket.self, from: data),
              ack.ack == true else { return }
        Task { @MainActor [weak self] in
            guard let self, !self.closed else { return }
            self.emit?(.acknowledged(opId: ack.opId, hostReceived: ack.hostReceived, hostSent: ack.hostSent))
        }
    }
}
