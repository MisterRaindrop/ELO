import CryptoKit
import Foundation
import Network
import Testing
@testable import MoshiCore

struct UplinkSpaceDiscoveryTests {
    @Test func eventsURLBuildsWSSAndRejectsInsecureOrigins() throws {
        let wss = try UplinkSpaceEventsClient.eventsURL(relayURL: URL(string: "https://relay.example.com:8443")!)
        #expect(wss.absoluteString == "wss://relay.example.com:8443/ws/v2/client/events")
        #expect(throws: RelayWebSocketError.invalidURL) {
            try UplinkSpaceEventsClient.eventsURL(relayURL: URL(string: "http://relay.example.com")!)
        }
        let loopback = try UplinkSpaceEventsClient.eventsURL(
            relayURL: URL(string: "http://127.0.0.1:8080")!,
            allowLoopbackHTTP: true
        )
        #expect(loopback.absoluteString == "ws://127.0.0.1:8080/ws/v2/client/events")
    }

    @Test func decodesAndAppliesAllRelayDiscoveryEvents() throws {
        var state = SpaceDiscoverySnapshot()

        let snapshotJSON = Data("""
        {
          "type": "hosts_snapshot",
          "snapshotSeq": 1,
          "hosts": [
            {"host_id": "host_core", "name": "gpu-1", "status": "active", "online": true, "capabilities": ["ssh", "core"]},
            {"host_id": "host_ssh", "name": "ssh-only", "status": "active", "online": true, "capabilities": ["ssh"]},
            {"host_id": "host_legacy", "name": "legacy-box", "status": "active", "online": true},
            {"host_id": "host_off", "name": "offline-box", "status": "active", "online": false, "capabilities": ["ssh", "core"]}
          ]
        }
        """.utf8)
        let snapshotEvent = try #require(try UplinkSpaceEventsClient.decodeEvent(snapshotJSON))
        state.apply(snapshotEvent)
        #expect(state.connected)
        #expect(state.discoveredHost(for: "host_core")?.supportsCore == true)
        #expect(state.discoveredHost(for: "host_ssh")?.supportsCore == false)
        #expect(state.discoveredHost(for: "host_legacy")?.supportsCore == nil)
        #expect(state.onlineNodeIDs(for: "spc_1") == Set([
            "uplink/spc_1/host_core",
            "uplink/spc_1/host_legacy",
        ]))

        let offlineJSON = Data("""
        {
          "type": "host_offline",
          "snapshotSeq": 2,
          "hostId": "host_core",
          "host": {"host_id": "host_core", "name": "gpu-1", "status": "active", "online": false, "capabilities": ["ssh", "core"]}
        }
        """.utf8)
        state.apply(try #require(try UplinkSpaceEventsClient.decodeEvent(offlineJSON)))
        #expect(!state.onlineNodeIDs(for: "spc_1").contains("uplink/spc_1/host_core"))

        let conflictJSON = Data("""
        {
          "type": "host_conflict",
          "snapshotSeq": 3,
          "hostId": "host_legacy",
          "host": {"host_id": "host_legacy", "name": "legacy-box", "status": "identity_conflict", "online": false, "identity_conflict": true}
        }
        """.utf8)
        state.apply(try #require(try UplinkSpaceEventsClient.decodeEvent(conflictJSON)))
        #expect(state.onlineNodeIDs(for: "spc_1").isEmpty)

        let onlineJSON = Data("""
        {
          "type": "host_online",
          "snapshotSeq": 4,
          "hostId": "host_off",
          "host": {"host_id": "host_off", "name": "offline-box", "status": "active", "online": true, "capabilities": ["ssh", "core"]}
        }
        """.utf8)
        state.apply(try #require(try UplinkSpaceEventsClient.decodeEvent(onlineJSON)))
        #expect(state.onlineNodeIDs(for: "spc_1") == Set(["uplink/spc_1/host_off"]))

        // Out-of-order stale incremental event (seq 2 < lastSnapshotSeq 4) must be ignored.
        let staleOfflineJSON = Data("""
        {
          "type": "host_offline",
          "snapshotSeq": 2,
          "hostId": "host_off",
          "host": {"host_id": "host_off", "name": "offline-box", "status": "active", "online": false, "capabilities": ["ssh", "core"]}
        }
        """.utf8)
        state.apply(try #require(try UplinkSpaceEventsClient.decodeEvent(staleOfflineJSON)))
        #expect(state.onlineNodeIDs(for: "spc_1") == Set(["uplink/spc_1/host_off"]))

        let rosterJSON = Data("""
        {"type": "roster_updated", "version": 7, "root_epoch": 1}
        """.utf8)
        state.apply(try #require(try UplinkSpaceEventsClient.decodeEvent(rosterJSON)))
        #expect(state.latestRosterVersion == 7)

        let revokedJSON = Data("""
        {"type": "host_revoked", "snapshotSeq": 5, "hostId": "host_off"}
        """.utf8)
        state.apply(try #require(try UplinkSpaceEventsClient.decodeEvent(revokedJSON)))
        #expect(state.discoveredHost(for: "host_off") == nil)

        // Unknown future events are ignored cleanly.
        let future = try UplinkSpaceEventsClient.decodeEvent(Data(#"{"type":"future_event"}"#.utf8))
        #expect(future == nil)
    }

    private actor RouteProbeRecorder {
        private(set) var endpoints: [DirectEndpoint] = []
        func record(_ endpoint: DirectEndpoint) { endpoints.append(endpoint) }
    }

    @Test func preferredRouteRelayForcesRelayAndSuppressesDirectUpgrades() async throws {
        let lan = DirectEndpoint(url: URL(string: "https://192.168.1.2:8443")!, fingerprint: phase2Pin, kind: .lan)
        let tailscale = DirectEndpoint(url: URL(string: "https://100.101.2.3:8443")!, fingerprint: phase2Pin, kind: .tailscale)
        let attempts = RouteProbeRecorder()
        let controller = DualPathController(monitorNetwork: false, probe: { endpoint, _ in
            await attempts.record(endpoint)
            return endpoint.kind == .lan ? 5 : 25
        })
        await controller.updateCandidates([lan, tailscale])
        try await waitForPhase2 { await controller.routeStatus.kind == .lan }

        // Switching to Tailscale prioritizes Tailscale even when LAN is faster.
        await controller.setPreferredRoute(.tailscale)
        try await waitForPhase2 { await controller.routeStatus.kind == .tailscale }

        // Switching to Relay closes direct transport and blocks further probes.
        await controller.setPreferredRoute(.relay)
        #expect(await controller.routeStatus.kind == .relay)
        #expect(await controller.activeDirectTransport() == nil)
        let countBefore = await attempts.endpoints.count
        await controller.probeNow()
        await controller.updateCandidates([lan, tailscale])
        #expect(await controller.routeStatus.kind == .relay)
        #expect(await attempts.endpoints.count == countBefore)

        // Switching back to Auto restores direct probing.
        await controller.setPreferredRoute(.auto)
        try await waitForPhase2 { await controller.routeStatus.kind == .lan }
    }

    @Test func uplinkDiagnosisExplainsCoreErrorsWithoutBlamingMac() {
        let notEnabled = ConnectionDiagnosis.explain(NoiseIKError.coreNotEnabled, language: .zhHans, isUplink: true, targetName: "linux-1")
        #expect(notEnabled.cause.contains("Core"))
        #expect(notEnabled.check.contains("--with-core"))
        #expect(!notEnabled.cause.contains("Mac"))

        let unavailable = ConnectionDiagnosis.explain(NoiseIKError.coreUnavailable, language: .en, isUplink: true, targetName: "linux-1")
        #expect(unavailable.cause.contains("elo-core"))
        #expect(!unavailable.cause.contains("Mac"))

        let offline = ConnectionDiagnosis.explain(RelaySessionError.macOffline, language: .zhHans, isUplink: true, targetName: "linux-1")
        #expect(offline.check.contains("linux-1"))
        #expect(!offline.check.contains("Mac"))
    }

    @Test func discoverAndSelectForStartupPicksOnlineCoreHostWhenMacIsOffline() async throws {
        let owner = Curve25519.Signing.PrivateKey()
        let hostKey = Curve25519.KeyAgreement.PrivateKey()
        let mac = PairedMac(
            baseURL: URL(string: "https://100.64.0.10:8443")!,
            fingerprint: phase2Pin,
            token: "mac-token",
            name: "Work Mac",
            deviceID: "dev-mac"
        )
        let relayURL = URL(string: "https://relay.example.com")!
        let token = String(repeating: "a", count: 64)
        let secret = Data(repeating: 0x22, count: 16).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let ownerB64 = owner.publicKey.rawRepresentation.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let uri = try UplinkPairingURI("elo-uplink://pair/v1?url=\(relayURL.absoluteString)&space=spc_lab&type=ios&token=\(token)&secret=\(secret)&owner=\(ownerB64)&epoch=1")

        final class Box: @unchecked Sendable {
            var stored: Data?
            var clientPub: String = ""
        }
        let box = Box()
        let enrollClient = UplinkEnrollClient { request, _ in
            let path = request.url?.path ?? ""
            if path == "/api/v2/clients/enroll-with-token" {
                let body = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
                box.clientPub = body["noise_pub_key"] ?? ""
                let reply: [String: Any] = [
                    "space_id": "spc_lab",
                    "client_id": "cli_ios",
                    "client_token": "tok_ios_secret_123",
                    "owner_pub": owner.publicKey.rawRepresentation.base64EncodedString(),
                    "root_epoch": 1,
                ]
                return (try JSONSerialization.data(withJSONObject: reply), 200)
            }
            if path == "/api/v2/space/roster" {
                let roster = DeviceRoster(
                    v: 1,
                    spaceID: "spc_lab",
                    rootEpoch: 1,
                    version: 1,
                    issuedAt: "2026-12-25T00:00:00Z",
                    devices: [
                        .init(clientID: "cli_ios", grantID: "g1", name: "iPhone", deviceType: "ios",
                              clientPub: box.clientPub, sshPub: nil, allowedTargets: ["core"],
                              mobileScope: "full-control", hostScope: nil),
                    ],
                    hosts: [
                        .init(hostID: "host_gpu", noisePubKey: hostKey.publicKey.rawRepresentation.base64EncodedString(),
                              sshUser: "dev", sshLoopbackPort: 22, sshHostKeys: [], hostKeyRevision: 1,
                              alwaysOn: true, hostname: "gpu-box"),
                    ]
                )
                let signature = try owner.signature(for: try roster.signingInput())
                let signed = SignedDeviceRoster(roster: roster, ownerPub: owner.publicKey.rawRepresentation, signature: signature)
                let body = try JSONEncoder().encode(["found": true] as [String: Bool])
                _ = body
                struct Envelope: Encodable { let found = true; let signed_roster: SignedDeviceRoster }
                return (try JSONEncoder().encode(Envelope(signed_roster: signed)), 200)
            }
            if path == "/api/v2/hosts" {
                let payload = Data("""
                {"hosts":[{"host_id":"host_gpu","name":"gpu-box","status":"active","online":true,"capabilities":["ssh","core"]}]}
                """.utf8)
                return (payload, 200)
            }
            return (Data(), 404)
        }

        let catalogStore = NodeCatalogStore(
            client: enrollClient,
            read: { box.stored },
            write: { box.stored = $0 },
            legacy: { mac }
        )
        _ = try await catalogStore.enroll(uri, deviceName: "iPhone")
        // Explicitly select Mac first so we prove startup discovery switches off an offline Mac.
        _ = try await catalogStore.activate(PairedNode(mac: mac).id)
        let (selectedOfflineMac, hosts) = try await catalogStore.discoverAndSelectForStartup(macOnline: false)
        #expect(hosts.count == 1)
        #expect(selectedOfflineMac.activeNodeID == "uplink/spc_lab/host_gpu")

        // When Mac is online and active, it remains selected.
        _ = try await catalogStore.activate(PairedNode(mac: mac).id)
        let (selectedOnlineMac, _) = try await catalogStore.discoverAndSelectForStartup(macOnline: true)
        #expect(selectedOnlineMac.activeNodeID == PairedNode(mac: mac).id)
    }

    private final class BlackholeOnSecondRequestConnection: PinnedConnection, @unchecked Sendable {
        var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)?
        var unsatisfiedReason: NWPath.UnsatisfiedReason? { nil }
        private let lock = NSLock()
        private var queue: DispatchQueue?
        private var sends = 0
        private var cancels = 0
        var sendCount: Int { lock.withLock { sends } }
        var cancelCount: Int { lock.withLock { cancels } }

        func start(queue: DispatchQueue) {
            self.queue = queue
            stateUpdateHandler?(.ready)
        }
        func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
            lock.withLock { sends += 1 }
            completion(nil)
        }
        func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
            let count = lock.withLock { sends }
            if count == 1 {
                queue?.async {
                    completion(Data("HTTP/1.1 200 OK\r\nKeep-Alive: timeout=10\r\nContent-Length: 2\r\n\r\n{}".utf8), false, nil)
                }
            }
            // Second request simulates a blackholed VPN tunnel: no response bytes arrive.
        }
        func cancel() { lock.withLock { cancels += 1 } }
    }

    @Test func blackholedPooledDirectReadFailsFastInsteadOfWaitingFullRequestTimeout() async throws {
        let origin = URL(string: "https://100.100.1.2:48847")!
        let pool = PinnedConnectionPool()
        let connection = BlackholeOnSecondRequestConnection()
        var transport = PinnedHTTPTransport(
            origin: origin,
            fingerprint: phase2Pin,
            pool: pool,
            makeConnection: { _, _, _ in connection }
        )
        transport.isDirectCandidate = true
        transport.directFirstByteTimeout = 0.08

        var request = URLRequest(url: origin.appending(path: "/v1/snapshot"))
        request.timeoutInterval = 15

        // First request succeeds and puts the keep-alive socket into the pool.
        let (firstData, _) = try await transport.data(for: request, replaySafe: true, isIdempotentRead: true)
        #expect(firstData == Data("{}".utf8))
        #expect(connection.sendCount == 1)

        // Second request reuses the pooled socket, which now silently blackholes packets.
        let clock = ContinuousClock()
        let start = clock.now
        await #expect(throws: MacTransportError.self) {
            try await transport.data(for: request, replaySafe: true, isIdempotentRead: true)
        }
        let elapsed = start.duration(to: clock.now)
        #expect(elapsed < .seconds(2))
        #expect(connection.sendCount == 2)
        #expect(connection.cancelCount >= 1)
    }

    @Test func blackholedFreshDirectReadFailsFastAfterReady() async throws {
        let origin = URL(string: "https://100.100.1.2:48847")!
        let connection = TestPinnedConnection(.scripted([]))
        var transport = PinnedHTTPTransport(
            origin: origin,
            fingerprint: phase2Pin,
            pool: PinnedConnectionPool(),
            makeConnection: { _, _, _ in connection }
        )
        transport.isDirectCandidate = true
        transport.directFirstByteTimeout = 0.08

        var request = URLRequest(url: origin.appending(path: "/v1/snapshot"))
        request.timeoutInterval = 15

        let clock = ContinuousClock()
        let start = clock.now
        await #expect(throws: MacTransportError.self) {
            try await transport.data(for: request, replaySafe: true, isIdempotentRead: true)
        }
        #expect(start.duration(to: clock.now) < .seconds(2))
        #expect(connection.sent.count == 1)
    }

    @MainActor private final class DiscoveryMemoryPersistence: WorkspacePersistence {
        var document: WorkspaceDocument?
        func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { document }
        func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws { self.document = document }
    }

    @Test func macClientPairedNodeIDMatchesCatalogAndAppliesPerNodeRoute() async throws {
        let key = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
            .base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let mac = PairedMac(
            baseURL: URL(string: "https://100.64.0.10:8443")!,
            fingerprint: phase2Pin,
            token: "tok",
            name: "Mac",
            deviceID: "dev-1",
            relay: RelayEndpointConfig(
                serverID: "srv-1",
                macPublicKey: key,
                relayURL: URL(string: "wss://relay.example.com/ws")!,
                relayFingerprint: phase2Pin,
                relayAccessToken: "relay-tok"
            )
        )
        let lan = DirectEndpoint(url: URL(string: "https://192.168.1.2:8443")!, fingerprint: phase2Pin, kind: .lan)
        let controller = DualPathController(monitorNetwork: false, probe: { _, _ in 5 })
        let transport = PinnedHTTPTransport(origin: mac.baseURL, fingerprint: phase2Pin)
        let client = MacClient(credentials: mac, transport: transport, dualPath: controller)
        #expect(client.pairedNodeID == PairedNode(mac: mac).id)

        await controller.updateCandidates([lan])
        try await waitForPhase2 { await controller.routeStatus.kind == .lan }

        let store = await MainActor.run { WorkspaceStore(initialSnapshot: .empty) }
        let persistence = await MainActor.run { DiscoveryMemoryPersistence() }
        try await store.connect(to: client, persistence: persistence)
        await MainActor.run {
            store.preferences.setConnectionPath("Relay", forNodeID: client.pairedNodeID)
        }
        try await waitForPhase2 { await controller.routeStatus.kind == .relay }
    }
}
