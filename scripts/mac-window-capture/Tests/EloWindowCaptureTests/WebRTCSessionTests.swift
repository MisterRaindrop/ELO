import Foundation
import XCTest
@preconcurrency import WebRTC
@testable import EloWindowCapture

final class WebRTCSessionTests: XCTestCase {
    func testSDPHelpersExtractAndNormalizeFields() {
        let sdp = """
        v=0\r
        o=- 12345 2 IN IP4 127.0.0.1\r
        s=-\r
        t=0 0\r
        a=fingerprint:sha-256 aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99\r
        a=ice-ufrag:ufrag1234\r
        a=candidate:1 1 udp 2122260223 192.168.1.10 51234 typ host generation 0\r
        a=candidate:2 1 tcp 1518280447 192.168.1.10 9 typ host tcptype active generation 0\r
        a=candidate:3 1 udp 2122260223 abcdef.local 51235 typ host generation 0\r
        """
        XCTAssertEqual(
            WebRTCSDPHelper.extractFingerprint(from: sdp),
            "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"
        )
        XCTAssertEqual(WebRTCSDPHelper.extractUfrag(from: sdp), "ufrag1234")
        XCTAssertEqual(WebRTCSDPHelper.normalizeDTLSVersion("FEFD"), "1.2")
        XCTAssertEqual(WebRTCSDPHelper.normalizeDTLSVersion("FEFC"), "1.3")
        XCTAssertEqual(WebRTCSDPHelper.normalizeDTLSVersion("DTLS 1.2"), "1.2")
        XCTAssertNil(WebRTCSDPHelper.normalizeDTLSVersion("FEFF"))
        XCTAssertNil(WebRTCSDPHelper.normalizeDTLSVersion("1.0"))

        let sanitized = WebRTCSDPHelper.sanitizeSDP(sdp)
        XCTAssertTrue(sanitized.contains("192.168.1.10 51234 typ host"))
        XCTAssertFalse(sanitized.contains("tcptype"))
        XCTAssertFalse(sanitized.contains("abcdef.local"))
    }

    func testCandidateSanitizerRejectsTCPAndMDNS() {
        XCTAssertNil(WebRTCSDPHelper.sanitizeUDPCandidate(
            sdp: "candidate:1 1 tcp 1518280447 192.168.1.10 9 typ host tcptype active",
            sdpMid: "0", sdpMLineIndex: 0, fallbackUfrag: "abcd"
        ))
        XCTAssertNil(WebRTCSDPHelper.sanitizeUDPCandidate(
            sdp: "candidate:1 1 udp 2122260223 deadbeef.local 51234 typ host",
            sdpMid: "0", sdpMLineIndex: 0, fallbackUfrag: "abcd"
        ))
        let valid = WebRTCSDPHelper.sanitizeUDPCandidate(
            sdp: "a=candidate:1 1 udp 2122260223 192.168.1.10 51234 typ host generation 0",
            sdpMid: "0", sdpMLineIndex: 0, fallbackUfrag: "abcd"
        )
        XCTAssertEqual(valid?.ufrag, "abcd")
        XCTAssertEqual(valid?.sdpMid, "0")
        XCTAssertEqual(valid?.sdpMLineIndex, 0)
        XCTAssertEqual(valid?.candidate, "candidate:1 1 udp 2122260223 192.168.1.10 51234 typ host generation 0")
    }

    func testWebRTCSessionGeneratesCompliantH264Level51OfferAndClosesCleanly() async throws {
        let target = TargetWindowSnapshot(
            windowID: 101, pid: 42, appName: "TestApp", windowTitle: "Main",
            bundleID: "com.example.test", bounds: CGRect(x: 0, y: 0, width: 1280, height: 720), cdpPort: nil
        )
        let injector = InputInjector(target: target) { _, _, _, _ in }
        let controller = WebRTCSessionController(injector: injector) { _ in }
        defer { controller.revoke() }

        let openReq = RTCOpenRequest(
            generation: 1,
            simulatorID: "sim-test-1",
            preferredFPS: 60,
            preferredCodec: "h264",
            iceRestart: false,
            iceServers: [],
            disableEncryption: false,
            minDtlsVersion: "1.2",
            tcpCandidates: false,
            inputEnabled: false
        )

        let offer: RTCOfferResult = try await withCheckedThrowingContinuation { cont in
            controller.handleOpen(openReq) { cont.resume(with: $0) }
        }

        XCTAssertTrue(offer.sdpOffer.hasPrefix("v=0"))
        XCTAssertTrue(offer.sdpOffer.contains("m=video "))
        XCTAssertTrue(offer.sdpOffer.contains("UDP/TLS/RTP/SAVPF"))
        XCTAssertTrue(offer.sdpOffer.contains("m=application "))
        XCTAssertTrue(offer.sdpOffer.contains("UDP/DTLS/SCTP webrtc-datachannel"))
        XCTAssertTrue(offer.sdpOffer.contains("H264/90000"))
        let fmtpLines = offer.sdpOffer.split(whereSeparator: \.isNewline).filter { $0.contains("fmtp") }.joined(separator: " | ")
        let lowerOffer = offer.sdpOffer.lowercased()
        XCTAssertTrue(lowerOffer.contains("640c33") || lowerOffer.contains("640c34") || lowerOffer.contains("640033") || lowerOffer.contains("640034"),
                      "Expected H.264 High Level 5.1/5.2 profile-level-id, got: \(fmtpLines)")
        XCTAssertNotNil(WebRTCSDPHelper.extractFingerprint(from: offer.sdpOffer))
        XCTAssertNotNil(WebRTCSDPHelper.extractUfrag(from: offer.sdpOffer))
        XCTAssertFalse(offer.sdpOffer.contains("VP8/90000"))
        XCTAssertFalse(offer.sdpOffer.contains("VP9/90000"))
        XCTAssertFalse(offer.sdpOffer.contains("AV1/90000"))
        XCTAssertLessThan(offer.sdpOffer.utf8.count, 16_384)

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            controller.handleClose(RTCCloseRequest(generation: 1, fallbackToL3: false)) { cont.resume(with: $0) }
        }
    }

    func testLiveLoopbackHandshakeAttestsDTLSAndDeliversDualDataChannelInputWithAck() async throws {
        final class LoopbackState: @unchecked Sendable {
            let lock = NSLock()
            var deliveredEvents: [DesktopInputEvent] = []
            var connectedPayload: (local: String, remote: String, dtls: String, localFP: String, remoteFP: String)?
            var offerCandidates: [RTCIceCandidatePayload] = []
            var receivedAcks: [Data] = []
            var remoteReliable: RTCDataChannel?
            var remoteRealtime: RTCDataChannel?
            var remotePC: RTCPeerConnection?
            var macController: WebRTCSessionController?
            var fulfilledConnected = false
            var fulfilledChannels = false
            var fulfilledAck = false
        }

        final class RemotePeerBridge: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate, @unchecked Sendable {
            let state: LoopbackState
            let channelsExp: XCTestExpectation
            let ackExp: XCTestExpectation

            init(state: LoopbackState, channelsExp: XCTestExpectation, ackExp: XCTestExpectation) {
                self.state = state
                self.channelsExp = channelsExp
                self.ackExp = ackExp
            }

            func peerConnection(_ pc: RTCPeerConnection, didChange s: RTCSignalingState) {}
            func peerConnection(_ pc: RTCPeerConnection, didAdd s: RTCMediaStream) {}
            func peerConnection(_ pc: RTCPeerConnection, didRemove s: RTCMediaStream) {}
            func peerConnectionShouldNegotiate(_ pc: RTCPeerConnection) {}
            func peerConnection(_ pc: RTCPeerConnection, didChange s: RTCIceConnectionState) {}
            func peerConnection(_ pc: RTCPeerConnection, didChange s: RTCIceGatheringState) {}
            func peerConnection(_ pc: RTCPeerConnection, didRemove c: [RTCIceCandidate]) {}

            func peerConnection(_ pc: RTCPeerConnection, didGenerate cand: RTCIceCandidate) {
                let sdp = state.lock.withLock { state.remotePC?.localDescription?.sdp ?? "" }
                guard let ufrag = WebRTCSDPHelper.extractUfrag(from: sdp),
                      let payload = WebRTCSDPHelper.sanitizeUDPCandidate(
                        sdp: cand.sdp, sdpMid: cand.sdpMid, sdpMLineIndex: cand.sdpMLineIndex, fallbackUfrag: ufrag
                      ) else { return }
                state.lock.withLock { state.macController }?.handleIce(RTCIceRequest(generation: 1, candidate: payload)) { _ in }
            }

            func peerConnection(_ pc: RTCPeerConnection, didOpen dc: RTCDataChannel) {
                dc.delegate = self
                state.lock.withLock {
                    if dc.label == "input-reliable" { state.remoteReliable = dc }
                    if dc.label == "input-realtime" { state.remoteRealtime = dc }
                }
                checkChannelsOpen()
            }

            func dataChannelDidChangeState(_ dc: RTCDataChannel) {
                if dc.readyState == .open { checkChannelsOpen() }
            }

            private func checkChannelsOpen() {
                let ready = state.lock.withLock { () -> Bool in
                    guard !state.fulfilledChannels,
                          state.remoteReliable?.readyState == .open,
                          state.remoteRealtime?.readyState == .open else { return false }
                    state.fulfilledChannels = true
                    return true
                }
                if ready { channelsExp.fulfill() }
            }

            func dataChannel(_ dc: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
                let first = state.lock.withLock { () -> Bool in
                    state.receivedAcks.append(buffer.data)
                    guard !state.fulfilledAck else { return false }
                    state.fulfilledAck = true
                    return true
                }
                if first { ackExp.fulfill() }
            }
        }

        let state = LoopbackState()
        let connectedExp = expectation(description: "Mac peer attested DTLS and selected candidate pair")
        let channelsExp = expectation(description: "Both input DataChannels opened on remote peer")
        let inputExp = expectation(description: "Both reliable and realtime inputs delivered to InputInjector")
        let ackExp = expectation(description: "Ack returned on input-reliable")

        let target = TargetWindowSnapshot(
            windowID: 202, pid: 77, appName: "TestApp", windowTitle: "Main",
            bundleID: "com.example.test", bounds: CGRect(x: 0, y: 0, width: 1280, height: 720), cdpPort: nil
        )
        let injector = InputInjector(target: target) { event, _, _, _ in
            let count: Int = state.lock.withLock {
                state.deliveredEvents.append(event)
                return state.deliveredEvents.count
            }
            if count == 2 { inputExp.fulfill() }
        }

        let controller = WebRTCSessionController(injector: injector) { event in
            switch event {
            case let .candidate(_, cand):
                let pc = state.lock.withLock { () -> RTCPeerConnection? in
                    state.offerCandidates.append(cand)
                    return state.remotePC
                }
                if let pc {
                    let rtcCand = RTCIceCandidate(sdp: cand.candidate, sdpMLineIndex: Int32(cand.sdpMLineIndex ?? 0), sdpMid: cand.sdpMid)
                    pc.add(rtcCand) { _ in }
                }
            case let .connected(_, local, remote, dtls, localFP, remoteFP):
                let shouldFulfill = state.lock.withLock { () -> Bool in
                    state.connectedPayload = (local, remote, dtls, localFP, remoteFP)
                    guard !state.fulfilledConnected else { return false }
                    state.fulfilledConnected = true
                    return true
                }
                if shouldFulfill { connectedExp.fulfill() }
            default:
                break
            }
        }
        state.lock.withLock { state.macController = controller }
        defer { controller.revoke() }

        let offer: RTCOfferResult = try await withCheckedThrowingContinuation { cont in
            controller.handleOpen(RTCOpenRequest(
                generation: 1, simulatorID: "sim-loopback", preferredFPS: 60, preferredCodec: "h264",
                iceRestart: false, iceServers: [], disableEncryption: false, minDtlsVersion: "1.2",
                tcpCandidates: false, inputEnabled: false
            )) { cont.resume(with: $0) }
        }

        let remoteFactory = RTCPeerConnectionFactory(
            encoderFactory: RTCVideoEncoderFactoryH264(),
            decoderFactory: RTCVideoDecoderFactoryH264(),
            audioDevice: nil
        )
        let remoteConfig = RTCConfiguration()
        remoteConfig.sdpSemantics = .unifiedPlan
        remoteConfig.bundlePolicy = .maxBundle
        remoteConfig.rtcpMuxPolicy = .require
        remoteConfig.tcpCandidatePolicy = .disabled
        remoteConfig.keyType = .ECDSA

        let bridge = RemotePeerBridge(state: state, channelsExp: channelsExp, ackExp: ackExp)
        let pc = try XCTUnwrap(remoteFactory.peerConnection(
            with: remoteConfig,
            constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil),
            delegate: bridge
        ))
        state.lock.withLock { state.remotePC = pc }
        defer { pc.close() }

        try await pc.setRemoteDescription(RTCSessionDescription(type: .offer, sdp: offer.sdpOffer))
        let answerDesc = try await pc.answer(for: RTCMediaConstraints(
            mandatoryConstraints: ["OfferToReceiveAudio": "false", "OfferToReceiveVideo": "true"],
            optionalConstraints: nil
        ))
        let sanitizedAnswer = WebRTCSDPHelper.sanitizeSDP(answerDesc.sdp)
        try await pc.setLocalDescription(RTCSessionDescription(type: .answer, sdp: sanitizedAnswer))

        if let dumpPath = ProcessInfo.processInfo.environment["ELO_DUMP_SDP_JSON"] {
            let dump = ["offer": offer.sdpOffer, "answer": sanitizedAnswer]
            if let json = try? JSONSerialization.data(withJSONObject: dump) {
                try? json.write(to: URL(fileURLWithPath: dumpPath))
            }
        }

        let answerFP = try XCTUnwrap(WebRTCSDPHelper.extractFingerprint(from: sanitizedAnswer))
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            controller.handleAnswer(RTCAnswerRequest(generation: 1, sdpAnswer: sanitizedAnswer, remoteFingerprint: answerFP)) { cont.resume(with: $0) }
        }

        let buffered = state.lock.withLock { state.offerCandidates }
        for cand in buffered {
            let rtcCand = RTCIceCandidate(sdp: cand.candidate, sdpMLineIndex: Int32(cand.sdpMLineIndex ?? 0), sdpMid: cand.sdpMid)
            try? await pc.add(rtcCand)
        }

        await fulfillment(of: [channelsExp, connectedExp], timeout: 5.0)
        let attested = try XCTUnwrap(state.lock.withLock { state.connectedPayload })
        XCTAssertTrue(["1.2", "1.3"].contains(attested.dtls))
        XCTAssertEqual(attested.remoteFP, answerFP)
        XCTAssertEqual(attested.local, "host")
        XCTAssertEqual(attested.remote, "host")

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            controller.handleActivate(RTCActivateRequest(generation: 1, state: "L1", maxFPS: 60, maxBitrate: nil)) { cont.resume(with: $0) }
        }

        let reliable = try XCTUnwrap(state.lock.withLock { state.remoteReliable })
        let realtime = try XCTUnwrap(state.lock.withLock { state.remoteRealtime })
        let tapJSON = #"{"type":"tap","x":0.5,"y":0.5,"inputSeq":1,"opId":"op-tap-1","generation":1}"#
        let hoverJSON = #"{"type":"hover","x":0.25,"y":0.75,"inputSeq":2,"opId":"op-hover-2","generation":1}"#
        XCTAssertTrue(reliable.sendData(RTCDataBuffer(data: Data(tapJSON.utf8), isBinary: false)))
        XCTAssertTrue(realtime.sendData(RTCDataBuffer(data: Data(hoverJSON.utf8), isBinary: false)))

        await fulfillment(of: [inputExp, ackExp], timeout: 5.0)
        let events = state.lock.withLock { state.deliveredEvents }
        XCTAssertEqual(Set(events.compactMap(\.type)), Set(["tap", "hover"]))
        let ackData = try XCTUnwrap(state.lock.withLock { state.receivedAcks.first })
        let ackText = String(decoding: ackData, as: UTF8.self)
        XCTAssertTrue(ackText.contains("\"ack\":true"))
        XCTAssertTrue(ackText.contains("op-tap-1") || ackText.contains("op-hover-2"))
    }
}
