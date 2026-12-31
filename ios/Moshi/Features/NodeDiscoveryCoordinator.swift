import Foundation
import Observation
import UIKit
import MoshiCore

/// Coordinates real-time Relay Space host discovery (`/ws/v2/client/events` + `GET /api/v2/hosts`),
/// automatic `SignedDeviceRoster` synchronization, one-tap Mac-to-Space enrollment, and verified
/// automatic federation across all authorized Core hosts.
@Observable @MainActor final class NodeDiscoveryCoordinator {
    static let shared = NodeDiscoveryCoordinator()

    private(set) var catalog: NodeCatalog?
    private(set) var discovery = SpaceDiscoverySnapshot()
    private(set) var macSpaceStatus: MacUplinkSpaceStatus?
    private(set) var joiningMacSpace = false
    private(set) var isUnpairing = false
    private(set) var lastDiscoveryError: String?
    @ObservationIgnored private var graceTask: Task<Void, Never>?
    @ObservationIgnored private var presenceTask: Task<Void, Never>?
    @ObservationIgnored private var graceGeneration: UUID?
    private var graceExpired = false
    @ObservationIgnored private var macSpaceCheckedGeneration: UUID?
    @ObservationIgnored private var activeRosterSyncTask: Task<Void, Never>?

    private static let startupMacGraceWindow: TimeInterval = 3.0

    var hasSpaceAccount: Bool { catalog?.account != nil }
    var spaceAccountKey: String {
        guard let account = catalog?.account else { return "none" }
        return "\(account.spaceID)|\(account.clientID)|\(account.relayURL.absoluteString)"
    }

    var allNodes: [PairedNode] { catalog?.nodes ?? [] }
    var uplinkNodes: [PairedNode] { catalog?.uplinkNodes ?? [] }

    /// Live discovery state for a given Space node.
    func discoveredHost(for node: PairedNode) -> RelayDiscoveredHost? {
        guard case .uplink(let hostID, _) = node.endpoint else { return nil }
        return discovery.discoveredHost(for: hostID)
    }

    func friendlyName(_ node: PairedNode, store: WorkspaceStore) -> String {
        guard let uid = node.uplinkHostID else { return store.primaryMacClient == nil ? node.name : store.macName }
        let host = store.hosts.first { $0.uplinkHostID == uid }
        return node.friendlyName(discovered: discoveredHost(for: node), cached: host?.name)
    }

    func isNodeActive(_ node: PairedNode, in store: WorkspaceStore) -> Bool {
        if let uid = node.uplinkHostID { return store.federation.verdict(for: uid) == .connected }
        return !store.isFederated && store.primaryMacClient?.pairedNodeID == node.id
    }

    func isNodeOnline(_ node: PairedNode, in store: WorkspaceStore) -> Bool? {
        if let uid = node.uplinkHostID {
            switch store.federation.verdict(for: uid) {
            case .connected, .macHubManaged: return true
            case .connecting: return nil
            case .coreUnavailable: return discovery.discoveredHost(for: uid)?.online
            case .phoneOffline, .relayUnreachable, .hostOffline, .credentialRefused: return false
            }
        }
        if store.isFederated || store.connectionError != nil { return false }
        return store.primaryLastSyncedAt == nil ? nil : true
    }

    func status(_ node: PairedNode, store: WorkspaceStore, lang: ResolvedAppLanguage) -> String {
        guard let uid = node.uplinkHostID else {
            guard let online = isNodeOnline(node, in: store) else { return lang.t("Connecting", zh: "连接中") }
            guard online else { return lang.t("Intermittent device · Offline", zh: "常离线设备 · 当前离线") }
            let route = store.activeRoute
            return TransportRouteStatus(kind: route.kind, latencyMs: route.latencyMs ?? store.primaryLatencyMs).shortLabel(in: lang)
        }
        switch store.federation.verdict(for: uid) {
        case .connected: return lang.t("Direct ready", zh: "直连就绪")
        case .connecting: return lang.t("Connecting", zh: "连接中")
        case .phoneOffline: return lang.t("iPhone offline", zh: "手机离线")
        case .relayUnreachable: return lang.t("Relay unreachable", zh: "中继不可达")
        case .hostOffline: return lang.t("Offline", zh: "离线")
        case .coreUnavailable:
            return discoveredHost(for: node)?.supportsCore == false
                ? lang.t("SSH only (no Core)", zh: "仅 SSH（未装 Core）") : lang.t("Core unavailable", zh: "Core 不可用")
        case .credentialRefused: return lang.t("Authorization failed", zh: "凭证异常")
        case .macHubManaged: return lang.t("Online · Mac Hub", zh: "在线 · Mac 托管")
        }
    }

    var onlineCoreReadyUplinkNodes: [PairedNode] {
        uplinkNodes.filter { node in
            guard case .uplink(let hostID, _) = node.endpoint else { return false }
            return discovery.discoveredHost(for: hostID)?.isCoreReadyOnline == true
        }
    }

    /// True when connected to a Mac Hub whose Space is configured and ready for one-tap joining on this iPhone.
    var canOneTapJoinMacSpace: Bool {
        guard let status = macSpaceStatus, status.configured, status.anchored, status.isPrimaryOwner,
              let spaceId = status.spaceId else { return false }
        return catalog?.account?.spaceID != spaceId
    }

    func clearErrors() {
        lastDiscoveryError = nil
    }

    func reloadCatalog() async {
        do {
            let next = try await NodeCatalogStore.shared.load()
            if next.account != catalog?.account { discovery = .init() }
            catalog = next
        } catch {
            // Preserve previous catalog if Keychain is momentarily locked.
        }
    }

    func activeNode(in store: WorkspaceStore) -> PairedNode? {
        if store.isRemote, let client = store.macClient, !client.isUplink {
            return PairedNode(mac: client.credentials)
        }
        return nil
    }

    func effectiveConnectionPath(for node: PairedNode?, in store: WorkspaceStore) -> String {
        store.preferences.resolvedConnectionPath(forNodeID: node?.id)
    }

    func setConnectionPath(_ path: String, for node: PairedNode?, in store: WorkspaceStore) {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = trimmed.isEmpty ? "Auto" : trimmed
        var prefs = store.preferences
        guard let node else {
            prefs.preferredConnectionPath = next == "Auto" ? nil : next
            store.preferences = prefs
            return
        }
        let active = store.primaryMacClient?.pairedNodeID == node.id
        prefs.setConnectionPath(next, forNodeID: node.id)
        if active {
            prefs.preferredConnectionPath = next == "Auto" ? nil : next
        }
        // Preserve an explicit "Auto" choice when a legacy global path would otherwise shadow it.
        if next == "Auto", prefs.resolvedConnectionPath(forNodeID: node.id) != "Auto" {
            var map = prefs.preferredConnectionPathsByNodeID ?? [:]
            map[node.id] = "Auto"
            prefs.preferredConnectionPathsByNodeID = map
        }
        store.preferences = prefs
        guard active else { return }
        let generation = store.connectionGeneration
        Task { @MainActor in
            guard store.connectionGeneration == generation,
                  store.primaryMacClient?.pairedNodeID == node.id,
                  store.preferences.resolvedConnectionPath(forNodeID: node.id) == next else { return }
            await store.macClient?.setPreferredRoute(PreferredConnectionRoute(preferenceString: next))
        }
    }

    /// Do not await relay HTTP before arming the Mac grace window or starting the push stream.
    func restoreOnStartup(store: WorkspaceStore) async {
        await reloadCatalog()
        guard !Task.isCancelled, let catalog, let account = catalog.account else { return }
        await reconcile(catalog, store: store)
        guard !Task.isCancelled, self.catalog?.account == account else { return }
        presenceTask?.cancel()
        presenceTask = Task { [weak self] in
            guard let hosts = try? await NodeCatalogStore.shared.fetchLiveHosts(), !Task.isCancelled,
                  let self, self.catalog?.account == account, !self.discovery.connected else { return }
            self.discovery.apply(.hostsSnapshot(hosts, snapshotSeq: 0))
            self.discovery.connected = false // HTTP presence alone is not a live stream.
            store.updateFederationPresence(self.discovery)
        }
        triggerSilentRosterRefresh(for: account, store: store)
    }

    private func reconcile(_ updated: NodeCatalog, store: WorkspaceStore) async {
        guard !isUnpairing, updated.account == catalog?.account else { return }
        await store.configureFederation(catalog: updated, discovery: discovery)
        guard !Task.isCancelled, updated.account == catalog?.account else { return }
        let generation = store.connectionGeneration
        if graceGeneration != generation {
            graceGeneration = generation
            graceExpired = false
            graceTask?.cancel()
            graceTask = Task { [weak self, weak store] in
                do { try await Task.sleep(for: .seconds(Self.startupMacGraceWindow)) } catch { return }
                guard let self, let store, store.connectionGeneration == generation else { return }
                self.graceExpired = true
                store.beginFederation()
            }
        } else if graceExpired { store.beginFederation() }
    }

    /// Maintains the live `/ws/v2/client/events` discovery loop while the app is active.
    /// Automatically pulls updated `SignedDeviceRoster` on every connection's initial snapshot
    /// (catching updates missed while disconnected) and whenever the relay pushes `roster_updated`.
    func runDiscoveryLoop(store: WorkspaceStore) async {
        guard let account = catalog?.account else {
            discovery = SpaceDiscoverySnapshot()
            return
        }
        var rosterRetryTask: Task<Void, Never>?
        defer {
            rosterRetryTask?.cancel()
            if catalog?.account == account { discovery.connected = false }
        }
        var backoff = 1
        while !Task.isCancelled {
            guard let currentAccount = catalog?.account, currentAccount == account else { return }
            var syncedRosterForConnection = false
            do {
                let stream = try await UplinkSpaceEventsClient.openEventStream(for: currentAccount)
                backoff = 1
                discovery.connected = true
                discovery.lastError = nil
                for try await event in stream {
                    guard !Task.isCancelled, catalog?.account == account else { return }
                    discovery.apply(event)
                    switch event {
                    case .hostsSnapshot:
                        if !syncedRosterForConnection {
                            syncedRosterForConnection = true
                            rosterRetryTask?.cancel()
                            rosterRetryTask = Task { [weak self] in
                                await self?.refreshRosterWithBackoff(for: currentAccount, store: store)
                            }
                        }
                    case .rosterUpdated:
                        rosterRetryTask?.cancel()
                        rosterRetryTask = Task { [weak self] in
                            await self?.refreshRosterWithBackoff(for: currentAccount, store: store)
                        }
                    default:
                        break
                    }
                    var returned: String?
                    if case let .hostOnline(host, seq) = event, seq == discovery.lastSnapshotSeq { returned = host.hostID }
                    store.updateFederationPresence(discovery, returned: returned)
                }
            } catch is CancellationError {
                return
            } catch {
                discovery.connected = false
                discovery.lastError = error.localizedDescription
                store.updateFederationPresence(discovery)
            }
            rosterRetryTask?.cancel()
            rosterRetryTask = nil
            guard !Task.isCancelled else { return }
            do { try await Task.sleep(for: .seconds(backoff)) } catch { return }
            backoff = min(backoff * 2, 15)
        }
    }

    /// Checks whether the connected Mac Hub belongs to an Uplink Space so iPhone can discover and join it in one tap.
    func refreshMacSpaceStatus(store: WorkspaceStore, force: Bool = false) async {
        guard store.isRemote, !store.isUplink,
              store.capabilities.contains("mobile:uplink-space-status"),
              let client = store.macClient else {
            if !store.isRemote || store.isUplink { macSpaceStatus = nil }
            return
        }
        let generation = store.connectionGeneration
        if !force, macSpaceCheckedGeneration == generation, macSpaceStatus != nil { return }
        do {
            let status = try await client.uplinkSpaceStatus()
            guard store.connectionGeneration == generation else { return }
            macSpaceStatus = status
            macSpaceCheckedGeneration = generation
        } catch {
            // Older Mac builds or transient errors do not block normal usage.
        }
    }

    /// One-tap enrollment into the connected Mac Hub's Relay Space — no second QR scan required.
    func joinMacSpace(store: WorkspaceStore) async {
        guard !joiningMacSpace, !isUnpairing, !store.isFederated, let client = store.macClient, !client.isUplink else { return }
        joiningMacSpace = true
        lastDiscoveryError = nil
        defer { joiningMacSpace = false }
        do {
            let deviceName = UIDevice.current.name
            let pairing = try await client.requestUplinkSpacePairing(deviceName: deviceName)
            let uri = try UplinkPairingURI(pairing.pairingUri)
            _ = try await NodeCatalogStore.shared.enroll(uri, deviceName: deviceName)
            // Trigger Mac to immediately verify the proof and publish the updated signed DeviceRoster.
            _ = try? await client.pollUplinkSpacePairing(sessionID: pairing.sessionId)
            var updated = try await NodeCatalogStore.shared.refreshRoster()
            if updated.uplinkNodes.isEmpty {
                for _ in 0..<4 {
                    try await Task.sleep(for: .milliseconds(700))
                    _ = try? await client.pollUplinkSpacePairing(sessionID: pairing.sessionId)
                    if let refreshed = try? await NodeCatalogStore.shared.refreshRoster() {
                        updated = refreshed
                        if !refreshed.uplinkNodes.isEmpty { break }
                    }
                }
            }
            if catalog?.account != updated.account { discovery = .init() }
            catalog = updated
            if let hosts = try? await NodeCatalogStore.shared.fetchLiveHosts(),
               !discovery.connected, catalog?.account == updated.account {
                discovery.apply(.hostsSnapshot(hosts, snapshotSeq: 0))
                discovery.connected = false
            }
            await reconcile(updated, store: store)
            await syncPushTokenIfAvailable()
        } catch {
            lastDiscoveryError = error.localizedDescription
        }
    }

    func refreshRosterAndPresence(store: WorkspaceStore) async {
        lastDiscoveryError = nil
        do {
            let updated = try await NodeCatalogStore.shared.refreshRoster()
            if catalog?.account != updated.account { discovery = .init() }
            catalog = updated
            if let hosts = try? await NodeCatalogStore.shared.fetchLiveHosts(),
               !discovery.connected, catalog?.account == updated.account {
                discovery.apply(.hostsSnapshot(hosts, snapshotSeq: 0))
                discovery.connected = false
            }
            await reconcile(updated, store: store)
        } catch {
            lastDiscoveryError = error.localizedDescription
        }
    }

    private func triggerSilentRosterRefresh(for account: SpaceAccount, store: WorkspaceStore) {
        activeRosterSyncTask?.cancel()
        activeRosterSyncTask = Task { [weak self] in
            await self?.refreshRosterWithBackoff(for: account, store: store)
        }
    }

    private func refreshRosterWithBackoff(for account: SpaceAccount, store: WorkspaceStore) async {
        let retryDelays = [0, 2, 5, 10]
        for delay in retryDelays {
            if delay > 0 {
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            }
            guard !Task.isCancelled, catalog?.account == account else { return }
            do {
                let updated = try await NodeCatalogStore.shared.refreshRoster()
                guard !Task.isCancelled, catalog?.account == account, updated.account == account else { return }
                catalog = updated
                await reconcile(updated, store: store)
                return
            } catch is CancellationError, UplinkSpaceError.differentSpace {
                return
            } catch {
                // Retry transient relay/network failures with bounded backoff.
            }
        }
    }

    /// A notification invalidates data. It never changes the workspace or persisted node selection.
    func activateFromNotification(nodeID: String, store: WorkspaceStore) async {
        guard !isUnpairing else { return }
        await restoreOnStartup(store: store)
        guard let node = catalog?.nodes.first(where: { $0.id == nodeID }) else { return }
        if let uid = node.uplinkHostID, store.isFederated { store.refreshFederatedHost(uid) }
        else { await store.probePrimaryMac() }
    }

    /// Mac credentials are independent of the single Space enrollment shared by all uplinks.
    func unpairNode(_ node: PairedNode, store: WorkspaceStore, requireSingleUplink: Bool = false) async throws {
        guard !isUnpairing, !joiningMacSpace else {
            throw MacError.server(EloL10n.t("A connection change is in progress.", zh: "正在更改连接，请稍后重试。"))
        }
        isUnpairing = true
        defer { isUnpairing = false }
        lastDiscoveryError = nil

        // The pairing may have changed while the confirmation was on screen.
        let current = try await NodeCatalogStore.shared.load()
        guard current.nodes.contains(node) else {
            catalog = current
            throw UplinkSpaceError.unknownNode
        }

        switch node.endpoint {
        case .mac:
            try await store.disconnect()
            macSpaceStatus = nil
            await reloadCatalog()
            if let catalog, catalog.account != nil {
                await store.configureFederation(catalog: catalog, discovery: discovery)
            }
        case .uplink:
            if requireSingleUplink {
                guard current.uplinkNodes == [node], current.account == catalog?.account else {
                    catalog = current
                    throw UplinkSpaceError.unknownNode
                }
            } else {
                guard current.account == catalog?.account else {
                    catalog = current
                    throw UplinkSpaceError.differentSpace
                }
            }
            do {
                catalog = try await NodeCatalogStore.shared.removeSpace(unregisterPushWith: UplinkPushClient())
            } catch is URLError, UplinkSpaceError.http {
                // Only fall back locally for the same enrollment after a relay failure.
                try Task.checkCancellation()
                let latest = try await NodeCatalogStore.shared.load()
                guard latest.account == current.account,
                      (!requireSingleUplink || latest.uplinkNodes == [node]) else {
                    catalog = latest
                    throw UplinkSpaceError.differentSpace
                }
                catalog = try await NodeCatalogStore.shared.removeSpace()
            }
            discovery = SpaceDiscoverySnapshot()
            await reloadCatalog()
            store.removeFederation()
            await store.probePrimaryMac()
        }
    }

    func syncPushTokenIfAvailable() async {
        guard let token = MoshiNotificationDelegate.token,
              let bundleID = Bundle.main.bundleIdentifier, !bundleID.isEmpty else { return }
        #if DEBUG
        let env: UplinkPushEnvironment = .sandbox
        #else
        let env: UplinkPushEnvironment = .production
        #endif
        try? await NodeCatalogStore.shared.syncPushToken(token, topic: bundleID, environment: env)
    }
}
