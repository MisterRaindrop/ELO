import Foundation
import Network

public struct DirectEndpoint: Codable, Equatable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case lan, tailscale }
    public let url: URL
    public let fingerprint: String
    public let kind: Kind

    public init(url: URL, fingerprint: String, kind: Kind) {
        self.url = url
        self.fingerprint = fingerprint
        self.kind = kind
    }

    fileprivate var isValid: Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "https", let host = parts.host, !host.isEmpty,
              !host.contains(where: \.isWhitespace), let port = parts.port, (1...65535).contains(port),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.percentEncodedPath.isEmpty || parts.percentEncodedPath == "/" else { return false }
        return PinnedHTTPTransport.validFingerprint(fingerprint)
    }
}

public struct TransportRouteStatus: Equatable, Sendable {
    public enum Kind: String, Sendable { case lan, tailscale, direct, relay }
    public let kind: Kind
    public let latencyMs: Int?

    public init(kind: Kind, latencyMs: Int? = nil) {
        self.kind = kind
        self.latencyMs = latencyMs
    }

    public var shortLabel: String { shortLabel(in: .zhHans) }

    public func shortLabel(in language: ResolvedAppLanguage) -> String {
        let name: String = switch kind {
        case .lan: language.t("Direct LAN", zh: "直连 LAN")
        case .tailscale: language.t("Direct Tailscale", zh: "直连 Tailscale")
        case .direct: language.t("Direct", zh: "直连")
        case .relay: language.t("Relay", zh: "中继")
        }
        if let latencyMs { return "\(name) · \(latencyMs)ms" }
        return name
    }

    init(credentials: PairedMac) {
        if credentials.relay != nil {
            self.init(kind: .relay)
        } else {
            let host = credentials.baseURL.host?.lowercased() ?? ""
            let isTailscaleIP = IPv4Address(host).map { address in
                address.rawValue[0] == 100 && (64...127).contains(address.rawValue[1])
            } ?? false
            self.init(kind: isTailscaleIP || host.hasSuffix(".ts.net") ? .tailscale : .direct)
        }
    }
}

public enum PreferredConnectionRoute: String, Codable, CaseIterable, Sendable {
    case auto = "Auto"
    case tailscale = "Tailscale"
    case lan = "LAN"
    case relay = "Relay"

    public init(preferenceString: String?) {
        switch preferenceString?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "relay": self = .relay
        case "lan": self = .lan
        case "tailscale": self = .tailscale
        default: self = .auto
        }
    }
}

actor DualPathController {
    typealias Probe = @Sendable (DirectEndpoint, PinnedHTTPTransport) async throws -> Int

    private struct DirectRoute: Sendable {
        let endpoint: DirectEndpoint
        let transport: PinnedHTTPTransport
        let latencyMs: Int
    }

    private static let cooldown: Duration = .seconds(15)
    private let probe: Probe
    private let makeTransport: @Sendable (DirectEndpoint) -> PinnedHTTPTransport
    private let monitor: NWPathMonitor?
    private let pathUpdates: AsyncStream<Void>.Continuation?
    private var candidates: [DirectEndpoint] = []
    private var activeDirect: DirectRoute?
    private var retryAfter: ContinuousClock.Instant?
    private var probing: Task<Void, Never>?
    private var probeGeneration = 0
    private var preferredRoute: PreferredConnectionRoute = .auto
    private var routeObservers: [UUID: AsyncStream<TransportRouteStatus>.Continuation] = [:]
    private(set) var routeStatus = TransportRouteStatus(kind: .relay)

    init(
        monitorNetwork: Bool = true,
        makeTransport: @escaping @Sendable (DirectEndpoint) -> PinnedHTTPTransport = {
            PinnedHTTPTransport(origin: $0.url, fingerprint: $0.fingerprint)
        },
        probe: @escaping Probe = { endpoint, transport in
            let start = ContinuousClock.now
            let request = URLRequest(url: endpoint.url.appending(path: "/v1/health"), timeoutInterval: 0.4)
            let (_, response) = try await transport.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw MacError.invalidResponse }
            let elapsed = start.duration(to: .now).components
            return Int(elapsed.seconds * 1_000 + elapsed.attoseconds / 1_000_000_000_000_000)
        }
    ) {
        self.probe = probe
        self.makeTransport = makeTransport
        let monitor = monitorNetwork ? NWPathMonitor() : nil
        self.monitor = monitor
        if let monitor {
            let (updates, continuation) = AsyncStream.makeStream(of: Void.self)
            pathUpdates = continuation
            monitor.pathUpdateHandler = { _ in continuation.yield(()) }
            Task { [weak self] in
                var iterator = updates.makeAsyncIterator()
                // NWPathMonitor delivers its current path before any changes.
                _ = await iterator.next()
                while await iterator.next() != nil { await self?.networkPathChanged() }
            }
            monitor.start(queue: DispatchQueue(label: "moshi.direct.path"))
        } else {
            pathUpdates = nil
        }
    }

    deinit {
        monitor?.cancel()
        pathUpdates?.finish()
        probing?.cancel()
        activeDirect?.transport.closeAll()
        for observer in routeObservers.values { observer.finish() }
    }

    func updateCandidates(_ endpoints: [DirectEndpoint]) {
        if endpoints == candidates {
            probeIfNeeded()
            return
        }
        var seen = Set<DirectEndpoint>()
        let valid = endpoints.filter { $0.isValid && seen.insert($0).inserted }
        let changed = seen.count != candidates.count || !candidates.allSatisfy(seen.contains)
        if changed {
            candidates = valid.filter { $0.kind == .lan } + valid.filter { $0.kind == .tailscale }
            if let activeDirect, !seen.contains(activeDirect.endpoint) { setActive(nil) }
            restartProbing()
        } else {
            probeIfNeeded()
        }
    }

    func setPreferredRoute(_ route: PreferredConnectionRoute) {
        guard preferredRoute != route else { return }
        preferredRoute = route
        if route == .relay {
            stopProbing()
            retryAfter = nil
            setActive(nil)
            return
        }
        if !candidates.isEmpty {
            restartProbing()
        }
    }

    func networkPathChanged() {
        setActive(nil)
        restartProbing()
    }

    func probeNow() {
        guard preferredRoute != .relay else { return }
        // Foreground recovery and the manual check can overlap. Only a new
        // candidate set or a changed network path invalidates an in-flight race.
        guard probing == nil else { return }
        restartProbing()
    }

    private func restartProbing() {
        retryAfter = nil
        startProbing()
    }

    func activeDirectTransport() -> (DirectEndpoint, PinnedHTTPTransport)? {
        guard preferredRoute != .relay else { return nil }
        // Conditional snapshots can keep returning 304 after a failed probe.
        // Traffic on Relay gives the cached candidates another chance after cooldown.
        probeIfNeeded()
        return activeDirect.map { ($0.endpoint, $0.transport) }
    }

    func demoteDirect(endpoint: URL, transport: PinnedHTTPTransport) {
        // A request from a retired route may finish after a new probe wins.
        guard let activeDirect, activeDirect.endpoint.url == endpoint,
              activeDirect.transport.pool === transport.pool else { return }
        stopProbing()
        retryAfter = .now.advanced(by: Self.cooldown)
        setActive(nil)
    }

    func routeStatusUpdates() -> AsyncStream<TransportRouteStatus> {
        let id = UUID()
        let (stream, observer) = AsyncStream.makeStream(
            of: TransportRouteStatus.self, bufferingPolicy: .bufferingNewest(1)
        )
        routeObservers[id] = observer
        observer.onTermination = { [weak self] _ in Task { await self?.removeRouteObserver(id) } }
        observer.yield(routeStatus)
        return stream
    }

    private func removeRouteObserver(_ id: UUID) { routeObservers[id] = nil }

    private func setActive(_ route: DirectRoute?) {
        if let route, let previous = activeDirect, previous.endpoint == route.endpoint {
            route.transport.closeAll()
            activeDirect = DirectRoute(endpoint: route.endpoint, transport: previous.transport, latencyMs: route.latencyMs)
        } else {
            activeDirect?.transport.closeAll()
            activeDirect = route
        }
        let next = route.map {
            TransportRouteStatus(kind: $0.endpoint.kind == .lan ? .lan : .tailscale, latencyMs: $0.latencyMs)
        } ?? TransportRouteStatus(kind: .relay)
        guard next != routeStatus else { return }
        routeStatus = next
        for observer in routeObservers.values { observer.yield(next) }
    }

    private func stopProbing() {
        probeGeneration &+= 1
        probing?.cancel()
        probing = nil
    }

    private func probeIfNeeded() {
        if preferredRoute != .relay, !candidates.isEmpty, activeDirect == nil, probing == nil,
           retryAfter.map({ $0 <= .now }) ?? true {
            startProbing()
        }
    }

    private func startProbing() {
        stopProbing()
        guard preferredRoute != .relay, !candidates.isEmpty else { return }
        let generation = probeGeneration
        let preference = preferredRoute
        probing = Task { [weak self, candidates, makeTransport, probe] in
            let winner = await Self.probeCandidates(candidates, preferredRoute: preference,
                                                    makeTransport: makeTransport, probe: probe)
            guard let self else {
                winner?.transport.closeAll()
                return
            }
            await self.finishProbing(winner, generation: generation)
        }
    }

    private func finishProbing(_ winner: DirectRoute?, generation: Int) {
        guard probeGeneration == generation, preferredRoute != .relay else {
            winner?.transport.closeAll()
            return
        }
        probing = nil
        retryAfter = winner == nil ? .now.advanced(by: Self.cooldown) : nil
        setActive(winner)
    }

    private static func probeCandidates(
        _ candidates: [DirectEndpoint], preferredRoute: PreferredConnectionRoute,
        makeTransport: @Sendable @escaping (DirectEndpoint) -> PinnedHTTPTransport,
        probe: @escaping Probe
    ) async -> DirectRoute? {
        guard preferredRoute != .relay else { return nil }
        return await withTaskGroup(of: DirectRoute?.self) { group in
            for endpoint in candidates {
                group.addTask {
                    var transport = makeTransport(endpoint)
                    transport.pool = PinnedConnectionPool()
                    transport.isDirectCandidate = true
                    do {
                        let latency = try await probe(endpoint, transport)
                        return DirectRoute(endpoint: endpoint, transport: transport, latencyMs: latency)
                    } catch {
                        transport.closeAll()
                        return nil
                    }
                }
            }
            var fastestLAN: DirectRoute?
            var fastestTailscale: DirectRoute?
            for await result in group {
                guard let result else { continue }
                if result.endpoint.kind == .lan {
                    fastestLAN = faster(fastestLAN, result)
                } else {
                    fastestTailscale = faster(fastestTailscale, result)
                }
            }
            switch preferredRoute {
            case .lan:
                if let fastestLAN {
                    fastestTailscale?.transport.closeAll()
                    return fastestLAN
                }
                return fastestTailscale
            case .tailscale:
                if let fastestTailscale {
                    fastestLAN?.transport.closeAll()
                    return fastestTailscale
                }
                return fastestLAN
            case .auto:
                if let fastestLAN, fastestTailscale.map({ fastestLAN.latencyMs - $0.latencyMs <= 15 }) ?? true {
                    fastestTailscale?.transport.closeAll()
                    return fastestLAN
                }
                fastestLAN?.transport.closeAll()
                return fastestTailscale
            case .relay:
                fastestLAN?.transport.closeAll()
                fastestTailscale?.transport.closeAll()
                return nil
            }
        }
    }

    private static func faster(_ previous: DirectRoute?, _ result: DirectRoute) -> DirectRoute {
        if let previous, previous.latencyMs <= result.latencyMs {
            result.transport.closeAll()
            return previous
        }
        previous?.transport.closeAll()
        return result
    }
}
