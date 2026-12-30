import XCTest
@testable import MoshiCore
@testable import Moshi

@MainActor
final class WebRTCSimulatorPeerTests: XCTestCase {
    func testSDPAndCandidateSanitizers() {
        let sdp = """
        v=0\r
        a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff\r
        a=ice-ufrag:iosufrag1\r
        a=candidate:1 1 udp 2122260223 192.168.1.20 55000 typ host generation 0\r
        a=candidate:2 1 tcp 1518280447 192.168.1.20 9 typ host tcptype active\r
        a=candidate:3 1 udp 2122260223 local.local 55001 typ host\r
        """
        XCTAssertEqual(
            WebRTCSimulatorPeer.extractFingerprint(from: sdp),
            "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF"
        )
        XCTAssertEqual(WebRTCSimulatorPeer.extractUfrag(from: sdp), "iosufrag1")
        XCTAssertTrue(WebRTCSimulatorPeer.isAcceptableDTLS("FEFD"))
        XCTAssertTrue(WebRTCSimulatorPeer.isAcceptableDTLS("FEFC"))
        XCTAssertFalse(WebRTCSimulatorPeer.isAcceptableDTLS("1.0"))

        let clean = WebRTCSimulatorPeer.sanitizeSDP(sdp)
        XCTAssertTrue(clean.contains("192.168.1.20 55000"))
        XCTAssertFalse(clean.contains("tcptype"))
        XCTAssertFalse(clean.contains("local.local"))

        XCTAssertNil(WebRTCSimulatorPeer.sanitizeUDPCandidate(
            sdp: "candidate:1 1 tcp 100 192.168.1.20 9 typ host tcptype active",
            sdpMid: "0", sdpMLineIndex: 0, fallbackUfrag: "u1"
        ))
        let udp = WebRTCSimulatorPeer.sanitizeUDPCandidate(
            sdp: "candidate:1 1 udp 100 192.168.1.20 55000 typ host",
            sdpMid: "0", sdpMLineIndex: 0, fallbackUfrag: "u1"
        )
        XCTAssertEqual(udp?.ufrag, "u1")
        XCTAssertEqual(udp?.sdpMLineIndex, 0)
    }

    func testRejectsOfferWithoutFingerprint() async {
        let peer = WebRTCSimulatorPeer()
        defer { peer.close() }
        let offer = SimulatorRTCOffer(
            simulatorID: "sim-1",
            generation: 1,
            sdpOffer: "v=0\r\ns=-\r\n",
            iceServers: []
        )
        do {
            _ = try await peer.answer(offer) { _ in }
            XCTFail("Expected fingerprintMismatch error")
        } catch let error as SimulatorRTCError {
            XCTAssertEqual(error, .fingerprintMismatch)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }
}
