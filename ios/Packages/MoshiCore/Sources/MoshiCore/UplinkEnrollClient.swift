import CryptoKit
import Foundation
import Security

public struct SpaceAccount: Codable, Equatable, Sendable {
    public let relayURL: URL
    public let fingerprint: String?
    public let spaceID: String
    public let rootEpoch: UInt64
    public let ownerPublicKey: Data
    public let clientID: String
    let clientToken: String
    let privateKey: Data

    var noiseKey: Curve25519.KeyAgreement.PrivateKey { // gitleaks:allow
        get throws { try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey) }
    }
}

/// Enrollment, roster reads and APNs token updates must use the same relay trust policy.
enum UplinkHTTP {
    typealias Request = @Sendable (URLRequest, String?) async throws -> (Data, Int)

    static func send(_ request: URLRequest, fingerprint: String?) async throws -> (Data, Int) {
        try await send(request, fingerprint: fingerprint, configuration: .ephemeral)
    }

    static func send(_ request: URLRequest, fingerprint: String?, configuration config: URLSessionConfiguration) async throws -> (Data, Int) {
        let delegate = try EnrollmentDelegate(fingerprint: fingerprint)
        config.tlsMinimumSupportedProtocolVersion = .TLSv13
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.urlCredentialStorage = nil
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw UplinkSpaceError.invalidEnrollment }
        return (data, http.statusCode)
    }
}

public struct UplinkEnrollClient: Sendable {
    private let request: UplinkHTTP.Request

    public init() { request = UplinkHTTP.send }

    init(request: @escaping UplinkHTTP.Request) { self.request = request }

    public func enroll(_ pairing: UplinkPairingURI, deviceName: String? = nil) async throws -> SpaceAccount {
        let name = (deviceName ?? pairing.name ?? "iPhone").trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...128).contains(name.utf8.count), !name.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
            throw UplinkSpaceError.invalidDeviceName
        }
        let privateKey = Curve25519.KeyAgreement.PrivateKey()
        let pub = privateKey.publicKey.rawRepresentation
        var req = URLRequest(url: pairing.relayURL.appending(path: "/api/v2/clients/enroll-with-token"), timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("Bearer \(pairing.enrollToken)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode([
            "space_id": pairing.spaceID, "device_type": "ios", "device_name": name,
            "noise_pub_key": pub.base64EncodedString(), "ssh_pub": "",
            "proof_mac": pairing.proofMAC(deviceName: name, clientPublicKey: pub)
        ])
        let (data, status) = try await request(req, pairing.fingerprint)
        guard status == 200 else { throw UplinkSpaceError.http(status) }
        struct Enrollment: Decodable {
            let space_id, client_id, client_token: String
            let owner_pub: Data
            let root_epoch: UInt64
        }
        let response = try JSONDecoder().decode(Enrollment.self, from: data)
        guard response.space_id == pairing.spaceID, response.owner_pub == pairing.ownerPublicKey,
              response.root_epoch == pairing.rootEpoch else { throw UplinkSpaceError.untrustedOwner }
        guard NoiseIK.validID(response.client_id), RelayEndpointConfig.validAccessToken(response.client_token) else {
            throw UplinkSpaceError.invalidEnrollment
        }
        return SpaceAccount(relayURL: pairing.relayURL, fingerprint: pairing.fingerprint, spaceID: pairing.spaceID,
                            rootEpoch: pairing.rootEpoch, ownerPublicKey: pairing.ownerPublicKey,
                            clientID: response.client_id, clientToken: response.client_token, privateKey: privateKey.rawRepresentation)
    }

    /// nil means the owner has not published a roster yet. A network or signature error is never an empty roster.
    public func fetchRoster(for account: SpaceAccount) async throws -> SignedDeviceRoster? {
        var req = URLRequest(url: account.relayURL.appending(path: "/api/v2/space/roster"), timeoutInterval: 15)
        req.setValue("Bearer \(account.clientToken)", forHTTPHeaderField: "Authorization")
        let (data, status) = try await request(req, account.fingerprint)
        guard status == 200 else { throw UplinkSpaceError.http(status) }
        struct Envelope: Decodable {
            let roster: SignedDeviceRoster?

            init(from decoder: any Decoder) throws {
                enum Keys: String, CodingKey { case found, signed_roster }
                let fields = try decoder.container(keyedBy: Keys.self)
                if try fields.decodeIfPresent(Bool.self, forKey: .found) == false {
                    roster = nil
                } else {
                    // Legacy relays return the signed roster without an envelope.
                    roster = try fields.decodeIfPresent(SignedDeviceRoster.self, forKey: .signed_roster)
                        ?? SignedDeviceRoster(from: decoder)
                }
            }
        }
        guard let signed = try JSONDecoder().decode(Envelope.self, from: data).roster else { return nil }
        try signed.verify(ownerPublicKey: account.ownerPublicKey, spaceID: account.spaceID, rootEpoch: account.rootEpoch)
        return signed
    }

    /// Fetch the live list of hosts registered in this Space along with their online status and capabilities.
    public func fetchHosts(for account: SpaceAccount) async throws -> [RelayDiscoveredHost] {
        var req = URLRequest(url: account.relayURL.appending(path: "/api/v2/hosts"), timeoutInterval: 10)
        req.setValue("Bearer \(account.clientToken)", forHTTPHeaderField: "Authorization")
        let (data, status) = try await request(req, account.fingerprint)
        guard status == 200 else { throw UplinkSpaceError.http(status) }
        struct Envelope: Decodable {
            let hosts: [RelayDiscoveredHost]
        }
        return try JSONDecoder().decode(Envelope.self, from: data).hosts
    }
}

final class EnrollmentDelegate: NSObject, URLSessionTaskDelegate {
    private let pin: Data?

    init(fingerprint: String?) throws {
        pin = try fingerprint.map(RelayWebSocketClient.parseFingerprint)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let pin, challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard let trust = challenge.protectionSpace.serverTrust, RelayWebSocketClient.matchesLeaf(trust, fingerprint: pin) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    // Bearer credentials, enrollment proofs and APNs tokens must stay on the scanned origin.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
