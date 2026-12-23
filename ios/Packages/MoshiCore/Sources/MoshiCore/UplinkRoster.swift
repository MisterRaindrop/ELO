import CryptoKit
import Foundation

public enum UplinkSpaceError: Error, Equatable, Sendable {
    case invalidPairingURI, invalidDeviceName, invalidEnrollment, invalidRoster, untrustedOwner
    case invalidPushToken, invalidPushTopic
    case rosterRollback, differentSpace, unknownNode, http(Int)
}

// Canonical wire encoding shared with src/shared/uplink/roster.ts. JavaScript
// sorts UTF-16 code units and its Set does not perform Unicode normalization.
private struct UplinkWriter {
    var bytes: Data

    init(_ context: String) { bytes = Data((context + "\0").utf8) }

    mutating func integer<T: FixedWidthInteger>(_ value: T) {
        withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) }
    }

    mutating func string(_ value: String) {
        integer(UInt32(value.utf8.count))
        bytes.append(contentsOf: value.utf8)
    }

    mutating func strings(_ entries: [String]) {
        var seen = Set<Data>()
        let unique = entries.filter { seen.insert(Data($0.utf8)).inserted }
        integer(UInt32(unique.count))
        for value in unique.sorted(by: { $0.utf16.lexicographicallyPrecedes($1.utf16) }) { string(value) }
    }
}

private extension String {
    var jsTrimmed: String {
        trimmingCharacters(in: CharacterSet(charactersIn:
            "\u{9}\u{A}\u{B}\u{C}\u{D} \u{A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}"))
    }
}

public struct UplinkPairingURI: Sendable {
    public let relayURL: URL
    public let spaceID: String
    public let ownerPublicKey: Data
    public let rootEpoch: UInt64
    public let fingerprint: String?
    public let name: String?
    let enrollToken: String
    private let pairingSecret: Data

    /// Input is the payload scanned in-app. The loopback exception is for test fixtures only.
    public init(_ raw: String, allowLoopbackHTTP: Bool = false) throws {
        let text = raw.jsTrimmed
        guard text.hasPrefix("elo-uplink://pair/v1?"),
              let parts = URLComponents(string: text, encodingInvalidCharacters: false),
              parts.fragment == nil, let query = parts.percentEncodedQuery else { throw UplinkSpaceError.invalidPairingURI }
        var values: [String: String] = [:]
        for item in query.split(separator: "&", omittingEmptySubsequences: false) {
            let pair = item.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard pair.count == 2, let key = pair[0].removingPercentEncoding,
                  let value = pair[1].replacingOccurrences(of: "+", with: " ").removingPercentEncoding,
                  values[key] == nil else { throw UplinkSpaceError.invalidPairingURI }
            values[key] = value.jsTrimmed
        }
        guard let url = values["url"], url.utf16.count <= 2048,
              var origin = URLComponents(string: url, encodingInvalidCharacters: false),
              let host = origin.host?.lowercased(), !host.isEmpty, !host.contains(where: \.isWhitespace),
              origin.user == nil, origin.password == nil, origin.query == nil, origin.fragment == nil,
              ["", "/"].contains(origin.percentEncodedPath), (1...65535).contains(origin.port ?? 443),
              let scheme = origin.scheme?.lowercased(),
              scheme == "https" || (allowLoopbackHTTP && scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)),
              let space = values["space"], NoiseIK.validID(space), values["type"]?.lowercased() == "ios",
              let token = values["token"]?.lowercased(), token.utf8.count == 64, token.allSatisfy(\.isHexDigit),
              let secret = Self.decodeURLKey(values["secret"], size: 16),
              let owner = Self.decodeURLKey(values["owner"], size: 32),
              let epoch = values["epoch"], let number = UInt64(epoch), String(number) == epoch,
              (1...9_007_199_254_740_991).contains(number), (values["name"]?.utf16.count ?? 0) <= 128 else {
            throw UplinkSpaceError.invalidPairingURI
        }
        origin.scheme = scheme
        origin.host = host
        origin.path = ""
        if origin.port == (scheme == "https" ? 443 : 80) { origin.port = nil }
        guard let relay = origin.url else { throw UplinkSpaceError.invalidPairingURI }
        if let pin = values["fp"], pin.utf8.count != 64 || !pin.allSatisfy(\.isHexDigit) || scheme != "https" {
            throw UplinkSpaceError.invalidPairingURI
        }
        relayURL = relay
        spaceID = space
        enrollToken = token
        pairingSecret = secret
        ownerPublicKey = owner
        rootEpoch = number
        fingerprint = values["fp"]?.lowercased()
        name = values["name"].flatMap { $0.isEmpty ? nil : $0 }
    }

    private static func decodeURLKey(_ value: String?, size: Int) -> Data? {
        guard let value, NoiseIK.validID(value) else { return nil }
        let standard = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let padding = String(repeating: "=", count: (4 - standard.count % 4) % 4)
        guard let data = Data(base64Encoded: standard + padding), data.count == size else { return nil }
        return data
    }

    func proofMAC(deviceName: String, clientPublicKey: Data) -> String {
        let tokenHash = SHA256.hash(data: Data(enrollToken.utf8)).map { String(format: "%02x", $0) }.joined()
        return Self.proofMAC(secret: pairingSecret, spaceID: spaceID, tokenHash: tokenHash,
                             deviceName: deviceName, clientPub: clientPublicKey.base64EncodedString())
    }

    static func proofMAC(secret: Data, spaceID: String, tokenHash: String, clientID: String = "",
                         deviceName: String, clientPub: String) -> String {
        var writer = UplinkWriter("elo-uplink-pair-proof/v1")
        // The relay assigns client_id during enrollment. iOS has no SSH key.
        for field in [spaceID, tokenHash.lowercased(), clientID, "ios", deviceName, clientPub, ""] {
            writer.string(field)
        }
        return HMAC<SHA256>.authenticationCode(for: writer.bytes, using: SymmetricKey(data: secret))
            .map { String(format: "%02x", $0) }.joined()
    }
}

public struct DeviceRoster: Codable, Equatable, Sendable {
    public struct Device: Codable, Equatable, Sendable {
        public let clientID, grantID, name, deviceType, clientPub: String
        public let sshPub: String?
        public let allowedTargets: [String]
        public let mobileScope: String
        public let hostScope: [String]?

        enum CodingKeys: String, CodingKey {
            case clientID = "client_id", grantID = "grant_id", name, deviceType = "device_type"
            case clientPub = "client_pub", sshPub = "ssh_pub", allowedTargets = "allowed_targets"
            case mobileScope = "mobile_scope", hostScope = "host_scope"
        }
    }

    public struct Host: Codable, Equatable, Sendable {
        public let hostID, noisePubKey, sshUser: String
        public let sshLoopbackPort: UInt16
        public let sshHostKeys: [String]
        public let hostKeyRevision: UInt64
        public let alwaysOn: Bool?
        public let hostname: String?

        enum CodingKeys: String, CodingKey {
            case hostID = "host_id", noisePubKey = "noise_pub_key", sshUser = "ssh_user"
            case sshLoopbackPort = "ssh_loopback_port", sshHostKeys = "ssh_host_keys"
            case hostKeyRevision = "host_key_revision", alwaysOn = "always_on", hostname
        }
    }

    public let v: UInt32
    public let spaceID: String
    public let rootEpoch, version: UInt64
    public let issuedAt: String
    public let devices: [Device]
    public let hosts: [Host]

    enum CodingKeys: String, CodingKey {
        case v, spaceID = "space_id", rootEpoch = "root_epoch", version, issuedAt = "issued_at", devices, hosts
    }

    func signingInput() throws -> Data {
        let maxSafe: UInt64 = 9_007_199_254_740_991
        guard v == 1, rootEpoch <= maxSafe, version <= maxSafe,
              hosts.allSatisfy({ $0.hostKeyRevision <= maxSafe }) else { throw UplinkSpaceError.invalidRoster }
        var writer = UplinkWriter("elo-uplink-roster/v1")
        writer.integer(v)
        writer.string(spaceID)
        writer.integer(rootEpoch)
        writer.integer(version)
        writer.string(issuedAt)
        writer.integer(UInt32(devices.count))
        let sorted = devices.sorted {
            if $0.clientID.utf8.elementsEqual($1.clientID.utf8) {
                return $0.grantID.utf16.lexicographicallyPrecedes($1.grantID.utf16)
            }
            return $0.clientID.utf16.lexicographicallyPrecedes($1.clientID.utf16)
        }
        for d in sorted {
            for field in [d.clientID, d.grantID, d.name, d.deviceType, d.clientPub, d.sshPub?.jsTrimmed ?? ""] {
                writer.string(field)
            }
            writer.strings(d.allowedTargets)
            writer.string(d.mobileScope)
            writer.strings(d.hostScope ?? [])
        }
        writer.integer(UInt32(hosts.count))
        for h in hosts.sorted(by: { $0.hostID.utf16.lexicographicallyPrecedes($1.hostID.utf16) }) {
            writer.string(h.hostID)
            writer.string(h.noisePubKey)
            writer.string(h.sshUser)
            writer.integer(h.sshLoopbackPort)
            writer.strings(h.sshHostKeys.map(\.jsTrimmed).filter { !$0.isEmpty })
            writer.integer(h.hostKeyRevision)
            writer.integer(UInt8(h.alwaysOn == false ? 0 : 1))
            writer.string(h.hostname?.jsTrimmed ?? "")
        }
        return writer.bytes
    }
}

public struct SignedDeviceRoster: Codable, Equatable, Sendable {
    public let roster: DeviceRoster
    public let ownerPub: Data
    public let signature: Data

    enum CodingKeys: String, CodingKey { case roster, ownerPub = "owner_pub", signature }

    /// Trust comes from the scanned owner key, never the key supplied by the relay.
    public func verify(ownerPublicKey: Data, spaceID: String, rootEpoch: UInt64) throws {
        guard ownerPub == ownerPublicKey, spaceID == roster.spaceID, rootEpoch == roster.rootEpoch,
              let owner = try? Curve25519.Signing.PublicKey(rawRepresentation: ownerPublicKey),
              owner.isValidSignature(signature, for: try roster.signingInput()) else {
            throw UplinkSpaceError.untrustedOwner
        }
        let devices = roster.devices
        guard Set(devices.map(\.clientID)).count == devices.count,
              Set(devices.map(\.grantID)).count == devices.count,
              Set(devices.map(\.clientPub)).count == devices.count,
              Set(roster.hosts.map(\.hostID)).count == roster.hosts.count,
              roster.hosts.allSatisfy({ NoiseIK.validID($0.hostID) }) else { throw UplinkSpaceError.invalidRoster }
    }
}
