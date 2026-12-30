import Foundation
import Network

public enum SimulatorRTCCodec: String, Codable, Sendable { case h264 }

public struct SimulatorICEServer: Codable, Equatable, Sendable {
    public let urls: [String]
    public let username: String?
    public let credential: String?
}

public struct SimulatorICECandidate: Codable, Equatable, Sendable {
    public let candidate: String
    public let sdpMid: String?
    public let sdpMLineIndex: Int?
    public let ufrag: String

    public init(candidate: String, sdpMid: String? = nil, sdpMLineIndex: Int? = nil, ufrag: String) {
        self.candidate = candidate
        self.sdpMid = sdpMid
        self.sdpMLineIndex = sdpMLineIndex
        self.ufrag = ufrag
    }
}

public struct SimulatorRTCOffer: Codable, Equatable, Sendable {
    public let simulatorID: String?
    public let generation: Int
    public let sdpOffer: String
    public let iceServers: [SimulatorICEServer]
}

public enum SimulatorRTCPhase: String, Codable, Sendable {
    case negotiating, switching, closed, l1 = "L1", l2 = "L2", l3 = "L3"
}

public struct SimulatorRTCPoll: Codable, Equatable, Sendable {
    public let simulatorID: String?
    public let generation: Int
    public let cursor: Int
    public let candidates: [SimulatorICECandidate]
    public let state: SimulatorRTCPhase
    public let error: String?
    public let captureFPS: Double?
    public let encodeFPS: Double?
}

public protocol SimulatorRTCSignaling: Sendable {
    func openSimulatorRTC(simulatorID: String, preferredFPS: Int, preferredCodec: SimulatorRTCCodec) async throws -> SimulatorRTCOffer
    func restartSimulatorRTC(simulatorID: String, generation: Int) async throws -> SimulatorRTCOffer
    func answerSimulatorRTC(simulatorID: String, generation: Int, sdpAnswer: String) async throws
    func sendSimulatorICE(simulatorID: String, generation: Int, candidate: SimulatorICECandidate) async throws
    func pollSimulatorRTC(simulatorID: String, generation: Int, cursor: Int) async throws -> SimulatorRTCPoll
    func closeSimulatorRTC(simulatorID: String, generation: Int, fallbackToL3: Bool) async throws
}

public enum SimulatorRTCError: Error, Equatable, Sendable {
    case fingerprintMismatch, revoked, unauthorized, sessionClosed, invalidBinding, transportFailed

    public static func isTerminal(_ error: any Error) -> Bool {
        if let wrapped = error as? MacTransportError { return isTerminal(wrapped.underlying) }
        if let rtc = error as? Self { return rtc != .transportFailed }
        if error is DecodingError || error is NoiseIKError || error is NoiseNKError { return true }
        if let relay = RelaySessionError.map(error) as? RelaySessionError { return relay == .revoked }
        if let http = error as? MacError {
            if let status = http.statusCode, [401, 403, 410].contains(status) { return true }
            if let code = http.code { return isTerminalCode(code) }
            return http == .invalidInvitation
        }
        if case .tls = error as? NWError { return true }
        if let url = error as? URLError { return (-1206 ... -1200).contains(url.code.rawValue) }
        return false
    }

    static func isTerminalCode(_ code: String) -> Bool {
        let code = code.lowercased()
        return ["fingerprint", "dtls", "revok", "unauthor", "forbidden", "security", "auth_failed", "authfailed", "not_authorized", "stale_generation",
                "expired", "locked", "closed", "permission", "denied"].contains { code.contains($0) }
    }

    public static func isTransient(_ error: any Error) -> Bool {
        guard !isTerminal(error) else { return false }
        if let http = error as? MacError {
            return http == .disconnected || http.code == "rtc_poll_pending"
                || [408, 502, 503, 504].contains(http.statusCode ?? 0)
        }
        return PinnedHTTPTransport.isNetworkFailure(error) || error is RelaySessionError
            || (error as? URLError)?.code == .cancelled || error is CancellationError
    }
}
