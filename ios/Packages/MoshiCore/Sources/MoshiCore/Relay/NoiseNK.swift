import CryptoKit
import Foundation

enum RelayKind: String, Sendable {
    case interactive, bulk, video
}

enum NoiseNKError: Error, Equatable {
    case invalidKey, invalidSize, invalidFrame, invalidFlags, invalidState, nonceExhausted
}

enum NoiseNK {
    static let maxMessage = 65_535
    fileprivate static let keySize = 32
    fileprivate static let tagSize = 16
    fileprivate static let handshakeOverhead = keySize + tagSize

    static func prologue(serverID: String, kind: RelayKind) throws -> Data {
        guard !serverID.isEmpty, !serverID.contains("\0") else { throw NoiseNKError.invalidFrame }
        return Data("moshi-relay-e2ee/1\0\(serverID)\0\(kind.rawValue)".utf8)
    }

    static func nonce(_ counter: UInt64) throws -> Data {
        guard counter < UInt64.max else { throw NoiseNKError.nonceExhausted }
        var littleEndian = counter.littleEndian
        return Data(repeating: 0, count: 4) + withUnsafeBytes(of: &littleEndian) { Data($0) }
    }

    fileprivate static func checkHandshake(_ data: Data, encrypting: Bool) throws {
        let size = data.count + (encrypting ? handshakeOverhead : 0)
        guard (handshakeOverhead...maxMessage - 2).contains(size) else { throw NoiseNKError.invalidSize }
    }

    static func equal(_ left: Data, _ right: Data) -> Bool {
        guard left.count == right.count else { return false }
        var difference: UInt8 = 0
        for (lhs, rhs) in zip(left, right) { difference |= lhs ^ rhs }
        return difference == 0
    }

    static func isUsablePublicKey(_ key: Data) -> Bool {
        // X25519 rejects low-order points, including alternate encodings that yield a zero secret.
        (try? shared(Curve25519.KeyAgreement.PrivateKey(), key)) != nil
    }

    fileprivate static func shared(
        _ key: Curve25519.KeyAgreement.PrivateKey, _ remote: Data
    ) throws -> Data {
        let publicKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: remote)
        let secret = try key.sharedSecretFromKeyAgreement(with: publicKey)
        let bytes = secret.withUnsafeBytes { Data($0) }
        guard !equal(bytes, Data(repeating: 0, count: keySize)) else { throw NoiseNKError.invalidKey }
        return bytes
    }

    fileprivate static func hkdf(_ chainingKey: Data, _ input: Data) -> (Data, Data) {
        func hmac(_ key: Data, _ input: Data) -> Data {
            Data(HMAC<SHA256>.authenticationCode(for: input, using: SymmetricKey(data: key)))
        }
        var temporary = hmac(chainingKey, input)
        defer { temporary.resetBytes(in: temporary.indices) }
        let first = hmac(temporary, Data([1]))
        return (first, hmac(temporary, first + Data([2])))
    }

    fileprivate static func body(_ frame: Data, type: UInt8) throws -> Data {
        guard frame.count == 2 + handshakeOverhead + 2, frame.prefix(2) == Data([type, 1]) else {
            throw NoiseNKError.invalidFrame
        }
        return Data(frame.dropFirst(2))
    }

    fileprivate static func flags(_ payload: Data) throws -> UInt8 {
        guard payload.count == 2, payload.first == 1, let flags = payload.last else {
            throw NoiseNKError.invalidFrame
        }
        return flags
    }

    static func respond(
        staticKey: Curve25519.KeyAgreement.PrivateKey,
        prologue: Data,
        initiation: Data,
        ephemeral: Curve25519.KeyAgreement.PrivateKey = .init(),
        reply: (Data) throws -> Data
    ) throws -> (message: Data, payload: Data, handshakeHash: Data, transport: NoiseTransport) {
        try checkHandshake(initiation, encrypting: false)
        var state = try NoiseSymmetricState(prologue: prologue, publicKey: staticKey.publicKey.rawRepresentation)
        defer { state.close() }
        let remote = Data(initiation.prefix(keySize))
        state.mixHash(remote)
        try state.mixDH(staticKey, remote)
        let payload = try state.payload(Data(initiation.dropFirst(keySize)), encrypting: false)
        let response = try reply(payload)
        try checkHandshake(response, encrypting: true)
        let publicKey = ephemeral.publicKey.rawRepresentation
        state.mixHash(publicKey)
        try state.mixDH(ephemeral, remote)
        let message = publicKey + (try state.payload(response, encrypting: true))
        return (message, payload, state.hash, state.split(initiator: false))
    }

    static func respondRelay(
        staticKey: Curve25519.KeyAgreement.PrivateKey, serverID: String, kind: RelayKind,
        initiation: Data, supportedFlags: UInt8 = 0, ephemeral: Curve25519.KeyAgreement.PrivateKey = .init()
    ) throws -> (message: Data, selectedFlags: UInt8, handshakeHash: Data, transport: NoiseTransport) {
        var selected: UInt8 = 0
        let result = try respond(staticKey: staticKey, prologue: prologue(serverID: serverID, kind: kind),
                                 initiation: body(initiation, type: 1), ephemeral: ephemeral) {
            selected = try flags($0) & supportedFlags
            return Data([1, selected])
        }
        return (Data([2, 1]) + result.message, selected, result.handshakeHash, result.transport)
    }
}

private struct NoiseCipher {
    private var key: Data
    private var counter: UInt64 = 0

    init(_ key: Data) { self.key = key }

    mutating func crypt(_ input: Data, ad: Data, encrypting: Bool) throws -> Data {
        guard !key.isEmpty else { throw NoiseNKError.invalidState }
        let nonce = try ChaChaPoly.Nonce(data: NoiseNK.nonce(counter))
        let symmetricKey = SymmetricKey(data: key)
        let output: Data
        if encrypting {
            let box = try ChaChaPoly.seal(input, using: symmetricKey, nonce: nonce, authenticating: ad)
            output = box.ciphertext + box.tag
        } else {
            let box = try ChaChaPoly.SealedBox(nonce: nonce, ciphertext: input.dropLast(NoiseNK.tagSize),
                                             tag: input.suffix(NoiseNK.tagSize))
            output = try ChaChaPoly.open(box, using: symmetricKey, authenticating: ad)
        }
        counter += 1
        return output
    }

    mutating func close() {
        key.resetBytes(in: key.indices)
        key.removeAll()
    }
}

/// Shared Noise primitives. NK and IK differ in their pattern and protocol name.
struct NoiseSymmetricState {
    private(set) var hash: Data
    private var chainingKey: Data
    private var cipher: NoiseCipher?

    init(prologue: Data, publicKey: Data, protocolName: String = "Noise_NK_25519_ChaChaPoly_SHA256") throws {
        guard publicKey.count == NoiseNK.keySize else { throw NoiseNKError.invalidKey }
        var name = Data(protocolName.utf8)
        if name.count > NoiseNK.keySize { name = Data(SHA256.hash(data: name)) }
        name.append(Data(repeating: 0, count: NoiseNK.keySize - name.count))
        hash = name
        chainingKey = name
        mixHash(prologue)
        mixHash(publicKey)
    }

    mutating func mixHash(_ bytes: Data) {
        hash = Data(SHA256.hash(data: hash + bytes))
    }

    mutating func mixDH(_ secret: Curve25519.KeyAgreement.PrivateKey, _ remote: Data) throws {
        var shared = try NoiseNK.shared(secret, remote)
        defer { shared.resetBytes(in: shared.indices) }
        let (next, key) = NoiseNK.hkdf(chainingKey, shared)
        chainingKey.resetBytes(in: chainingKey.indices)
        chainingKey = next
        cipher?.close()
        cipher = NoiseCipher(key)
    }

    mutating func payload(_ input: Data, encrypting: Bool) throws -> Data {
        guard let output = try cipher?.crypt(input, ad: hash, encrypting: encrypting) else {
            throw NoiseNKError.invalidState
        }
        mixHash(encrypting ? output : input)
        return output
    }

    func split(initiator: Bool) -> NoiseTransport {
        let (first, second) = NoiseNK.hkdf(chainingKey, Data())
        return NoiseTransport(send: initiator ? first : second, receive: initiator ? second : first)
    }

    mutating func close() {
        chainingKey.resetBytes(in: chainingKey.indices)
        cipher?.close()
    }
}

final class NoiseNKInitiator {
    private let publicKey: Data
    private let prologue: Data
    private var state: NoiseSymmetricState?
    private var secret: Curve25519.KeyAgreement.PrivateKey?
    private var offeredFlags: UInt8?

    init(responderPublicKey: Data, prologue: Data) {
        publicKey = responderPublicKey
        self.prologue = prologue
    }

    func start(_ payload: Data, ephemeral: Curve25519.KeyAgreement.PrivateKey = .init()) throws -> Data {
        guard state == nil else { throw NoiseNKError.invalidState }
        try NoiseNK.checkHandshake(payload, encrypting: true)
        state = try NoiseSymmetricState(prologue: prologue, publicKey: publicKey)
        secret = ephemeral
        do {
            let local = ephemeral.publicKey.rawRepresentation
            state?.mixHash(local)
            try state?.mixDH(ephemeral, publicKey)
            guard let encrypted = try state?.payload(payload, encrypting: true) else { throw NoiseNKError.invalidState }
            return local + encrypted
        } catch {
            close()
            throw error
        }
    }

    func finish(_ message: Data) throws -> (payload: Data, handshakeHash: Data, transport: NoiseTransport) {
        guard let secret, state != nil else { throw NoiseNKError.invalidState }
        defer { close() }
        try NoiseNK.checkHandshake(message, encrypting: false)
        let remote = Data(message.prefix(NoiseNK.keySize))
        state?.mixHash(remote)
        try state?.mixDH(secret, remote)
        guard let payload = try state?.payload(Data(message.dropFirst(NoiseNK.keySize)), encrypting: false),
              let hash = state?.hash, let transport = state?.split(initiator: true) else {
            throw NoiseNKError.invalidState
        }
        return (payload, hash, transport)
    }

    func startRelay(offeredFlags: UInt8 = 0, ephemeral: Curve25519.KeyAgreement.PrivateKey = .init()) throws -> Data {
        let message = try start(Data([1, offeredFlags]), ephemeral: ephemeral)
        self.offeredFlags = offeredFlags
        return Data([1, 1]) + message
    }

    func finishRelay(_ frame: Data) throws -> (selectedFlags: UInt8, handshakeHash: Data, transport: NoiseTransport) {
        defer { close() }
        guard let offered = offeredFlags else { throw NoiseNKError.invalidState }
        let result = try finish(NoiseNK.body(frame, type: 2))
        do {
            let selected = try NoiseNK.flags(result.payload)
            guard selected & ~offered == 0 else { throw NoiseNKError.invalidFlags }
            return (selected, result.handshakeHash, result.transport)
        } catch {
            result.transport.close()
            throw error
        }
    }

    func close() {
        state?.close()
        state = nil
        secret = nil
        offeredFlags = nil
    }

    deinit { close() }
}

final class NoiseTransport: @unchecked Sendable {
    private let lock = NSLock()
    private var sending: NoiseCipher
    private var receiving: NoiseCipher

    fileprivate init(send: Data, receive: Data) {
        sending = NoiseCipher(send)
        receiving = NoiseCipher(receive)
    }

    func encrypt(_ plaintext: Data) throws -> Data {
        guard plaintext.count <= NoiseNK.maxMessage - 1 - NoiseNK.tagSize else { throw NoiseNKError.invalidSize }
        return try lock.withLock { try sending.crypt(plaintext, ad: Data(), encrypting: true) }
    }

    func decrypt(_ ciphertext: Data) throws -> Data {
        guard (NoiseNK.tagSize...NoiseNK.maxMessage - 1).contains(ciphertext.count) else { throw NoiseNKError.invalidSize }
        return try lock.withLock { try receiving.crypt(ciphertext, ad: Data(), encrypting: false) }
    }

    func seal(_ plaintext: Data) throws -> Data { Data([3]) + (try encrypt(plaintext)) }

    func open(_ message: Data) throws -> Data {
        guard message.first == 3 else { throw NoiseNKError.invalidFrame }
        return try decrypt(Data(message.dropFirst()))
    }

    func close() {
        lock.withLock {
            sending.close()
            receiving.close()
        }
    }

    deinit { close() }
}
