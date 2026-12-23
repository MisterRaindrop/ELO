import CryptoKit
import Foundation

public enum NoiseIKError: LocalizedError, Equatable, Sendable {
    case invalidMessage, invalidKey, unauthorized, invalidFlags, coreUnsupported
    case coreNotEnabled, coreUnavailable, readyRejected(String)

    public var errorDescription: String? {
        switch self {
        case .coreUnsupported: EloL10n.t("Update the host to support ELO Core.", zh: "请更新主机以支持 ELO Core。")
        case .coreNotEnabled: EloL10n.t("Enable ELO Core on the host.", zh: "请在主机上启用 ELO Core。")
        case .coreUnavailable: EloL10n.t("ELO Core is unavailable on this host.", zh: "该主机的 ELO Core 暂不可用。")
        case .readyRejected(let reason): EloL10n.t("Host rejected the tunnel (\(reason)).", zh: "主机拒绝了隧道（\(reason)）。")
        case .unauthorized: EloL10n.t("This device is not authorized.", zh: "此设备未获授权。")
        default: EloL10n.t("Invalid encrypted tunnel handshake or frame.", zh: "加密隧道握手或数据帧无效。")
        }
    }
}

enum NoiseIK {
    static let flagMuxSSH: UInt8 = 0x00
    static let flagMuxCore: UInt8 = 0x02
    static let maxPayload = 65_500

    static func validID(_ value: String) -> Bool {
        (1...128).contains(value.utf8.count) && value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    static func initialState(_ spaceID: String, _ hostID: String, _ hostKey: Data) throws -> NoiseSymmetricState {
        guard validID(spaceID), validID(hostID) else { throw NoiseIKError.invalidMessage }
        guard hostKey.count == 32 else { throw NoiseIKError.invalidKey }
        return try NoiseSymmetricState(
            prologue: Data("elo-uplink-e2ee/2\0\(spaceID)\0\(hostID)".utf8), publicKey: hostKey,
            protocolName: "Noise_IK_25519_ChaChaPoly_SHA256"
        )
    }

    static func flags(_ payload: Data) throws -> UInt8 {
        guard payload.count == 4, payload.dropFirst().allSatisfy({ $0 == 0 }) else { throw NoiseIKError.invalidFlags }
        return payload[payload.startIndex]
    }
}

final class NoiseIKInitiator {
    private typealias Key = Curve25519.KeyAgreement.PrivateKey // gitleaks:allow
    private let client: Key
    private let ephemeral: Key
    private let host: Data
    private let offered: UInt8
    private var state: NoiseSymmetricState?

    private init(_ client: Key, _ ephemeral: Key, _ host: Data, _ offered: UInt8, _ state: NoiseSymmetricState) {
        self.client = client
        self.ephemeral = ephemeral
        self.host = host
        self.offered = offered
        self.state = state
    }

    static func start(
        clientPrivateKey: Curve25519.KeyAgreement.PrivateKey, hostPublicKey: Data,
        spaceID: String, hostID: String, offeredFlags: UInt8,
        ephemeral: Curve25519.KeyAgreement.PrivateKey = .init()
    ) throws -> (initiator: NoiseIKInitiator, message: Data) {
        var state = try NoiseIK.initialState(spaceID, hostID, hostPublicKey)
        let e = ephemeral.publicKey.rawRepresentation
        state.mixHash(e)
        // Every mixDH checks for a non-contributory X25519 result.
        do { try state.mixDH(ephemeral, hostPublicKey) } // es
        catch { throw NoiseIKError.invalidKey }
        let identity = try state.payload(clientPrivateKey.publicKey.rawRepresentation, encrypting: true)
        try state.mixDH(clientPrivateKey, hostPublicKey) // ss
        let payload = try state.payload(Data([offeredFlags, 0, 0, 0]), encrypting: true)
        return (NoiseIKInitiator(clientPrivateKey, ephemeral, hostPublicKey, offeredFlags, state),
                Data([2, 1]) + e + identity + payload)
    }

    func finish(_ message: Data) throws -> NoiseIKSession {
        guard var state else { throw NoiseIKError.invalidMessage }
        self.state = nil
        defer { state.close() }
        guard message.count == 54, message.starts(with: [2, 2]) else { throw NoiseIKError.invalidMessage }
        let remote = Data(message.dropFirst(2).prefix(32))
        state.mixHash(remote)
        try state.mixDH(ephemeral, remote) // ee
        try state.mixDH(client, remote) // se
        let selected = try NoiseIK.flags(state.payload(message.suffix(20), encrypting: false))
        if offered == NoiseIK.flagMuxCore, selected != offered { throw NoiseIKError.coreUnsupported }
        guard selected & ~offered == 0 else { throw NoiseIKError.invalidFlags }
        return NoiseIKSession(state, initiator: true, peer: host, selectedFlags: selected)
    }

    deinit { state?.close() }
}

enum NoiseIKResponder {
    static func respond(
        hostPrivateKey: Curve25519.KeyAgreement.PrivateKey, spaceID: String, hostID: String,
        message: Data, supportedFlags: UInt8, ephemeral: Curve25519.KeyAgreement.PrivateKey = .init(),
        authorize: (Data) -> Bool
    ) throws -> (message: Data, session: NoiseIKSession) {
        guard message.count == 102, message.starts(with: [2, 1]) else { throw NoiseIKError.invalidMessage }
        var state = try NoiseIK.initialState(spaceID, hostID, hostPrivateKey.publicKey.rawRepresentation)
        defer { state.close() }
        let remote = Data(message.dropFirst(2).prefix(32))
        state.mixHash(remote)
        try state.mixDH(hostPrivateKey, remote)
        let client = try state.payload(message.dropFirst(34).prefix(48), encrypting: false)
        try state.mixDH(hostPrivateKey, client)
        let offered = try NoiseIK.flags(state.payload(message.suffix(20), encrypting: false))
        guard authorize(client) else { throw NoiseIKError.unauthorized }
        let selected = offered & supportedFlags
        let e = ephemeral.publicKey.rawRepresentation
        state.mixHash(e)
        try state.mixDH(ephemeral, remote)
        try state.mixDH(ephemeral, client)
        let payload = try state.payload(Data([selected, 0, 0, 0]), encrypting: true)
        return (Data([2, 2]) + e + payload, NoiseIKSession(state, initiator: false, peer: client, selectedFlags: selected))
    }
}

enum NoiseIKFrame: Equatable, Sendable {
    case ready(Data), readyAck(ok: UInt8, err: String), data(Data), fin, keepalive

    func encode() throws -> Data {
        switch self {
        case .ready(let hash) where hash.count == 32: return Data([1]) + hash
        case .readyAck(let ok, let err) where ok <= 1 && err.utf8.count < NoiseIK.maxPayload:
            return Data([2, ok]) + Data(err.utf8)
        case .data(let bytes) where bytes.count <= NoiseIK.maxPayload: return Data([3]) + bytes
        case .fin: return Data([4])
        case .keepalive: return Data([5])
        default: throw NoiseIKError.invalidMessage
        }
    }

    static func decode(_ bytes: Data) throws -> Self {
        guard bytes.count <= 1 + NoiseIK.maxPayload else { throw NoiseIKError.invalidMessage }
        let body = bytes.dropFirst()
        switch bytes.first {
        case 1 where body.count == 32: return .ready(Data(body))
        case 2:
            guard let ok = body.first, ok <= 1, let err = String(data: body.dropFirst(), encoding: .utf8) else {
                throw NoiseIKError.invalidMessage
            }
            return .readyAck(ok: ok, err: err)
        case 3: return .data(Data(body))
        case 4 where body.isEmpty: return .fin
        case 5 where body.isEmpty: return .keepalive
        default: throw NoiseIKError.invalidMessage
        }
    }
}

struct NoiseIKSession: Sendable {
    let handshakeHash: Data
    let peer: Data
    let selectedFlags: UInt8
    private let transport: NoiseTransport

    fileprivate init(_ state: NoiseSymmetricState, initiator: Bool, peer: Data, selectedFlags: UInt8) {
        self.handshakeHash = state.hash
        self.peer = peer
        self.selectedFlags = selectedFlags
        transport = state.split(initiator: initiator)
    }

    // v2 has no cleartext frame type. Even Ready and ReadyAck consume transport nonces.
    func seal(_ frame: NoiseIKFrame) throws -> Data { try transport.encrypt(frame.encode()) }

    func open(_ wire: Data) throws -> NoiseIKFrame {
        guard (17...NoiseIK.maxPayload + 17).contains(wire.count) else { throw NoiseIKError.invalidMessage }
        return try NoiseIKFrame.decode(transport.decrypt(wire))
    }

    func verifyReady(_ wire: Data) throws {
        guard try open(wire) == .ready(handshakeHash) else { throw NoiseIKError.invalidMessage }
    }

    func verifyReadyAck(_ wire: Data) throws {
        guard case .readyAck(let ok, let err) = try open(wire) else { throw NoiseIKError.invalidMessage }
        guard ok == 1 else {
            switch err {
            case "core_not_enabled": throw NoiseIKError.coreNotEnabled
            case "core_unavailable": throw NoiseIKError.coreUnavailable
            default: throw NoiseIKError.readyRejected(err)
            }
        }
    }

    func close() { transport.close() }
}
