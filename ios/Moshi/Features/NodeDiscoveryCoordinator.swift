import Foundation
import Observation
import UIKit
import MoshiCore

/// Coordinates real-time Relay Space host discovery (`/ws/v2/client/events` + `GET /api/v2/hosts`),
/// automatic `SignedDeviceRoster` synchronization, one-tap Mac-to-Space enrollment, and verified
/// node switching / offline-Mac failover across the iOS app.
@Observable @MainActor final class NodeDiscoveryCoordinator {
    static let shared = NodeDiscoveryCoordinator()

    private(set) var catalog: NodeCatalog?
    private(set) var discovery = SpaceDiscoverySnapshot()
    private(set) var macSpaceStatus: MacUplinkSpaceStatus?
    private(set) var switchingNodeID: String?
    private(set) var joiningMacSpace = false
    private(set) var isUnpairing = false
    private(set) var lastSwitchError: String?
    private(set) var autoSwitchedNotice: String?

    @ObservationIgnored private var startupRestored = false
    @ObservationIgnored private var autoFailoverAttemptedGeneration: UUID?
    @ObservationIgnored private var macSpaceCheckedGeneration: UUID?
    @ObservationIgnored private var activeRosterSyncTask: Task<Void, Never>?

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

    /// Look up a discovered Space node corresponding to a Mac-proxied `Host` (by `uplinkHostID`).
    func directUplinkNode(for host: Host) -> PairedNode? {
        guard let uplinkID = host.uplinkHostID, !uplinkID.isEmpty else { return nil }
        return catalog?.node(forUplinkHostID: uplinkID)
    }

    func isNodeActive(_ node: PairedNode, in store: WorkspaceStore) -> Bool {
        guard store.isRemote, let client = store.macClient else { return false }
        switch node.endpoint {
        case .mac:
            return !client.isUplink
        case .uplink(let hostID, _):
            guard client.isUplink else { return false }
            return client.credentials.deviceID.hasPrefix("\(node.id)/")
                || (catalog?.activeNodeID == node.id && client.credentials.deviceID.contains("/\(hostID)/"))
        }
    }

    func isNodeOnline(_ node: PairedNode, in store: WorkspaceStore) -> Bool? {
        switch node.endpoint {
        case .mac:
            if store.isRemote && !store.isUplink {
                if store.connectionError != nil { return false }
                if store.lastSyncedAt != nil { return true }
            }
            return nil
        case .uplink(let hostID, _):
            return discovery.discoveredHost(for: hostID)?.online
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
        lastSwitchError = nil
    }

    func dismissAutoSwitchedNotice() {
        autoSwitchedNotice = nil
    }

    func reloadCatalog() async {
        do {
            catalog = try await NodeCatalogStore.shared.load()
        } catch {
            // Preserve previous catalog if Keychain is momentarily locked.
        }
    }

    func applyPreferredRoute(for nodeID: String?, in store: WorkspaceStore) async {
        let generation = store.connectionGeneration
        // connect(to:) schedules the legacy global preference on the main actor.
        // Let that write run first, then apply the selected node's override.
        await Task.yield()
        guard generation == store.connectionGeneration else { return }
        let path = store.preferences.resolvedConnectionPath(forNodeID: nodeID)
        let preferred = PreferredConnectionRoute(preferenceString: path)
        await store.macClient?.setPreferredRoute(preferred)
    }

    private func switchWorkspace(to client: MacClient, in store: WorkspaceStore) async throws {
        // Routes can be edited for inactive nodes. Carry the entire live map
        // across a switch so an old cache cannot undo a reset to Auto.
        let paths = store.preferences.preferredConnectionPathsByNodeID
        try await store.connect(to: client)
        store.preferences.preferredConnectionPathsByNodeID = paths
    }

    /// Called once when the app enters foreground to restore the catalog, query live relay presence,
    /// and apply `NodeSelectionPolicy.selectForStartup(onlineIDs:)` so an offline Mac never blocks access.
    func restoreOnStartup(store: WorkspaceStore) async {
        let generation = store.connectionGeneration
        await reloadCatalog()
        guard !Task.isCancelled, generation == store.connectionGeneration, let currentCatalog = catalog else { return }
        let shouldRestore = !startupRestored
        // A warm resume must never reselect (or persist) a different active node.
        if !shouldRestore {
            if let account = currentCatalog.account, !discovery.connected,
               let hosts = try? await NodeCatalogStore.shared.fetchLiveHosts(),
               !Task.isCancelled, store.connectionGeneration == generation, account == catalog?.account, !discovery.connected {
                discovery.apply(.hostsSnapshot(hosts, snapshotSeq: 0))
            }
            return
        }

        if currentCatalog.account != nil {
            let macReachable = store.isRemote && !store.isUplink && store.connectionError == nil && store.lastSyncedAt != nil
            if let (selected, hosts) = try? await NodeCatalogStore.shared.discoverAndSelectForStartup(macOnline: macReachable) {
                guard !Task.isCancelled, generation == store.connectionGeneration, catalog?.account == selected.account else { return }
                catalog = selected
                if !discovery.connected { discovery.apply(.hostsSnapshot(hosts, snapshotSeq: 0)) }
                if let target = selected.activeNode {
                    await applyStartupTarget(target, from: selected, store: store)
                }
            } else if !Task.isCancelled, generation == store.connectionGeneration, let active = currentCatalog.activeNode {
                await applyStartupTarget(active, from: currentCatalog, store: store)
            }
            triggerSilentRosterRefresh()
        } else if let active = currentCatalog.activeNode {
            await applyStartupTarget(active, from: currentCatalog, store: store)
        }
        if !Task.isCancelled { startupRestored = true }
    }

    private func applyStartupTarget(_ target: PairedNode, from catalog: NodeCatalog, store: WorkspaceStore) async {
        if !isNodeActive(target, in: store) {
            if case .mac = target.endpoint, store.isRemote { return }
            guard let client = try? catalog.makeClient(for: target.id) else { return }
            // On first launch restore the selected workspace's own saved routes.
            try? await store.connect(to: client)
        }
        await applyPreferredRoute(for: target.id, in: store)
    }

    /// Maintains the live `/ws/v2/client/events` discovery loop while the app is active.
    /// Automatically pulls updated `SignedDeviceRoster` whenever the relay pushes `roster_updated`.
    func runDiscoveryLoop(store: WorkspaceStore) async {
        guard let account = catalog?.account else {
            discovery = SpaceDiscoverySnapshot()
            return
        }
        defer { if catalog?.account == account { discovery.connected = false } }
        var backoff = 1
        while !Task.isCancelled {
            guard let currentAccount = catalog?.account, currentAccount == account else { return }
            do {
                let stream = try await UplinkSpaceEventsClient.openEventStream(for: currentAccount)
                backoff = 1
                discovery.connected = true
                discovery.lastError = nil
                for try await event in stream {
                    guard !Task.isCancelled else { return }
                    discovery.apply(event)
                    if case .rosterUpdated = event {
                        await refreshRosterQuietly(store: store)
                    }
                    if store.isRemote, !store.isUplink, store.connectionError != nil {
                        await evaluateOfflineMacFailover(store: store)
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                discovery.connected = false
                discovery.lastError = error.localizedDescription
            }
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
        guard !joiningMacSpace, !isUnpairing, let client = store.macClient, !client.isUplink else { return }
        joiningMacSpace = true
        lastSwitchError = nil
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
            catalog = updated
            if let hosts = try? await NodeCatalogStore.shared.fetchLiveHosts() {
                discovery.apply(.hostsSnapshot(hosts, snapshotSeq: 0))
            }
            await syncPushTokenIfAvailable()
        } catch {
            lastSwitchError = error.localizedDescription
        }
    }

    func refreshRosterAndPresence(store: WorkspaceStore) async {
        lastSwitchError = nil
        do {
            let updated = try await NodeCatalogStore.shared.refreshRoster()
            catalog = updated
            if let hosts = try? await NodeCatalogStore.shared.fetchLiveHosts() {
                discovery.apply(.hostsSnapshot(hosts, snapshotSeq: 0))
            }
            await reconcileActiveUplinkClient(updated: updated, store: store)
        } catch {
            lastSwitchError = error.localizedDescription
        }
    }

    private func triggerSilentRosterRefresh() {
        activeRosterSyncTask?.cancel()
        activeRosterSyncTask = Task { [weak self] in
            guard let self else { return }
            if let updated = try? await NodeCatalogStore.shared.refreshRoster() {
                self.catalog = updated
            }
        }
    }

    private func refreshRosterQuietly(store: WorkspaceStore) async {
        if let updated = try? await NodeCatalogStore.shared.refreshRoster() {
            catalog = updated
            await reconcileActiveUplinkClient(updated: updated, store: store)
        }
    }

    private func reconcileActiveUplinkClient(updated: NodeCatalog, store: WorkspaceStore) async {
        guard !isUnpairing, store.macClient?.isUplink == true else { return }
        if let active = updated.activeNode, let nextClient = try? updated.makeClient(for: active.id) {
            if store.macClient?.credentials.fingerprint != nextClient.credentials.fingerprint ||
                store.macClient?.credentials.deviceID != nextClient.credentials.deviceID {
                try? await switchWorkspace(to: nextClient, in: store)
                Task {
                    guard store.macClient === nextClient else { return }
                    await applyPreferredRoute(for: active.id, in: store)
                    await store.refreshRemote()
                }
            }
        } else {
            store.detach()
        }
    }

    /// Switches to a node after probing reachability (`verifyFirst`) so a dead or Core-disabled host
    /// never wipes the currently displayed workspace.
    @discardableResult
    func switchToNode(
        _ node: PairedNode,
        store: WorkspaceStore,
        verifyFirst: Bool = true,
        notice: String? = nil
    ) async -> Bool {
        guard switchingNodeID == nil, !isUnpairing else { return false }
        switchingNodeID = node.id
        lastSwitchError = nil
        defer { switchingNodeID = nil }
        do {
            let current = try await NodeCatalogStore.shared.load()
            let candidate = try current.makeClient(for: node.id)
            if verifyFirst {
                let path = store.preferences.resolvedConnectionPath(forNodeID: node.id)
                let preferred = PreferredConnectionRoute(preferenceString: path)
                await candidate.setPreferredRoute(preferred)
                _ = try await candidate.snapshot()
            }
            let activated = try await NodeCatalogStore.shared.activate(node.id)
            catalog = activated
            try await switchWorkspace(to: candidate, in: store)
            await applyPreferredRoute(for: node.id, in: store)
            await store.refreshRemote()
            autoSwitchedNotice = notice
            return true
        } catch {
            let diagnosis = ConnectionDiagnosis.explain(
                error,
                language: EloL10n.currentLanguage,
                isUplink: { if case .uplink = node.endpoint { return true }; return false }(),
                targetName: node.name
            )
            lastSwitchError = "\(node.name)：\(diagnosis.cause) \(diagnosis.check)"
            return false
        }
    }

    /// Mac credentials are independent of the single Space enrollment shared by all uplinks.
    func unpairNode(_ node: PairedNode, store: WorkspaceStore) async throws {
        guard !isUnpairing, !joiningMacSpace, switchingNodeID == nil else {
            throw MacError.server(EloL10n.t("A connection change is in progress.", zh: "正在更改连接，请稍后重试。"))
        }
        isUnpairing = true
        defer { isUnpairing = false }
        lastSwitchError = nil

        // The pairing may have changed while the confirmation was on screen.
        let current = try await NodeCatalogStore.shared.load()
        guard current.nodes.contains(node) else {
            catalog = current
            throw UplinkSpaceError.unknownNode
        }

        let next: PairedNode?
        switch node.endpoint {
        case .mac:
            // disconnect() deliberately skips legacy credentials on an uplink client.
            if store.isUplink { try await MacCredentials.shared.remove() }
            try await store.disconnect()
            macSpaceStatus = nil
            await reloadCatalog()
            next = NodeSelectionPolicy.select(
                nodes: uplinkNodes,
                activeNodeID: catalog?.activeNodeID,
                onlineIDs: Set(onlineCoreReadyUplinkNodes.map(\.id))
            )
        case .uplink:
            guard current.account == catalog?.account else {
                catalog = current
                throw UplinkSpaceError.differentSpace
            }
            do {
                catalog = try await NodeCatalogStore.shared.removeSpace(unregisterPushWith: UplinkPushClient())
            } catch is URLError, UplinkSpaceError.http {
                // Only fall back locally for the same enrollment after a relay failure.
                try Task.checkCancellation()
                let latest = try await NodeCatalogStore.shared.load()
                guard latest.account == current.account else {
                    catalog = latest
                    throw UplinkSpaceError.differentSpace
                }
                catalog = try await NodeCatalogStore.shared.removeSpace()
            }
            discovery = SpaceDiscoverySnapshot()
            await reloadCatalog()
            next = catalog?.macNode
            if next == nil { store.detach() }
        }

        autoSwitchedNotice = nil
        guard let next, var selected = catalog else { return }
        if !isNodeActive(next, in: store) {
            if selected.activeNodeID != next.id {
                selected = try await NodeCatalogStore.shared.activate(next.id)
                catalog = selected
            }
            try await switchWorkspace(to: selected.makeClient(for: next.id), in: store)
        }
        await applyPreferredRoute(for: next.id, in: store)
        await store.refreshRemote()
    }

    /// When the active Mac Hub loses connectivity (VPN drop or Mac offline), automatically probe
    /// online Core-ready discovered Space hosts and switch seamlessly if one answers cleanly.
    func evaluateOfflineMacFailover(store: WorkspaceStore) async {
        guard store.isRemote, !store.isUplink, store.connectionError != nil else { return }
        let generation = store.connectionGeneration
        guard autoFailoverAttemptedGeneration != generation else { return }
        let candidates = onlineCoreReadyUplinkNodes
        guard !candidates.isEmpty else { return }
        autoFailoverAttemptedGeneration = generation
        for candidate in candidates {
            guard store.connectionGeneration == generation, !store.isUplink, store.connectionError != nil else { return }
            let switched = await switchToNode(
                candidate,
                store: store,
                verifyFirst: true,
                notice: EloL10n.t(
                    "Mac is offline — automatically connected to \(candidate.name) via relay.",
                    zh: "Mac 当前离线，已通过中继自动直连 \(candidate.name)。"
                )
            )
            if switched { return }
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
