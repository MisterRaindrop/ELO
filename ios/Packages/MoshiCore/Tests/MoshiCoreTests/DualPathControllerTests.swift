import Foundation
import Testing
@testable import MoshiCore

struct DualPathControllerTests {
    private let lan = DirectEndpoint(url: URL(string: "https://192.168.1.2:8443")!, fingerprint: phase2Pin, kind: .lan)
    private let tailscale = DirectEndpoint(url: URL(string: "https://100.101.2.3:8443")!, fingerprint: phase2Pin, kind: .tailscale)

    @Test(arguments: [10, 25, 35, 36, nil] as [Int?])
    func racesBothCandidatesAndPrefersLANWithinFifteenMilliseconds(lanLatency: Int?) async throws {
        let attempts = DirectProbeAttempts()
        let controller = DualPathController(monitorNetwork: false, probe: { endpoint, _ in
            await attempts.record(endpoint)
            // Neither probe can succeed until both are running.
            try await waitForPhase2 { await attempts.endpoints.count == 2 }
            if endpoint.kind == .tailscale { return 20 }
            guard let lanLatency else { throw URLError(.notConnectedToInternet) }
            return lanLatency
        })
        let updates = await controller.routeStatusUpdates()
        var iterator = updates.makeAsyncIterator()
        #expect(await iterator.next() == TransportRouteStatus(kind: .relay))
        await controller.updateCandidates([tailscale, lan, lan])
        try await waitForPhase2 { await controller.routeStatus.kind != .relay }
        let preferLAN = lanLatency.map { $0 <= 35 } ?? false
        let expected = TransportRouteStatus(kind: preferLAN ? .lan : .tailscale, latencyMs: preferLAN ? lanLatency : 20)
        #expect(await iterator.next() == expected)
        #expect(await controller.activeDirectTransport()?.0 == (preferLAN ? lan : tailscale))
    }

    @Test func failedProbesStayOnRelayAndNetworkChangeClearsCooldown() async throws {
        let attempts = DirectProbeAttempts()
        let controller = DualPathController(monitorNetwork: false, probe: { endpoint, _ in
            let count = await attempts.record(endpoint)
            if count <= 2 { throw MacNetworkAccessError.localNetworkDenied }
            return endpoint.kind == .lan ? 10 : 20
        })
        await controller.updateCandidates([lan, tailscale])
        try await waitForPhase2 { await attempts.endpoints.count == 2 }
        #expect(await controller.routeStatus == TransportRouteStatus(kind: .relay))
        await controller.updateCandidates([tailscale, lan])
        #expect(await controller.activeDirectTransport() == nil)
        #expect(await attempts.endpoints.count == 2)
        await controller.networkPathChanged()
        try await waitForPhase2 { await controller.routeStatus.kind == .lan }
        #expect(await attempts.endpoints.count == 4)
    }

    @Test func ignoresInvalidEndpoints() async throws {
        let invalidURLs = [
            "http://192.168.1.2:8443", "https://:8443", "https://192.168.1.2", "https://192.168.1.2:0",
            "https://192.168.1.2:65536", "https://name@192.168.1.2:8443", "https://name:password@192.168.1.2:8443",
            "https://192.168.1.2:8443?", "https://192.168.1.2:8443#", "https://192.168.1.2:8443/extra",
            "https://192.168.1.2:8443/%2F",
        ]
        let badURLs = invalidURLs.map { DirectEndpoint(url: URL(string: $0)!, fingerprint: phase2Pin, kind: .lan) }
        let badPins = ["a", phase2Pin.uppercased(), phase2Pin + "\n", String(repeating: "g", count: 64)]
        let invalid = badURLs + badPins.map { DirectEndpoint(url: lan.url, fingerprint: $0, kind: .lan) }
        let attempts = DirectProbeAttempts()
        let controller = DualPathController(monitorNetwork: false, probe: { endpoint, _ in
            await attempts.record(endpoint)
            return 6
        })
        await controller.updateCandidates(invalid + [tailscale, tailscale])
        try await waitForPhase2 { await controller.routeStatus.kind == .tailscale }
        #expect(await attempts.endpoints == [tailscale])
        await controller.updateCandidates([])
        #expect(await controller.routeStatus.kind == .relay)
    }

    @Test func defaultProbeSendsHealthRequestAndTimesOutWithoutReplay() async throws {
        let timedOut = TestPinnedConnection(.scripted([]))
        let controller = DualPathController(monitorNetwork: false, makeTransport: { endpoint in
            PinnedHTTPTransport(origin: endpoint.url, fingerprint: endpoint.fingerprint, makeConnection: { _, _, _ in timedOut })
        })
        let clock = ContinuousClock()
        let start = clock.now
        await controller.updateCandidates([lan])
        try await waitForPhase2 { timedOut.cancelCount == 1 }
        #expect(start.duration(to: clock.now) >= .milliseconds(390))
        #expect(timedOut.sent.count == 1)
        let message = String(decoding: try #require(timedOut.sent.first), as: UTF8.self)
        #expect(message.hasPrefix("GET /v1/health HTTP/1.1\r\n"))
        #expect(await controller.routeStatus.kind == .relay)
    }

    @Test(arguments: [false, true])
    func directFailureDemotesAndFallsBackWhenRetryIsSafe(nonReplayable: Bool) async throws {
        // A refusal before send allows Relay fallback even for an unsafe write.
        let direct = TestPinnedConnection(nonReplayable ? .failed : .resetAfterRequest)
        let primary = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data("{}".utf8))]))
        let controller = controller(using: direct)
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller)
        await client.updateDirectEndpoints([lan])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
        let (_, transport) = try #require(await controller.activeDirectTransport())
        let idle = TestPinnedConnection(.scripted([]))
        transport.pool.put(idle, key: "test-idle", lifetime: 60)
        _ = try await client.mobileFeature(nonReplayable ? .notificationRegister : .notificationStatus)
        #expect(direct.sent.count == (nonReplayable ? 0 : 1))
        #expect(primary.sent.count == 1)
        #expect(await client.routeStatus.kind == .relay)
        #expect(idle.cancelCount == 1)
        let late = TestPinnedConnection(.scripted([]))
        transport.pool.put(late, key: "test-idle", lifetime: 60)
        #expect(late.cancelCount == 1)
        await client.updateDirectEndpoints([lan])
        #expect(await client.routeStatus.kind == .relay)
        await client.probeDirectNow()
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
    }

    @Test func directFailureAfterUnsafeWriteDemotesWithoutReplaying() async throws {
        let direct = TestPinnedConnection(.resetAfterRequest)
        let primary = TestPinnedConnection(.scripted([]))
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller(using: direct))
        await client.updateDirectEndpoints([lan])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
        do {
            _ = try await client.mobileFeature(.notificationRegister)
            Issue.record("Expected the ambiguous write to fail")
        } catch let error as MacTransportError {
            #expect(error.phase == .response)
        }
        #expect(direct.sent.count == 1)
        #expect(!primary.started)
        #expect(await client.routeStatus.kind == .relay)
    }

    @Test func preservesSimulatorTargetAndDoesNotDemoteHTTPFailures() async throws {
        let direct = TestPinnedConnection(.scripted([scriptedHTTPResponse(status: 401)]))
        let primary = TestPinnedConnection(.scripted([]))
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller(using: direct))
        await client.updateDirectEndpoints([lan])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
        await #expect(throws: MacError.server("Mac 请求失败（401）")) {
            try await client.openSimulatorStream(simulatorID: "sim&1")
        }
        let message = String(decoding: try #require(direct.sent.first), as: UTF8.self)
        #expect(message.hasPrefix("GET /v1/simulator/stream?simulatorID=sim%261&codec=h264 HTTP/1.1\r\n"))
        #expect(message.contains("\r\nHost: 192.168.1.2:8443\r\n"))
        #expect(message.contains("\r\nAuthorization: Bearer test-token\r\n"))
        #expect(!primary.started)
        #expect(await client.routeStatus.kind == .lan)
    }

    @Test func openingSimulatorStreamFallsBackToRelay() async throws {
        let direct = TestPinnedConnection(.failed)
        let primary = TestPinnedConnection(.scripted([scriptedHTTPResponse(
            body: Data([1, 2, 3]), headers: "Content-Type: application/octet-stream\r\n"
        )]))
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller(using: direct))
        await client.updateDirectEndpoints([lan])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
        let stream = try await client.openSimulatorStream(simulatorID: "sim")
        var chunks = stream.chunks.makeAsyncIterator()
        #expect(try await chunks.next() == Data([1, 2, 3]))
        #expect(try await chunks.next() == nil)
        #expect(primary.sent.count == 1)
        #expect(await client.routeStatus.kind == .relay)
    }

    @Test func cancellingADirectRequestDoesNotDemoteOrReplayIt() async throws {
        let direct = TestPinnedConnection(.scripted([]))
        let primary = TestPinnedConnection(.scripted([]))
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller(using: direct))
        await client.updateDirectEndpoints([lan])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
        let request = Task { try await client.mobileFeature(.notificationStatus) }
        defer { request.cancel() }
        try await waitForPhase2 { direct.receiveCount == 1 }
        request.cancel()
        await #expect(throws: CancellationError.self) { try await request.value }
        #expect(!primary.started)
        #expect(await client.routeStatus.kind == .lan)
    }

    @Test func retiringTheDirectPathMovesAnActiveTerminalPollToRelay() async throws {
        let direct = TestPinnedConnection(.scripted([]))
        let primary = TestPinnedConnection(.scripted([scriptedHTTPResponse(
            body: Data(#"{"cursor":8,"data":"next","reset":false,"truncated":false}"#.utf8)
        )]))
        let controller = controller(using: direct)
        let client = phase2Client(using: { _, _, _ in primary }, dualPath: controller)
        await client.updateDirectEndpoints([lan])
        try await waitForPhase2 { await client.routeStatus.kind == .lan }
        let poll = Task { try await client.pollTerminal("terminal", cursor: 7) }
        defer { poll.cancel() }
        try await waitForPhase2 { direct.receiveCount == 1 }
        await controller.updateCandidates([])
        try await waitForPhase2 { primary.sent.count == 1 }
        let output = try await poll.value
        #expect(output.cursor == 8 && output.data == "next")
        #expect(direct.cancelCount == 1)
        let directRequest = String(decoding: try #require(direct.sent.first), as: UTF8.self)
        let relayRequest = String(decoding: try #require(primary.sent.first), as: UTF8.self)
        #expect(directRequest.components(separatedBy: "\r\n\r\n").last == relayRequest.components(separatedBy: "\r\n\r\n").last)
    }

    @Test(arguments: ["100.64.0.1", "100.127.255.255", "mymac.example.TS.NET", "100.63.255.255", "127.0.0.1"])
    func classifiesDirectPairings(host: String) async {
        let credentials = PairedMac(baseURL: URL(string: "https://\(host)")!, fingerprint: phase2Pin,
                                    token: "token", name: "Mac", deviceID: "phone")
        let kind: TransportRouteStatus.Kind = ["100.63.255.255", "127.0.0.1"].contains(host) ? .direct : .tailscale
        let client = MacClient(credentials: credentials)
        await client.updateDirectEndpoints([lan])
        await client.probeDirectNow()
        #expect(await client.routeStatus == TransportRouteStatus(kind: kind))
    }

    private func controller(using connection: TestPinnedConnection) -> DualPathController {
        DualPathController(monitorNetwork: false, makeTransport: { endpoint in
            PinnedHTTPTransport(origin: endpoint.url, fingerprint: endpoint.fingerprint, makeConnection: { _, _, _ in connection })
        }, probe: { _, _ in 10 })
    }
}

private actor DirectProbeAttempts {
    private(set) var endpoints: [DirectEndpoint] = []

    @discardableResult
    func record(_ endpoint: DirectEndpoint) -> Int {
        endpoints.append(endpoint)
        return endpoints.count
    }
}

let phase2Pin = String(repeating: "a", count: 64)

func phase2Client(
    using makeConnection: @escaping PinnedConnectionFactory, dualPath: DualPathController? = nil
) -> MacClient {
    let origin = URL(string: "https://moshi.local")!
    let relay = dualPath.map { _ in
        RelayEndpointConfig(serverID: "test", macPublicKey: "", relayURL: URL(string: "wss://relay.example.test")!,
                            relayFingerprint: nil, relayAccessToken: "test-access")
    }
    let credentials = PairedMac(baseURL: origin, fingerprint: phase2Pin, token: "test-token",
                                name: "Test Mac", deviceID: "phone", relay: relay)
    return MacClient(credentials: credentials, requestTimeout: 0.5, transport: PinnedHTTPTransport(
        origin: origin, fingerprint: phase2Pin, pool: PinnedConnectionPool(), makeConnection: makeConnection
    ), dualPath: dualPath)
}

func waitForPhase2(isolation: isolated (any Actor)? = #isolation, _ condition: () async -> Bool) async throws {
    let end = ContinuousClock.now.advanced(by: .seconds(3))
    while await !condition() {
        guard ContinuousClock.now < end else { throw URLError(.timedOut) }
        try await Task.sleep(for: .milliseconds(5))
    }
}
