import CryptoKit
import Foundation
import Security
import Testing
import os
@testable import MoshiCore

private let token = String(repeating: "f", count: 64)
private let pin = String(repeating: "a", count: 64)
private let uri = "elo-uplink://pair/v1?url=https%3A%2F%2Frelay.example.com&space=spc_demo&token=\(token)" +
    "&secret=EREREREREREREREREREREQ&owner=IVL40Zt5HSRFMkLhXy6rbLfP-ntqXtMAl5YOBpiB2xI&epoch=1&type=ios&fp=\(pin)&name=My+iPhone"
private let legacyMac = PairedMac(baseURL: URL(string: "https://127.0.0.1:7000")!, fingerprint: pin,
                                  token: "old-phone-token", name: "Laptop", deviceID: "phone")

private func host(_ id: String = "host_1", alwaysOn: Bool? = nil) -> DeviceRoster.Host {
    DeviceRoster.Host(hostID: id, noisePubKey: Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation.base64EncodedString(),
                      sshUser: "dev", sshLoopbackPort: 22, sshHostKeys: [], hostKeyRevision: 1, alwaysOn: alwaysOn, hostname: id)
}

@Suite(.timeLimit(.minutes(1)))
struct UplinkPhase2Tests {
    @Test func scanURIAndLoopbackPolicy() throws {
        let pairing = try UplinkPairingURI(uri)
        #expect(pairing.relayURL.absoluteString == "https://relay.example.com")
        #expect(pairing.spaceID == "spc_demo")
        #expect(pairing.name == "My iPhone")
        #expect(pairing.fingerprint == pin)
        #expect(pairing.rootEpoch == 1)
        #expect(pairing.ownerPublicKey.base64EncodedString() == "IVL40Zt5HSRFMkLhXy6rbLfP+ntqXtMAl5YOBpiB2xI=")
        let bare = String(uri.prefix(upTo: try #require(uri.range(of: "&fp=")).lowerBound))
        #expect(try UplinkPairingURI(bare).fingerprint == nil)
        let loopback = bare.replacingOccurrences(of: "https%3A%2F%2Frelay.example.com", with: "http://127.0.0.1:8888")
        #expect(throws: UplinkSpaceError.invalidPairingURI) { try UplinkPairingURI(loopback) }
        #expect(try UplinkPairingURI(loopback, allowLoopbackHTTP: true).relayURL.port == 8888)
        for (old, new) in [
            ("pair/v1", "v1"), ("pair/v1", "pair/v10"), ("type=ios", "type=macos"), ("type=ios", "type=ios#bad"),
            ("https", "http"), ("relay.example.com", "user@relay.example.com"), ("relay.example.com", "relay.example.com/path"),
            ("relay.example.com", "relay.example.com%3Fquery"), ("spc_demo", "a%00b"), ("spc_demo", "a%2Fb"),
            ("epoch=1", "epoch=0"), ("epoch=1", "epoch=01"), ("epoch=1", "epoch=9007199254740992"),
            ("secret=E", "secret=+"), ("owner=I", "owner="), ("token=f", "token=z"), ("fp=a", "fp="),
            ("My+iPhone", String(repeating: "x", count: 129)), ("My+iPhone", "%GG")
        ] {
            let invalid = uri.replacingOccurrences(of: old, with: new)
            #expect(throws: UplinkSpaceError.invalidPairingURI) { try UplinkPairingURI(invalid, allowLoopbackHTTP: true) }
        }
        #expect(throws: UplinkSpaceError.invalidPairingURI) { try UplinkPairingURI(uri + "&type=ios") }
    }

    @Test func typescriptOOBProofVectors() {
        // Node createHmac over buildOobPairProofInput from src/shared/uplink/roster.ts.
        // First use roster.test.ts as written, then the empty client_id used by the owner Mac.
        func mac(_ id: String) -> String {
            UplinkPairingURI.proofMAC(secret: Data(repeating: 0x11, count: 16), spaceID: "spc_demo",
                                     tokenHash: String(repeating: "A", count: 64), clientID: id, deviceName: "iPhone 16",
                                     clientPub: String(repeating: "C", count: 44))
        }
        #expect(mac(String(repeating: "c", count: 32)) == "54986efdbde65b3ffff1b27446b9fb7f5fd04e99f6ebeeb76ef8cb988ab5259d")
        #expect(mac("") == "370ed826e90ed4ad8e912568af0fce672381b0f116fc477212ff80a869c68e19")
    }

    @Test func typescriptRosterVectorAndUnknownFields() throws {
        // rosterA in roster.test.ts signed by Node Ed25519 with seed 0x42 * 32.
        // Extra keys, whitespace, duplicate targets/keys and reordering are intentional.
        let json = """
        {"owner_pub":"IVL40Zt5HSRFMkLhXy6rbLfP+ntqXtMAl5YOBpiB2xI=",
         "signature":"1pua2b6XI4ZM21DK6Y6Gi3UjtZFBQQF5L1UJzD6M0CVPwgx0cBt9kFR0Tu7FOlRGZLVWzBKrMS/J6RV6b6wpDQ==",
         "future":42, "roster":{"v":1,"space_id":"spc_demo","root_epoch":1,"version":2,
         "issued_at":"2026-12-17T08:00:00Z","extra":{"z":true},"devices":[
          {"client_id":"\(String(repeating: "b", count: 32))","grant_id":"grt_ios","name":"iPhone","device_type":"ios",
           "client_pub":"\(String(repeating: "B", count: 44))","allowed_targets":["core","core"],"new_field":null,
           "mobile_scope":"full-control","host_scope":["host_2","host_1","host_2"]},
          {"client_id":"\(String(repeating: "a", count: 32))","grant_id":"grt_mac","name":"MacBook Pro","device_type":"macos",
           "client_pub":"\(String(repeating: "A", count: 44))","ssh_pub":" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKey  ",
           "allowed_targets":["ssh","core"],"mobile_scope":"full-control"}],
         "hosts":[{"host_id":"host_2222222222222222","noise_pub_key":"\(String(repeating: "H", count: 44))",
          "ssh_user":"dev","ssh_loopback_port":2222,"ssh_host_keys":[" ssh-ed25519 KEYB","ssh-ed25519 KEYA","","ssh-ed25519 KEYB"],
          "host_key_revision":1,"hostname":" gpu-2 ","unknown":1}]}}
        """
        let key = try UplinkPairingURI(uri).ownerPublicKey
        func verify(_ json: String, owner: Data) throws {
            let signed = try JSONDecoder().decode(SignedDeviceRoster.self, from: Data(json.utf8))
            try signed.verify(ownerPublicKey: owner, spaceID: "spc_demo", rootEpoch: 1)
        }
        let decoded = try JSONDecoder().decode(SignedDeviceRoster.self, from: Data(json.utf8))
        let canonical = try decoded.roster.signingInput()
        let digest = SHA256.hash(data: canonical).map { String(format: "%02x", $0) }.joined()
        #expect(digest == "298fd5f3f7a117c1d58ac22c1e12dbc400adce96743a9a7764e50e36b7862e45")
        try verify(json, owner: key)
        #expect(throws: UplinkSpaceError.untrustedOwner) { try verify(json, owner: Data(count: 32)) }
        for (field, tampered) in [("grt_ios", "grt_x"), ("gpu-2", "gpu-3"), ("spc_demo", "spc_x"),
                                  ("2222,", "2223,"), ("\"unknown\":1", "\"always_on\":false"),
                                  ("\"root_epoch\":1", "\"root_epoch\":2"), ("1pua", "2pua")] {
            #expect(throws: UplinkSpaceError.untrustedOwner) {
                try verify(json.replacingOccurrences(of: field, with: tampered), owner: key)
            }
        }
    }

    @Test func authenticationAndURLContracts() throws {
        let v1 = try RelayWebSocketClient.Authentication.mac.header(token: "mac")
        let v2 = try RelayWebSocketClient.Authentication.uplink.header(token: "client")
        #expect(v1.0 == "X-Moshi-Access" && v1.1 == "mac")
        #expect(v2.0 == "Authorization" && v2.1 == "Bearer client")
        #expect(throws: RelayWebSocketError.invalidToken) { try RelayWebSocketClient.Authentication.uplink.header(token: "x\r\ny") }
        let relay = try UplinkPairingURI(uri).relayURL
        let tunnel = try RelayWebSocketClient.uplinkURL(relayURL: relay, hostID: "host_1")
        #expect(tunnel.absoluteString == "wss://relay.example.com/ws/v2/client/tunnel?host_id=host_1")
        #expect(try RelayWebSocketClient.uplinkURL(relayURL: relay, hostID: "host_1", endpoint: .dial).absoluteString ==
                "wss://relay.example.com/ws/v2/dial?hostId=host_1")
        #expect(throws: RelayWebSocketError.invalidURL) { try RelayWebSocketClient.uplinkURL(relayURL: relay, hostID: "a&hostId=b") }
        #expect(throws: RelayWebSocketError.invalidFingerprint) {
            try RelayWebSocketClient(url: tunnel, fingerprint: "-1" + pin.dropFirst(2), token: token, authentication: .uplink)
        }
    }

    @Test func offlineMacDoesNotBlockVPS() throws {
        let mac = PairedNode(mac: legacyMac)
        let vps = try PairedNode(spaceID: "s", host: host())
        #expect(!mac.alwaysOn && vps.alwaysOn)
        #expect(NodeSelectionPolicy.select(nodes: [mac, vps], activeNodeID: mac.id, onlineIDs: [vps.id]) == vps)
        #expect(NodeSelectionPolicy.select(nodes: [mac, vps], activeNodeID: mac.id, onlineIDs: [mac.id, vps.id]) == mac)
        #expect(!NodeSelectionPolicy.shouldShowOfflineError(for: mac, activeNodeID: vps.id, onlineIDs: [vps.id]))
        #expect(!NodeSelectionPolicy.shouldShowOfflineError(for: mac, activeNodeID: mac.id, onlineIDs: [vps.id]))
        #expect(NodeSelectionPolicy.shouldShowOfflineError(for: vps, activeNodeID: vps.id, onlineIDs: []))
    }

    @Test func versionsAndLocalizedBanners() {
        func gate(_ local: Int, _ host: Int, _ min: Int) -> ProtocolVersionGate {
            .evaluate(localProtocolVersion: local, remoteProtocolVersion: host, remoteMinCompatibleVersion: min)
        }
        #expect(gate(1, 1, 1) == .compatible)
        #expect(gate(1, 3, 1) == .compatible)
        #expect(gate(1, 3, 2) == .iosUpdateRequired(minVersion: 2))
        #expect(gate(3, 2, 1) == .hostUpdateRequired(minVersion: 3))
        #expect(gate(1, 3, 2).message(in: .en)?.contains("App Store") == true)
        #expect(gate(3, 2, 1).message(in: .zhHans)?.contains("主机") == true)
        #expect(gate(1, 1, 1).message(in: .en) == nil)
    }

    @Test func legacyMigrationEnrollmentSwitchingAndRevocation() async throws {
        let memory = OSAllocatedUnfairLock<Data?>(initialState: nil)
        let mac = OSAllocatedUnfairLock<PairedMac?>(initialState: legacyMac)
        let relay = EnrollmentFixture()
        func store() -> NodeCatalogStore {
            NodeCatalogStore(client: UplinkEnrollClient { try await relay.send($0, $1) },
                             read: { memory.withLock { $0 } }, write: { data in memory.withLock { $0 = data } },
                             legacy: { mac.withLock { $0 } })
        }
        let first = store()
        let old = try await first.load()
        #expect(old.nodes == [PairedNode(mac: legacyMac)])
        #expect(try old.makeClient().credentials == legacyMac)
        #expect(try !old.makeClient().isUplink)
        #expect(try await store().load().activeNodeID == old.activeNodeID)
        #expect(!String(decoding: memory.withLock { $0 ?? Data() }, as: UTF8.self).contains(legacyMac.token))
        let link = try UplinkPairingURI(uri)
        await #expect(throws: UplinkSpaceError.http(503)) { try await first.enroll(link) }
        let second = store()
        let pending = try await second.load()
        #expect(pending.account?.clientID == "phone-2")
        #expect(pending.nodes == old.nodes)
        await relay.publish(2)
        let synced = try await second.refreshRoster()
        #expect(synced.nodes.count == 2)
        #expect(synced.mobileScope == "terminal-only")
        let vps = try #require(synced.nodes.first { $0.name == "host_1" })
        #expect(synced.activeNodeID == old.activeNodeID)
        let locked = NodeCatalogStore(read: { memory.withLock { $0 } }, write: { _ in Issue.record("Rewrote locked selection") },
                                      legacy: { throw MacError.keychain(errSecInteractionNotAllowed) })
        let background = try await locked.load()
        #expect(background.nodes == [vps] && background.activeNode == vps)
        #expect(try await second.load().activeNodeID == old.activeNodeID)
        let startup = try await second.selectForStartup(onlineIDs: [vps.id])
        #expect(startup.activeNode == vps)
        _ = try await second.activate(PairedNode(mac: legacyMac).id)
        let active = try await second.activate(vps.id)
        #expect(active.activeNode == vps)
        let client = try active.makeClient()
        #expect(client.isUplink && client.credentials.token.isEmpty)
        #expect(client.initialRouteStatus.kind == .relay)
        #expect(try await store().load().activeNodeID == vps.id)
        await #expect(throws: UplinkSpaceError.unknownNode) { try await second.activate("unknown") }
        await relay.publish(1)
        await #expect(throws: UplinkSpaceError.rosterRollback) { try await second.refreshRoster() }
        await relay.publish(2, revoked: true)
        await #expect(throws: UplinkSpaceError.rosterRollback) { try await second.refreshRoster() }
        #expect(try await second.load().activeNodeID == vps.id)
        await relay.publish(3, revoked: true)
        let revoked = try await second.refreshRoster()
        #expect(revoked.nodes == old.nodes)
        #expect(revoked.activeNodeID == old.activeNodeID)
        mac.withLock { $0 = nil }
        #expect(try await second.load().nodes.isEmpty)
        #expect(try await second.removeSpace().account == nil)
        #expect(await relay.enrollments == 1)
    }

    @Test @MainActor func detachUplinkPreservesMacPairing() async throws {
        let linux = host()
        let node = try PairedNode(spaceID: "space", host: linux)
        let pub = try #require(Data(base64Encoded: linux.noisePubKey))
        let client = MacClient(uplinkNode: node, clientID: "client", publicKey: pub, monitorNetwork: false) { _, _ in
            throw RelaySessionError.disconnected
        }
        let store = WorkspaceStore()
        let cache = FileWorkspacePersistence(url: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
        try await store.connect(to: client, persistence: cache)
        let generation = store.connectionGeneration
        #expect(store.macClient?.isUplink == true)
        store.detach()
        #expect(store.macClient == nil && !store.isRemote)
        #expect(store.connectionGeneration != generation)
        #expect(store.activeRoute.kind == .direct)

        try await store.connect(to: client, persistence: cache)
        var removed = false
        try await store.disconnect(removingCredentials: { removed = true })
        #expect(!removed)
        try await store.connect(to: MacClient(credentials: legacyMac), persistence: cache)
        try await store.disconnect(removingCredentials: { removed = true })
        #expect(removed)
    }

    @Test func enrollmentRejectsSubstitutedAnchor() async throws {
        let client = UplinkEnrollClient { _, _ in
            (Data("""
            {"space_id":"spc_demo","owner_pub":"\(Data(count: 32).base64EncodedString())","root_epoch":1,
             "client_id":"phone-2","client_token":"abc"}
            """.utf8), 200)
        }
        await #expect(throws: UplinkSpaceError.untrustedOwner) { try await client.enroll(UplinkPairingURI(uri)) }
    }
}

private actor EnrollmentFixture {
    private var publicKey = ""
    private var version: UInt64?
    private var revoked = false
    private(set) var enrollments = 0
    private let hosts = [host("host_2"), host()]

    func publish(_ version: UInt64, revoked: Bool = false) {
        self.version = version
        self.revoked = revoked
    }

    func send(_ request: URLRequest, _ fingerprint: String?) throws -> (Data, Int) {
        let owner = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(repeating: 0x42, count: 32))
        let pub = owner.publicKey.rawRepresentation
        #expect(fingerprint == pin)
        #expect(request.url?.host == "relay.example.com")
        if request.httpMethod == "POST" {
            enrollments += 1
            #expect(request.url?.path == "/api/v2/clients/enroll-with-token")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")
            let fields = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            #expect(Set(fields.keys) == ["device_name", "noise_pub_key", "device_type", "proof_mac", "ssh_pub", "space_id"])
            #expect(fields["device_name"] == "My iPhone" && fields["device_type"] == "ios" && fields["ssh_pub"] == "")
            publicKey = try #require(fields["noise_pub_key"])
            let tokenHash = SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
            let expected = UplinkPairingURI.proofMAC(secret: Data(repeating: 17, count: 16), spaceID: "spc_demo",
                                                    tokenHash: tokenHash, deviceName: "My iPhone", clientPub: publicKey)
            #expect(fields["proof_mac"] == expected)
            return (Data("""
                {"space_id":"spc_demo","client_id":"phone-2","client_token":"new-token",
                 "owner_pub":"\(pub.base64EncodedString())","root_epoch":1}
                """.utf8), 200)
        }
        #expect(request.httpMethod == "GET" && request.url?.path == "/api/v2/space/roster")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer new-token")
        guard let version else { return (Data(), 503) }
        let device = DeviceRoster.Device(clientID: "phone-2", grantID: "g", name: "My iPhone", deviceType: "ios",
                                         clientPub: publicKey, sshPub: nil, allowedTargets: ["core"],
                                         mobileScope: "terminal-only", hostScope: ["host_1"])
        let roster = DeviceRoster(v: 1, spaceID: "spc_demo", rootEpoch: 1, version: version, issuedAt: "2026-12-17",
                                  devices: revoked ? [] : [device], hosts: hosts)
        let signed = SignedDeviceRoster(roster: roster, ownerPub: pub, signature: try owner.signature(for: roster.signingInput()))
        struct Envelope: Encodable { let found = true; let signed_roster: SignedDeviceRoster }
        return (try JSONEncoder().encode(Envelope(signed_roster: signed)), 200)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct UplinkPushWakeTests {
    private let relay = EnrollmentFixture()
    private let memory = OSAllocatedUnfairLock<Data?>(initialState: nil)
    private let deviceToken = String(repeating: "01abcdef", count: 8)
    private let topic = "com.example.moshi"

    private func makeStore() -> NodeCatalogStore {
        NodeCatalogStore(client: UplinkEnrollClient { [relay] in try await relay.send($0, $1) },
                         read: { [memory] in memory.withLock { $0 } },
                         write: { [memory] data in memory.withLock { $0 = data } },
                         legacy: { legacyMac })
    }

    private func wake(space: String = "spc_demo", host: String = "host_1") throws -> UplinkPushWakePayload {
        try #require(UplinkPushWakePayload(userInfo: [
            "elo_uplink": ["space_id": space, "host_id": host, "event": "approval_needed"]
        ]))
    }

    @Test func parsesOnlyCoarseWakeFields() throws {
        let events: [String: UplinkPushWakeEvent] = [
            "approval_needed": .approvalNeeded, "agent_completed": .agentCompleted, "agent_error": .agentError
        ]
        for (raw, expected) in events {
            var fields = ["space_id": "spc_demo", "host_id": "host-1", "event": raw]
            let payload = try #require(UplinkPushWakePayload(userInfo: ["elo_uplink": fields]))
            #expect(payload.spaceID == "spc_demo")
            #expect(payload.hostID == "host-1")
            #expect(payload.event == expected)
            fields["prompt"] = "ignored"
            fields["code"] = "ignored"
            #expect(UplinkPushWakePayload(userInfo: ["elo_uplink": fields, "sessionID": "ignored"]) == payload)
        }
    }

    @Test func rejectsMalformedWakeEnvelopes() {
        let fields: [String: Any] = ["space_id": "spc_demo", "host_id": "host_1", "event": "agent_completed"]
        #expect(UplinkPushWakePayload(userInfo: fields) == nil)
        #expect(UplinkPushWakePayload(userInfo: ["elo_uplink": "agent_completed"]) == nil)
        for key in fields.keys {
            var invalid = fields
            invalid[key] = nil
            #expect(UplinkPushWakePayload(userInfo: ["elo_uplink": invalid]) == nil)
            invalid[key] = 123
            #expect(UplinkPushWakePayload(userInfo: ["elo_uplink": invalid]) == nil)
        }
        for key in ["space_id", "host_id"] {
            for value in ["", "a/b", "a b", "x\0", "é", String(repeating: "a", count: 129)] {
                var invalid = fields
                invalid[key] = value
                #expect(UplinkPushWakePayload(userInfo: ["elo_uplink": invalid]) == nil)
            }
        }
        for value in ["", "approval", "AGENT_ERROR", "agent_completed "] {
            var invalid = fields
            invalid["event"] = value
            #expect(UplinkPushWakePayload(userInfo: ["elo_uplink": invalid]) == nil)
        }
    }

    @Test func pushTokenWireContractAndSync() async throws {
        let store = makeStore()
        let requests = OSAllocatedUnfairLock(initialState: [URLRequest]())
        let client = UplinkPushClient { req, fingerprint in
            #expect(fingerprint == pin)
            #expect(req.url?.absoluteString == "https://relay.example.com/api/v2/clients/self/push-token")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer new-token")
            requests.withLock { $0.append(req) }
            return (Data(), req.httpMethod == "PUT" ? 200 : 204)
        }
        try await store.syncPushToken(deviceToken, topic: topic, pushClient: client)
        #expect(requests.withLock { $0.isEmpty })
        await relay.publish(1)
        try await store.enroll(UplinkPairingURI(uri))
        try await store.syncPushToken(deviceToken, topic: topic, pushClient: client)
        // The delegate and the scene can both submit the same token.
        try await store.syncPushToken(deviceToken, topic: topic, pushClient: client)
        let rotated = String(repeating: "9", count: 256)
        let longTopic = String(repeating: "a", count: 256)
        try await store.syncPushToken(rotated, topic: longTopic, environment: .sandbox, pushClient: client)
        let removed = try await store.removeSpace(unregisterPushWith: client)
        #expect(removed.account == nil)
        #expect(removed.nodes == [PairedNode(mac: legacyMac)])
        try await store.syncPushToken(deviceToken, topic: topic, pushClient: client)
        try await store.removeSpace(unregisterPushWith: client)
        let sent = requests.withLock { $0 }
        try #require(sent.map(\.httpMethod) == ["PUT", "PUT", "DELETE"])
        for (request, hex, bundle, env) in [(sent[0], deviceToken, topic, "production"), (sent[1], rotated, longTopic, "sandbox")] {
            #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            #expect(body == ["device_token": hex, "topic": bundle, "environment": env])
        }
        #expect(sent[2].httpBody == nil)
        #expect(sent[2].value(forHTTPHeaderField: "Content-Type") == nil)
    }

    @Test func invalidPushInputsNeverReachRelay() async throws {
        let store = makeStore()
        await relay.publish(1)
        let account = try #require(try await store.enroll(UplinkPairingURI(uri)).account)
        let client = UplinkPushClient { _, _ in
            Issue.record("Unexpected request for an invalid registration")
            return (Data(), 200)
        }
        for hex in ["", String(deviceToken.dropLast()), String(repeating: "0", count: 257), deviceToken.uppercased(),
                    deviceToken + "g", deviceToken + "\n", deviceToken + "０"] {
            await #expect(throws: UplinkSpaceError.invalidPushToken) {
                try await client.registerPushToken(hex, topic: topic, environment: .sandbox, for: account)
            }
        }
        for invalid in ["", String(repeating: "a", count: 257)] {
            await #expect(throws: UplinkSpaceError.invalidPushTopic) {
                try await client.registerPushToken(deviceToken, topic: invalid, environment: .production, for: account)
            }
        }
    }

    @Test func defaultPushClientRejectsMalformedPinBeforeSending() async throws {
        let account = SpaceAccount(relayURL: URL(string: "https://relay.example.com")!, fingerprint: "bad-pin",
                                   spaceID: "spc_demo", rootEpoch: 1, ownerPublicKey: Data(count: 32),
                                   clientID: "phone-2", clientToken: "new-token", privateKey: Data(count: 32))
        await #expect(throws: RelayWebSocketError.invalidFingerprint) {
            try await UplinkPushClient().unregisterPushToken(for: account)
        }
    }

    @Test func lateTokenCallbackCannotUndoUnregister() async throws {
        let store = makeStore()
        await relay.publish(1)
        try await store.enroll(UplinkPairingURI(uri))
        let started = Signal(), release = Signal()
        let client = UplinkPushClient { req, _ in
            guard req.httpMethod == "DELETE" else {
                Issue.record("Unexpected registration while removing the account")
                return (Data(), 200)
            }
            await started.fire()
            await release.wait()
            return (Data(), 204)
        }
        let removal = Task { try await store.removeSpace(unregisterPushWith: client) }
        await started.wait()
        try await store.syncPushToken(deviceToken, topic: topic, pushClient: client)
        await #expect(throws: UplinkSpaceError.invalidEnrollment) { try await store.removeSpace() }
        await release.fire()
        #expect(try await removal.value.account == nil)
    }

    @Test func failedUnregisterPreservesCredentialsForRetry() async throws {
        let store = makeStore()
        await relay.publish(1)
        let enrolled = try await store.enroll(UplinkPairingURI(uri))
        let failing = UplinkPushClient { _, _ in (Data(), 503) }
        await #expect(throws: UplinkSpaceError.http(503)) {
            try await store.syncPushToken(deviceToken, topic: topic, pushClient: failing)
        }
        await #expect(throws: UplinkSpaceError.http(503)) {
            try await store.removeSpace(unregisterPushWith: failing)
        }
        #expect(try await store.load().account == enrolled.account)
        let retry = UplinkPushClient { req, _ in
            #expect(req.httpMethod == "DELETE")
            let duringRemoval = try await store.load()
            #expect(duringRemoval.account == enrolled.account)
            return (Data(), 200)
        }
        #expect(try await store.removeSpace(unregisterPushWith: retry).account == nil)
    }

    @Test func wakeRequiresVerifiedSpaceHostAndDeviceGrant() async throws {
        let store = makeStore()
        let payload = try wake()
        #expect(try await store.nodeID(forWake: payload) == nil)
        await #expect(throws: UplinkSpaceError.http(503)) { try await store.enroll(UplinkPairingURI(uri)) }
        #expect(try await store.nodeID(forWake: payload) == nil) // Enrolled, no published roster yet.
        await relay.publish(1)
        try await store.refreshRoster()
        #expect(try await store.nodeID(forWake: wake(space: "spc_foreign")) == nil)
        #expect(try await store.nodeID(forWake: wake(host: "unknown")) == nil)
        #expect(try await store.nodeID(forWake: wake(host: "host_2")) == nil) // Signed, outside host_scope.
        let nodeID = try #require(try await store.nodeID(forWake: payload))
        #expect(nodeID == "uplink/spc_demo/host_1")
        #expect(try await store.load().activeNodeID == PairedNode(mac: legacyMac).id)
        try await store.activate(nodeID)
        #expect(try await makeStore().load().activeNodeID == nodeID)
        await relay.publish(2, revoked: true)
        try await store.refreshRoster()
        #expect(try await store.nodeID(forWake: payload) == nil)
    }

    @Test func wakeRechecksStoredRosterSignature() async throws {
        let store = makeStore()
        await relay.publish(1)
        try await store.enroll(UplinkPairingURI(uri))
        let data = try #require(memory.withLock { $0 })
        let altered = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "host_1", with: "host_forged")
        memory.withLock { $0 = Data(altered.utf8) }
        await #expect(throws: UplinkSpaceError.untrustedOwner) {
            try await store.nodeID(forWake: wake(host: "host_forged"))
        }
    }
}

private actor Signal {
    private(set) var signaled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        if signaled { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func fire() {
        signaled = true
        let pending = waiters
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }
}

/// Pauses at an explicit checkpoint until cancellation. No wall-clock ordering.
private func suspendUntilCancelled(started: Signal, cancelled: Signal) async throws {
    let (stream, sink) = AsyncStream.makeStream(of: Void.self)
    defer { sink.finish() }
    await started.fire()
    for await _ in stream {}
    if Task.isCancelled { await cancelled.fire() }
    try Task.checkCancellation()
}

extension UplinkPhase2Tests {
    @Test(arguments: [true, false])
    func firstSuccessfulWakeCancelsLoser(existingWins: Bool) async throws {
        let started = Signal(), cancelled = Signal()
        let stalled: @Sendable () async throws -> Void = { try await suspendUntilCancelled(started: started, cancelled: cancelled) }
        let winner: @Sendable () async throws -> Void = { await started.wait() }
        let result = try await DualRaceWakeup.run(probe: existingWins ? winner : stalled, fresh: existingWins ? stalled : winner)
        #expect(result == (existingWins ? .existing : .fresh))
        await cancelled.wait()
    }

    @Test func failedProbeCanStillRecoverAndDialErrorIsPreserved() async throws {
        let winner = try await DualRaceWakeup.run(probe: { throw StreamMuxError.closed }, fresh: {})
        #expect(winner == .fresh)
        await #expect(throws: NoiseIKError.coreNotEnabled) {
            try await DualRaceWakeup.run(probe: { throw StreamMuxError.closed }, fresh: { throw NoiseIKError.coreNotEnabled })
        }
    }

    @Test func cancellingResumeCancelsBothCompetitors() async {
        let a = Signal(), b = Signal(), c = Signal(), d = Signal()
        let race = Task {
            try await DualRaceWakeup.run(probe: { try await suspendUntilCancelled(started: a, cancelled: c) },
                                         fresh: { try await suspendUntilCancelled(started: b, cancelled: d) })
        }
        await a.wait()
        await b.wait()
        race.cancel()
        await #expect(throws: CancellationError.self) { try await race.value }
        await c.wait()
        await d.wait()
    }

    private func call(_ manager: isolated RelaySessionManager, resume: Bool, releasing dial: Signal? = nil) async throws -> String? {
        if let dial {
            // The release must acquire the same actor, so this caller selects
            // its task and suspends before the pending dial can finish.
            @Sendable func release(on manager: isolated RelaySessionManager) async { await dial.fire() }
            Task { await release(on: manager) }
        }
        if resume {
            try await manager.resumeForeground()
            return nil
        }
        return try await manager.route(for: "/v1/events").poolScope
    }

    @Test(arguments: [true, false])
    func coldResumeAndRouteShareOneDial(resumeFirst: Bool) async throws {
        let pool = PinnedConnectionPool()
        let started = Signal(), release = Signal()
        let peer = TestTunnel()
        let calls = OSAllocatedUnfairLock(initialState: 0)
        let manager = RelaySessionManager(namespace: "cold", pool: pool, monitorNetwork: false) { _, onClose in
            let attempt = calls.withLock { $0 += 1; return $0 }
            guard attempt == 1 else { throw RelaySessionError.relayConnectTimedOut }
            await started.fire()
            await release.wait()
            return try await peer.connect(onClose)
        }

        let first = Task { try await call(manager, resume: resumeFirst) }
        await started.wait()
        let secondScope = try await call(manager, resume: !resumeFirst, releasing: release)
        let firstScope = try await first.value
        let scope = try #require(firstScope ?? secondScope)
        #expect(pool.isActive(scope))
        #expect(try await manager.route(for: "/v1/snapshot").poolScope == scope)
        #expect(calls.withLock { $0 } == 1)
        #expect(await !peer.ping.signaled)
    }

    @Test func routeJoinsPendingReplacementWhenProbedSessionCloses() async throws {
        let pool = PinnedConnectionPool()
        let started = Signal(), release = Signal()
        let old = TestTunnel(respond: false), replacement = TestTunnel()
        let calls = OSAllocatedUnfairLock(initialState: 0)
        let manager = RelaySessionManager(namespace: "closing", pool: pool, monitorNetwork: false) { _, onClose in
            let attempt = calls.withLock { $0 += 1; return $0 }
            if attempt == 1 { return try await old.connect(onClose) }
            guard attempt == 2 else { throw RelaySessionError.relayConnectTimedOut }
            await started.fire()
            await release.wait()
            return try await replacement.connect(onClose)
        }
        let original = try await manager.route(for: "/v1/events")
        let resume = Task { try await manager.resumeForeground() }
        await started.wait()
        await old.ping.wait()
        pool.invalidate(scopePrefix: original.poolScope)
        let scope = try await call(manager, resume: false, releasing: release)
        try await resume.value
        #expect(try await manager.route(for: "/v1/snapshot").poolScope == scope)
        #expect(calls.withLock { $0 } == 2)
    }

    @Test(arguments: [true, false])
    func managerInstallsOnlyWinningGeneration(existingWins: Bool) async throws {
        let pool = PinnedConnectionPool()
        let dialStarted = Signal(), dialCancelled = Signal(), ping = Signal()
        let peer = TestTunnel(respond: existingWins, ping: ping, waitToRespond: dialStarted)
        let replacement = TestTunnel()
        let count = OSAllocatedUnfairLock(initialState: 0)
        let manager = RelaySessionManager(namespace: "race", pool: pool, monitorNetwork: false) { _, onClose in
            let n = count.withLock { $0 += 1; return $0 }
            if n == 1 { return try await peer.connect(onClose) }
            if existingWins { try await suspendUntilCancelled(started: dialStarted, cancelled: dialCancelled) }
            await ping.wait()
            return try await replacement.connect(onClose)
        }
        let first = try await manager.route(for: "/v1/events")
        try await manager.resumeForeground()
        if existingWins { await dialCancelled.wait() }
        let after = try await manager.route(for: "/v1/terminal/open")
        #expect((first.poolScope == after.poolScope) == existingWins)
        #expect(pool.isActive(first.poolScope) == existingWins)
        #expect(pool.isActive(after.poolScope))
        #expect(count.withLock { $0 } == 2)
        if !existingWins { await peer.closed.wait() }
    }

    @Test func parentCancellationRetainsOldSessionAndRetiresLateDial() async throws {
        let pool = PinnedConnectionPool()
        let ping = Signal(), release = Signal(), started = Signal()
        let peer = TestTunnel(respond: false, ping: ping)
        let replacement = TestTunnel()
        let first = OSAllocatedUnfairLock(initialState: true)
        let manager = RelaySessionManager(namespace: "cancel", pool: pool, monitorNetwork: false) { _, onClose in
            if first.withLock({ value in defer { value = false }; return value }) { return try await peer.connect(onClose) }
            await started.fire()
            await release.wait() // Simulate a dial which ignores cancellation.
            return try await replacement.connect(onClose)
        }
        let original = try await manager.route(for: "/v1/events")
        let race = Task { try await manager.resumeForeground() }
        await ping.wait()
        await started.wait()
        race.cancel()
        await #expect(throws: CancellationError.self) { try await race.value }
        await release.fire()
        await replacement.closed.wait()
        #expect(pool.isActive(original.poolScope))
        await peer.enableReplies()
        await original.checkLiveness()
        let active = try await manager.route(for: "/v1/events")
        #expect(active.poolScope == original.poolScope)
    }

    @Test(arguments: [
        #""protocol":2,"minCompatibleProtocol":1"#,
        #""protocol":2,"minCompatibleVersion":1"#,
        #""protocol":2,"minCompatibleProtocol":1,"minCompatibleVersion":3"#,
        #""protocol":2,"minCompatibleProtocol":1,"minCompatibleVersion":"invalid""#
    ])
    func healthAndSnapshotRespectMinimumProtocol(fields: String) async throws {
        let linux = host()
        let node = try PairedNode(spaceID: "space", host: linux)
        let pub = try #require(Data(base64Encoded: linux.noisePubKey))
        let tunnel = TestTunnel(protocolFields: fields)
        let client = MacClient(uplinkNode: node, clientID: "client", publicKey: pub, monitorNetwork: false) { _, onClose in
            try await tunnel.connect(onClose)
        }
        #expect(try await client.protocolCompatibility() == .compatible)
        let snapshot = try await client.snapshot()
        #expect(snapshot.protocol == 2)
        #expect(snapshot.minCompatibleVersion == 1)
    }

    @Test func httpAndStreamsShareIKButFileTransfersUseAnotherPair() async throws {
        let linux = host()
        let node = try PairedNode(spaceID: "space", host: linux)
        let pub = try #require(Data(base64Encoded: linux.noisePubKey))
        let interactive = TestTunnel(), bulk = TestTunnel()
        let calls = OSAllocatedUnfairLock(initialState: [RelayKind]())
        let client = MacClient(uplinkNode: node, clientID: "client", publicKey: pub, monitorNetwork: false) { kind, onClose in
            calls.withLock { $0.append(kind) }
            return try await (kind == .interactive ? interactive : bulk).connect(onClose)
        }
        await client.updateDirectEndpoints([.init(url: legacyMac.baseURL, fingerprint: pin, kind: .lan)])
        #expect(await client.routeStatus.kind == .relay)
        #expect(try await client.protocolCompatibility() == .compatible)
        var events = try await client.openEventStream().makeAsyncIterator()
        let event = try await events.next()
        #expect(event?.type == "hello")
        let request = URLRequest(url: client.credentials.baseURL.appending(path: "/v1/files/download"))
        let (data, response) = try await client.sendRawRequest(request)
        #expect(response.statusCode == 200 && data == Data("file".utf8))
        #expect(calls.withLock { $0 } == [.interactive, .bulk])
        let messages = await interactive.requests + bulk.requests
        #expect(messages.count == 3)
        #expect(messages.allSatisfy { !$0.lowercased().contains("authorization:") })
    }
}

/// Encrypted loopback responder with a real IK + Ready exchange and a tiny HTTP peer.
private actor TestTunnel {
    private var transport: NoiseIKFrameTransport?
    private weak var session: StreamMuxSession?
    private var respond: Bool
    let ping: Signal
    let waitToRespond: Signal?
    let closed = Signal()
    private let protocolFields: String
    private(set) var requests: [String] = []

    init(respond: Bool = true, ping: Signal = Signal(), waitToRespond: Signal? = nil,
         protocolFields: String = #""protocolVersion":2,"minCompatibleVersion":1"#) {
        self.respond = respond
        self.ping = ping
        self.waitToRespond = waitToRespond
        self.protocolFields = protocolFields
    }

    func enableReplies() { respond = true }

    func connect(_ onClose: @escaping @Sendable (any Error) -> Void) throws -> StreamMuxSession {
        let host = Curve25519.KeyAgreement.PrivateKey()
        let (initiator, first) = try NoiseIKInitiator.start(clientPrivateKey: .init(), hostPublicKey: host.publicKey.rawRepresentation,
                                                           spaceID: "s", hostID: "h", offeredFlags: 2)
        let (second, server) = try NoiseIKResponder.respond(hostPrivateKey: host, spaceID: "s", hostID: "h",
                                                           message: first, supportedFlags: 2) { _ in true }
        let client = try initiator.finish(second)
        try server.verifyReady(client.seal(.ready(client.handshakeHash)))
        try client.verifyReadyAck(server.seal(.readyAck(ok: 1, err: "")))
        transport = try NoiseIKFrameTransport(session: server)
        let mux = StreamMuxSession(role: .initiator, noise: try NoiseIKFrameTransport(session: client),
                                   send: { try await self.receive($0) }, close: { [closed] in Task { await closed.fire() } },
                                   onClose: onClose)
        session = mux
        return mux
    }

    private func receive(_ wire: Data) async throws {
        guard let records = try transport?.openFrames(wire) else { throw StreamMuxError.closed }
        for bytes in records {
            let frame = try StreamMuxFrame.decode(bytes)
            switch frame.kind {
            case .open:
                try await send(.init(kind: .openAck, streamID: frame.streamID, value: 65_536))
            case .ping:
                await ping.fire()
                if respond {
                    await waitToRespond?.wait()
                    try await send(.init(kind: .pong, streamID: 0, value: frame.value))
                }
            case .data:
                let request = String(decoding: frame.payload, as: UTF8.self)
                requests.append(request)
                let body: String
                if request.hasPrefix("GET /v1/health ") { body = "{\(protocolFields)}" }
                else if request.hasPrefix("GET /v1/snapshot ") {
                    body = """
                    {\(protocolFields),"name":"linux","version":"test","capabilities":[],
                     "workspace":{"hosts":[],"stages":[],"tasks":[],"sessions":[],"bots":[],"messages":[]}}
                    """
                }
                else if request.hasPrefix("GET /v1/events ") { body = "{\"type\":\"hello\"}\n" }
                else { body = "file" }
                let head = "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
                try await send(.init(kind: .data, streamID: frame.streamID, payload: Data((head + body).utf8)))
            default: break
            }
        }
    }

    private func send(_ frame: StreamMuxFrame) async throws {
        guard let transport else { throw StreamMuxError.closed }
        for message in try transport.sealFrames(frame.encode()) { await session?.receive(message) }
    }
}

extension UplinkPhase2Tests {
    @Test func pathChangeDuringResumeCancelsPendingDial() async throws {
        let pool = PinnedConnectionPool()
        let started = Signal(), cancelled = Signal(), ping = Signal()
        let existing = TestTunnel(respond: false, ping: ping)
        let next = TestTunnel()
        let calls = OSAllocatedUnfairLock(initialState: 0)
        let manager = RelaySessionManager(namespace: "path", pool: pool, monitorNetwork: false) { _, onClose in
            let count = calls.withLock { $0 += 1; return $0 }
            if count == 1 { return try await existing.connect(onClose) }
            if count == 2 { try await suspendUntilCancelled(started: started, cancelled: cancelled) }
            return try await next.connect(onClose)
        }
        let first = try await manager.route(for: "/v1/terminal/open")
        let resume = Task { try await manager.resumeForeground() }
        await ping.wait()
        await started.wait()
        await manager.invalidateForPathChange()
        await cancelled.wait()
        await #expect(throws: (any Error).self) { try await resume.value }
        let new = try await manager.route(for: "/v1/terminal/open")
        #expect(!pool.isActive(first.poolScope))
        #expect(pool.isActive(new.poolScope))
        #expect(calls.withLock { $0 } == 3)
    }
}
