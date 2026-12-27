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
    @ObservationIgnored private var autoFailoverInFlight = false
    @ObservationIgnored private var lastAutoFailoverFailureGeneration: UUID?
    @ObservationIgnored private var lastAutoFailoverFailureAt: Date?
    @ObservationIgnored private var attemptedFailoverCandidateIDs: Set<String> = []
    @ObservationIgnored private var activeAutomaticProbeCancel: (() -> Void)?
    @ObservationIgnored private var manualNavigationRevision: UInt64 = 0
    @ObservationIgnored private var macSpaceCheckedGeneration: UUID?
    @ObservationIgnored private var activeRosterSyncTask: Task<Void, Never>?

    private static let autoFailoverCooldown: TimeInterval = 30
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

    func activeNode(in store: WorkspaceStore) -> PairedNode? {
        if let nodes = catalog?.nodes, let active = nodes.first(where: { isNodeActive($0, in: store) }) {
            return active
        }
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
        let active = isNodeActive(node, in: store)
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
                  self.isNodeActive(node, in: store),
                  store.preferences.resolvedConnectionPath(forNodeID: node.id) == next else { return }
            await store.macClient?.setPreferredRoute(PreferredConnectionRoute(preferenceString: next))
        }
    }

    /// Resets auto-failover cooldown and cancels any stale automatic probe once the Mac recovers.
    func noteMacHealthy(for generation: UUID) {
        activeAutomaticProbeCancel?()
        if lastAutoFailoverFailureGeneration == generation || lastAutoFailoverFailureAt != nil || !attemptedFailoverCandidateIDs.isEmpty {
            lastAutoFailoverFailureGeneration = nil
            lastAutoFailoverFailureAt = nil
            attemptedFailoverCandidateIDs.removeAll()
        }
    }

    func applyPreferredRoute(for nodeID: String?, in store: WorkspaceStore) async {
        let generation = store.connectionGeneration
        // connect(to:) schedules the restored preference on the main actor.
        // Let that write run first, then apply the selected node's effective route.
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
    /// and apply `NodeSelectionPolicy.selectForStartup(onlineIDs:)` without preempting a healthy Mac.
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

        if let account = currentCatalog.account {
            // Fetch live presence without persisting a selection first so a cold-launch Mac sync
            // gets a bounded opportunity to complete before we declare it offline.
            let fetchedHosts = try? await NodeCatalogStore.shared.fetchLiveHosts()
            guard !Task.isCancelled, generation == store.connectionGeneration, catalog?.account == account else { return }
            if let fetchedHosts, !discovery.connected {
                discovery.apply(.hostsSnapshot(fetchedHosts, snapshotSeq: 0))
            }

            let selectedIsMac: Bool = {
                if case .mac = currentCatalog.activeNode?.endpoint { return true }
                return false
            }()
            if selectedIsMac, store.isRemote, !store.isUplink, store.lastSyncedAt == nil, store.connectionError == nil {
                let deadline = Date().addingTimeInterval(Self.startupMacGraceWindow)
                while !Task.isCancelled,
                      store.connectionGeneration == generation,
                      store.isRemote, !store.isUplink,
                      store.lastSyncedAt == nil,
                      store.connectionError == nil,
                      Date() < deadline {
                    try? await Task.sleep(for: .milliseconds(100))
                }
                guard !Task.isCancelled, generation == store.connectionGeneration, catalog?.account == account else { return }
            }

            if let fetchedHosts {
                var onlineIDs = Set(fetchedHosts.filter(\.isCoreReadyOnline).map { "uplink/\(account.spaceID)/\($0.hostID)" })
                let macConfirmedOnline = store.isRemote && !store.isUplink && store.connectionError == nil && store.lastSyncedAt != nil
                let macStillHealthyOrPending = selectedIsMac && store.isRemote && !store.isUplink && store.connectionError == nil
                if (macConfirmedOnline || macStillHealthyOrPending), let macNode = currentCatalog.macNode {
                    onlineIDs.insert(macNode.id)
                }
                if let selected = try? await NodeCatalogStore.shared.selectForStartup(onlineIDs: onlineIDs) {
                    guard !Task.isCancelled, generation == store.connectionGeneration, catalog?.account == selected.account else { return }
                    if case .uplink = selected.activeNode?.endpoint,
                       store.isRemote, !store.isUplink, store.lastSyncedAt != nil, store.connectionError == nil,
                       let macNode = selected.macNode {
                        catalog = (try? await NodeCatalogStore.shared.activate(macNode.id)) ?? selected
                        await applyPreferredRoute(for: macNode.id, in: store)
                    } else {
                        catalog = selected
                        if let target = selected.activeNode {
                            await applyStartupTarget(target, from: selected, store: store)
                        }
                    }
                } else if let active = currentCatalog.activeNode {
                    await applyStartupTarget(active, from: currentCatalog, store: store)
                }
            } else if let active = currentCatalog.activeNode {
                await applyStartupTarget(active, from: currentCatalog, store: store)
            }
            triggerSilentRosterRefresh(for: account, store: store)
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
                await reconcileActiveUplinkClient(updated: updated, store: store)
                return
            } catch is CancellationError, UplinkSpaceError.differentSpace {
                return
            } catch {
                // Retry transient relay/network failures with bounded backoff.
            }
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

    /// Serializes push-notification node navigation through the coordinator so it supersedes
    /// any in-flight automatic failover probe and preserves per-node route preferences.
    func activateFromNotification(nodeID: String, store: WorkspaceStore) async {
        manualNavigationRevision &+= 1
        activeAutomaticProbeCancel?()
        for _ in 0..<25 where switchingNodeID != nil && !isUnpairing {
            try? await Task.sleep(for: .milliseconds(20))
        }
        guard !Task.isCancelled, !isUnpairing else { return }
        await reloadCatalog()
        guard let node = catalog?.nodes.first(where: { $0.id == nodeID }) else { return }
        if isNodeActive(node, in: store) {
            await store.refreshRemote()
            return
        }
        _ = await switchToNode(node, store: store, verifyFirst: false)
    }

    /// Switches to a node after probing reachability (`verifyFirst`) so a dead or Core-disabled host
    /// never wipes the currently displayed workspace.
    @discardableResult
    func switchToNode(
        _ node: PairedNode,
        store: WorkspaceStore,
        verifyFirst: Bool = true,
        notice: String? = nil,
        requireMacOffline: Bool = false,
        expectedNavigationRevision: UInt64? = nil
    ) async -> Bool {
        if !requireMacOffline {
            manualNavigationRevision &+= 1
            activeAutomaticProbeCancel?()
        }
        guard switchingNodeID == nil, !isUnpairing else { return false }
        let sourceGeneration = store.connectionGeneration
        let sourceClient = store.macClient
        let navRevision = expectedNavigationRevision ?? manualNavigationRevision
        switchingNodeID = node.id
        if !requireMacOffline { lastSwitchError = nil }
        defer {
            activeAutomaticProbeCancel = nil
            switchingNodeID = nil
        }

        func stillValidBeforeCommit() -> Bool {
            guard !Task.isCancelled,
                  !isUnpairing,
                  store.connectionGeneration == sourceGeneration,
                  store.macClient === sourceClient,
                  manualNavigationRevision == navRevision else { return false }
            if requireMacOffline {
                guard store.isRemote, !store.isUplink, store.connectionError != nil else { return false }
            }
            return true
        }

        do {
            let current = try await NodeCatalogStore.shared.load()
            guard stillValidBeforeCommit() else { return false }
            let candidate = try current.makeClient(for: node.id)
            if verifyFirst {
                let path = store.preferences.resolvedConnectionPath(forNodeID: node.id)
                let preferred = PreferredConnectionRoute(preferenceString: path)
                await candidate.setPreferredRoute(preferred)
                if requireMacOffline {
                    let probeTask = Task { _ = try await candidate.snapshot() }
                    activeAutomaticProbeCancel = { probeTask.cancel() }
                    defer { activeAutomaticProbeCancel = nil }
                    try await probeTask.value
                } else {
                    _ = try await candidate.snapshot()
                }
            }
            guard stillValidBeforeCommit() else { return false }
            let activated = try await NodeCatalogStore.shared.activate(node.id)
            guard stillValidBeforeCommit() else { return false }
            catalog = activated
            try await switchWorkspace(to: candidate, in: store)
            await applyPreferredRoute(for: node.id, in: store)
            await store.refreshRemote()
            autoSwitchedNotice = notice
            return true
        } catch is CancellationError {
            return false
        } catch {
            if requireMacOffline, !stillValidBeforeCommit() { return false }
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
    func unpairNode(_ node: PairedNode, store: WorkspaceStore, requireSingleUplink: Bool = false) async throws {
        guard !isUnpairing, !joiningMacSpace, switchingNodeID == nil else {
            throw MacError.server(EloL10n.t("A connection change is in progress.", zh: "正在更改连接，请稍后重试。"))
        }
        manualNavigationRevision &+= 1
        activeAutomaticProbeCancel?()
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
            let wasActive = isNodeActive(node, in: store)
            if !wasActive {
                // Keep any active Linux Uplink workspace attached when removing an inactive Mac pairing.
                try await MacCredentials.shared.remove()
                macSpaceStatus = nil
                await reloadCatalog()
                return
            }
            try await store.disconnect()
            macSpaceStatus = nil
            await reloadCatalog()
            next = NodeSelectionPolicy.select(
                nodes: uplinkNodes,
                activeNodeID: catalog?.activeNodeID,
                onlineIDs: Set(onlineCoreReadyUplinkNodes.map(\.id))
            )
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
            let wasActive = store.isUplink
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
            guard wasActive else { return }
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
        guard !autoFailoverInFlight, switchingNodeID == nil, !isUnpairing else { return }
        let generation = store.connectionGeneration
        if lastAutoFailoverFailureGeneration != generation {
            lastAutoFailoverFailureGeneration = nil
            lastAutoFailoverFailureAt = nil
            attemptedFailoverCandidateIDs.removeAll()
        }
        if let failedAt = lastAutoFailoverFailureAt,
           Date().timeIntervalSince(failedAt) >= Self.autoFailoverCooldown {
            lastAutoFailoverFailureAt = nil
            attemptedFailoverCandidateIDs.removeAll()
        }
        let candidates = onlineCoreReadyUplinkNodes.filter { !attemptedFailoverCandidateIDs.contains($0.id) }
        guard !candidates.isEmpty else { return }

        autoFailoverInFlight = true
        defer { autoFailoverInFlight = false }
        let navRevision = manualNavigationRevision

        for candidate in candidates {
            guard !Task.isCancelled,
                  store.connectionGeneration == generation,
                  !store.isUplink,
                  store.connectionError != nil,
                  manualNavigationRevision == navRevision else { return }
            attemptedFailoverCandidateIDs.insert(candidate.id)
            let switched = await switchToNode(
                candidate,
                store: store,
                verifyFirst: true,
                notice: EloL10n.t(
                    "Mac is offline — automatically connected to \(candidate.name) via relay.",
                    zh: "Mac 当前离线，已通过中继自动直连 \(candidate.name)。"
                ),
                requireMacOffline: true,
                expectedNavigationRevision: navRevision
            )
            if switched {
                lastAutoFailoverFailureGeneration = nil
                lastAutoFailoverFailureAt = nil
                attemptedFailoverCandidateIDs.removeAll()
                return
            }
        }
        if store.connectionGeneration == generation, !store.isUplink, store.connectionError != nil {
            lastAutoFailoverFailureGeneration = generation
            lastAutoFailoverFailureAt = Date()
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
