import Foundation
import Observation
import OSLog
import SwiftUI
import UIKit
import MoshiCore

/// Owns session work for the lifetime of the cache entry, including when no
/// terminal screen is mounted. There is one foreground session in the switcher.
@MainActor final class WarmSessionPool {
    static let shared = WarmSessionPool(cache: .shared)
    private static let log = Logger(subsystem: "com.misterraindrop.moshi", category: "terminal")

    struct Budget: Equatable {
        let prioritizeForeground: Bool
        let warmTerminals: Int
        let warmAgents: Int

        init(capacity: Int, isUplink: Bool, route: TransportRouteStatus.Kind, constrained: Bool) {
            // A paired Mac can move to LAN even when its credentials include a relay.
            prioritizeForeground = isUplink || route == .relay
            warmTerminals = constrained ? 0 : min(max(0, capacity - 1), prioritizeForeground ? 1 : 3)
            warmAgents = min(1, warmTerminals)
        }
    }

    @MainActor private final class Entry {
        let id: String
        let terminal = LiveTerminalModel()
        let agent = AgentSessionModel()
        var nextSessionID: String?
        var chatVisible = false
        var wasVisited = false
        var pendingMessageID: String?
        var hostID: String?
        var terminalLease: UUID?
        var terminalEnded = false
        var waitForSnapshotAfter: Date?
        var livePollSucceeded = false
        var transportNetworkChange: Int?
        var observedNetworkChange: Int
        var target: TerminalSession?
        var routedClient: MacClient?
        var surface: NativeTerminalSurface?
        var transport: ManagedTransport?
        var terminalTask: Task<Void, Never>?
        var agentTask: Task<Void, Never>?
        var resumeLoad: Task<Void, Never>?
        var previewLoad: Task<Void, Never>?

        init(id: String, observedNetworkChange: Int) {
            self.id = id
            self.observedNetworkChange = observedNetworkChange
        }
    }

    private struct DeviceScope: Hashable {
        let fingerprint: String
        let deviceID: String

        init(_ client: MacClient) {
            fingerprint = client.credentials.fingerprint
            deviceID = client.credentials.deviceID
        }
    }

    private let capacity: Int
    private let cache: SessionInstantCache?
    private let networkChange: () -> Int
    private let constrained: () -> Bool
    private let makeTransport: (MacClient) -> any LiveTerminalTransport
    private var entries: [String: Entry] = [:]
    private var recency: [String] = []
    private var activeEntry: Entry?
    private var activeSessionID: String? { activeEntry?.id }
    private var client: MacClient?
    private var instanceID: String?
    private var scopeGeneration = UUID()
    private weak var store: WorkspaceStore?
    private var isBound = false
    private var observationID = UUID()
    private var lifecycleObservers: [any NSObjectProtocol] = []
    private var suspended = false
    private var underMemoryPressure = false
    private var terminalLeases: [UUID: DeviceScope] = [:]
    private var prewarmIDs: [String] = []
    private var tracksRecentSessions = false
    private var networkChangeTask: Task<Void, Never>?

    init(capacity: Int = 5, cache: SessionInstantCache? = nil, networkChange: @escaping () -> Int = { VoiceNetwork.shared.changes },
         constrained: @escaping () -> Bool = {
             MobileDataSaver.shared.suppressSessionPrewarming || ProcessInfo.processInfo.isLowPowerModeEnabled
         },
         makeTransport: @escaping (MacClient) -> any LiveTerminalTransport = { $0 }) {
        precondition(capacity > 0)
        self.capacity = capacity
        self.cache = cache
        self.networkChange = networkChange
        self.constrained = constrained
        self.makeTransport = makeTransport
    }

    isolated deinit {
        removeAllEntries()
        for observer in lifecycleObservers { NotificationCenter.default.removeObserver(observer) }
    }

    func models(for sessionID: String, client: MacClient?, instanceID: String?)
        -> (terminal: LiveTerminalModel, agent: AgentSessionModel) {
        updateScope(client: client, instanceID: instanceID)
        let entry = entry(for: sessionID)
        return (entry.terminal, entry.agent)
    }

    /// Called once at app startup so the first workspace snapshot can warm before navigation.
    func observeRecentSessions(in store: WorkspaceStore) {
        tracksRecentSessions = true
        bind(to: store)
        synchronize(with: store)
    }

    /// Session IDs must be ordered newest first.
    func prewarm(sessionIDs: [String], store: WorkspaceStore) {
        bind(to: store)
        prewarmIDs = sessionIDs
        synchronize(with: store)
    }

    /// No networking or Ghostty initialization on the destination's synchronous path.
    func peekModels(for sessionID: String, store: WorkspaceStore)
        -> (terminal: LiveTerminalModel, agent: AgentSessionModel) {
        bind(to: store)
        updateScope(client: store.macClient, instanceID: store.remoteInstanceID)
        discardMismatchedTarget(sessionID, in: store)
        // SwiftUI constructs the destination again on unrelated store changes.
        if let activeEntry, activeEntry.id == sessionID { return (activeEntry.terminal, activeEntry.agent) }
        let entry = entry(for: sessionID, preserveForActivation: true)
        return (entry.terminal, entry.agent)
    }

    /// Call on appearance and again after a Mac scope change. Keep the returned
    /// models in the screen and pass its terminal model back on disappearance.
    func activate(sessionID: String, store: WorkspaceStore)
        -> (terminal: LiveTerminalModel, agent: AgentSessionModel) {
        activate(sessionID: sessionID, store: store, nextSessionID: nil)
    }

    func activate(sessionID: String, store: WorkspaceStore, nextSessionID: String?)
        -> (terminal: LiveTerminalModel, agent: AgentSessionModel) {
        bind(to: store)
        updateScope(client: store.macClient, instanceID: store.remoteInstanceID)
        discardMismatchedTarget(sessionID, in: store)
        if let previous = activeEntry, previous.id != sessionID { deactivate(terminal: previous.terminal) }
        let entry = entry(for: sessionID, preserveForActivation: true)
        let entering = entry !== activeEntry
        entry.terminalEnded = false
        entry.nextSessionID = nextSessionID
        if entering, entry.agentTask != nil { entry.agent.wake() }
        entry.wasVisited = true
        activeEntry = entry
        store.setActiveSession(sessionID)
        if store.session(sessionID) == nil { waitForSnapshot(in: entry) }
        synchronize(with: store)
        if entering, entry.terminal.connected { entry.terminal.syncSize() }
        return (entry.terminal, entry.agent)
    }

    func deactivate(terminal: LiveTerminalModel) {
        guard let entry = activeEntry, entry.terminal === terminal else { return }
        entry.nextSessionID = nil
        entry.chatVisible = false
        store?.setActiveSession(nil)
        activeEntry = nil
        networkChangeTask?.cancel()
        // Closing a shell screen still ends its live PTY. tmux can keep running headless.
        if entries[entry.id] == nil { releaseSurface(in: entry) }
        else if entry.target?.kind == .shell { removeEntry(entry.id) }
        Task { [weak self, scopeGeneration] in
            // A replacement activation already synchronized its own work.
            guard let self, self.scopeGeneration == scopeGeneration, activeEntry == nil, let store else { return }
            synchronize(with: store)
        }
    }

    func setChatVisible(_ visible: Bool, terminal: LiveTerminalModel) {
        guard let entry = activeEntry, entry.terminal === terminal, entry.chatVisible != visible else { return }
        entry.chatVisible = visible
        if visible {
            entry.agent.wake()
            if let store { synchronize(with: store) }
        }
    }

    func reconnectTerminal(_ terminal: LiveTerminalModel) {
        guard let entry = activeEntry, entry.terminal === terminal, let store else { return }
        // The screen's network observer and reconnect button currently share this entry point.
        if entries[entry.id] != nil, entry.observedNetworkChange != networkChange() {
            handleNetworkChange(for: terminal)
            return
        }
        reconnect(sessionID: entry.id, store: store)
    }

    func reconnect(sessionID: String, store: WorkspaceStore) {
        bind(to: store)
        updateScope(client: store.macClient, instanceID: store.remoteInstanceID)
        guard store.session(sessionID) != nil else {
            if let activeEntry, activeEntry.id == sessionID { waitForSnapshot(in: activeEntry) }
            return
        }
        networkChangeTask?.cancel()
        if activeSessionID != sessionID {
            _ = activate(sessionID: sessionID, store: store)
            return
        }
        let entry = entry(for: sessionID, preserveForActivation: true)
        entry.terminalEnded = false
        entry.waitForSnapshotAfter = nil
        stopTerminal(in: entry, preservingAttachment: entry.target?.kind == .tmux)
        synchronize(with: store)
    }

    func handleNetworkChange(for terminal: LiveTerminalModel) {
        guard let entry = activeEntry, entry.terminal === terminal, !suspended else { return }
        entry.observedNetworkChange = networkChange()
        networkChangeTask?.cancel()
        networkChangeTask = Task { [weak self, weak entry] in
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            guard let self, let entry, entry === activeEntry, !suspended, let store,
                  !entry.terminalEnded, entry.waitForSnapshotAfter == nil else { return }
            let stale = entry.transportNetworkChange.map { $0 != networkChange() } ?? false
            // A run on the current path already handles transient failures and retains its backoff.
            guard stale || (entry.terminalTask == nil && !entry.terminal.connected) else { return }
            networkChangeTask = nil
            reconnect(sessionID: entry.id, store: store)
        }
    }

    /// Reuse the live Ghostty grid and scrollback when SwiftUI mounts a new holder.
    func terminalSurface(for terminal: LiveTerminalModel) -> NativeTerminalSurface {
        let entry = entry(for: terminal)
        if let surface = entry?.surface { return surface }
        let surface = NativeTerminalSurface(frame: .zero)
        surface.accessibilityIdentifier = "liveTerminal"
        surface.bind(to: terminal)
        terminal.view = surface
        entry?.surface = surface
        return surface
    }

    func retainsTerminalSurface(_ surface: NativeTerminalSurface, for terminal: LiveTerminalModel) -> Bool {
        entry(for: terminal)?.surface === surface
    }

    func allowsClipboardWrites(for terminal: LiveTerminalModel) -> Bool {
        guard let entry = entry(for: terminal) else { return true }
        return entry === activeEntry && !suspended
    }

    func suspendAll() {
        guard !suspended else { return }
        suspended = true
        networkChangeTask?.cancel()
        for entry in entries.values {
            stopTerminal(in: entry, preservingAttachment: entry.target?.kind == .tmux)
            stopAgent(in: entry)
            entry.terminal.status = "已暂停"
        }
        cache?.flush()
    }

    func resumeAll() {
        guard suspended else { return }
        suspended = false
        underMemoryPressure = false
        if let store { synchronize(with: store) }
    }

    /// Release offscreen grids, transcripts and leases together. Do not undo
    /// this on the next workspace update. Resume warming next foreground.
    func handleMemoryWarning() {
        underMemoryPressure = true
        ChatMemoryPressure.clearCaches()
        SessionScratch.sharedPool.trim(memoryWarning: true)
        for id in recency where id != activeSessionID && entries[id]?.agent.inFlightID == nil { removeEntry(id) }
    }

    func prune(validSessionIDs: Set<String>) {
        prune(keeping: validSessionIDs.contains)
    }

    private func prune(keeping valid: (String) -> Bool) {
        for id in recency where !valid(id) {
            if id == activeSessionID && store?.lastSyncedAt == nil { continue }
            removeEntry(id, preserveActive: true)
        }
    }

    func reset() {
        removeAllEntries()
        client = nil
        instanceID = nil
    }

    private func entry(for id: String, preserveForActivation: Bool = false) -> Entry {
        let entry = entries[id] ?? (activeEntry?.id == id ? activeEntry : nil) ?? makeEntry(id)
        if entries[id] == nil { entries[id] = entry }
        if recency.last != id {
            recency.removeAll { $0 == id }
            recency.append(id)
        }
        trimToCapacity(protecting: preserveForActivation ? id : nil)
        return entry
    }

    private func entry(for terminal: LiveTerminalModel) -> Entry? {
        if let activeEntry, activeEntry.terminal === terminal { return activeEntry }
        return entries.values.first { $0.terminal === terminal }
    }

    private func discardMismatchedTarget(_ id: String, in store: WorkspaceStore) {
        guard let session = store.session(id),
              let existing = entries[id] ?? (activeEntry?.id == id ? activeEntry : nil),
              let hostID = existing.hostID, hostID != session.hostID || existing.target.map({ $0.kind != session.kind }) == true
        else { return }
        if entries[id] != nil {
            removeEntry(id)
        } else {
            releaseSurface(in: existing)
            activeEntry = nil
        }
    }

    private func makeEntry(_ id: String) -> Entry {
        let entry = Entry(id: id, observedNetworkChange: networkChange())
        entry.agent.deliveryFinished = { [weak self, weak entry] in
            guard let self, let entry, self.entries[id] === entry else { return }
            if self.underMemoryPressure, self.activeEntry !== entry { self.removeEntry(id) }
            else if let store = self.store { self.synchronize(with: store) }
            else { self.trimToCapacity() }
        }
        if let hostID = store?.session(id)?.hostID { bindPreview(in: entry, hostID: hostID) }
        return entry
    }

    private func bindPreview(in entry: Entry, hostID: String) {
        entry.hostID = hostID
        if let cache, let client = store?.client(forSessionID: entry.id) {
            let key = SessionInstantCache.Key(pairingKey: client.pairingCacheKey, sessionID: entry.id, hostID: hostID)
            if let cached = cache.peekMemory(key) {
                entry.terminal.hydratePreview(cached.terminalText)
                if let chat = cached.chat { entry.agent.hydratePreview(chat) }
            }
            entry.resumeLoad = Task { [weak entry] in
                let state = await cache.loadResume(key)
                guard let entry, !Task.isCancelled else { return }
                entry.terminal.hydrateResumeState(state)
                entry.resumeLoad = nil
            }
            entry.previewLoad = Task { [weak entry] in
                await entry?.resumeLoad?.value
                guard !Task.isCancelled else { return }
                let cached = await cache.loadAsync(key)
                guard let entry, !Task.isCancelled else { return }
                entry.previewLoad = nil
                if !entry.terminal.connected, !entry.livePollSucceeded {
                    entry.terminal.hydratePreview(cached.terminalText)
                }
                if let chat = cached.chat { entry.agent.hydratePreview(chat) }
            }
            entry.terminal.saveViewportPreview = { [weak cache] in cache?.storeTerminal($0, for: key) }
            entry.terminal.saveTerminalResume = { [weak cache] in cache?.storeTerminalResume($0, for: key) }
            entry.agent.saveTranscriptPreview = { [weak cache] in cache?.storeChat($0, for: key) }
        }
    }

    private var limit: Int {
        if underMemoryPressure { return 1 }
        // Older bridges reserve four PTY slots per phone.
        if let store, let client, store.macClient === client,
           !store.capabilities.contains("mobile:warm-terminal-pool") {
            return min(capacity, 4)
        }
        return capacity
    }

    private func trimToCapacity(protecting id: String? = nil) {
        while entries.count > limit,
              let oldest = recency.first(where: { $0 != id && $0 != activeSessionID && entries[$0]?.agent.inFlightID == nil }) {
            removeEntry(oldest)
        }
    }

    private func bind(to store: WorkspaceStore) {
        guard self.store !== store else { return }
        if isBound {
            reset()
            prewarmIDs = []
        }
        isBound = true
        self.store = store
        observationID = UUID()
        observeStore(store, id: observationID)

        guard lifecycleObservers.isEmpty else { return }
        if UIApplication.shared.applicationState == .background { suspendAll() }
        lifecycleObservers = [
            NotificationCenter.default.addObserver(
                forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    if let self, let store = self.store { self.synchronize(with: store) }
                }
            },
            NotificationCenter.default.addObserver(
                forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main
            ) { [weak self] _ in MainActor.assumeIsolated { self?.handleMemoryWarning() } },
            NotificationCenter.default.addObserver(
                forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
            ) { [weak self] _ in MainActor.assumeIsolated { self?.suspendAll() } },
            NotificationCenter.default.addObserver(
                forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
            ) { [weak self] _ in MainActor.assumeIsolated { self?.resumeAll() } },
        ]
    }

    private func observeStore(_ store: WorkspaceStore, id: UUID) {
        withObservationTracking {
            _ = store.macClient
            _ = store.federatedClientsByHostID
            _ = store.activeSessionID
            _ = store.remoteInstanceID
            _ = store.sessionsRevision
            _ = store.hostsRevision
            _ = store.lastSyncedAt
            _ = store.capabilities
            _ = store.activeRoute.kind
            _ = store.agentMessageQueues
            _ = constrained()
            if tracksRecentSessions { _ = RecentSessions.shared.ids }
        } onChange: { [weak self, weak store] in
            Task { @MainActor in
                guard let self, let store, self.observationID == id else { return }
                // Observation fires before the write. Coalesce the snapshot and scope changes.
                self.observeStore(store, id: id)
                self.synchronize(with: store)
            }
        }
    }

    private func synchronize(with store: WorkspaceStore) {
        updateScope(client: store.macClient, instanceID: store.remoteInstanceID)
        var sessions = store.sessions
        if let activeSessionID, let current = store.session(activeSessionID) {
            if let index = sessions.firstIndex(where: { $0.id == activeSessionID }) {
                if sessions[index] != current { sessions[index] = current }
            } else { sessions.append(current) }
        }
        let index = Dictionary(sessions.indices.lazy.map { (sessions[$0].id, $0) }, uniquingKeysWith: { first, _ in first })
        prune { index[$0] != nil }
        if let activeSessionID { discardMismatchedTarget(activeSessionID, in: store) }
        if let activeEntry, entries[activeEntry.id] == nil, let waitedAt = activeEntry.waitForSnapshotAfter,
           let syncedAt = store.lastSyncedAt, syncedAt > waitedAt, index[activeEntry.id] != nil {
            _ = entry(for: activeEntry.id, preserveForActivation: true)
        }
        trimToCapacity()
        guard !suspended else { return }

        let recentIDs: [String]
        if underMemoryPressure {
            recentIDs = []
        } else if tracksRecentSessions, prewarmIDs.isEmpty, store.isRemote, !store.capabilities.isEmpty {
            let remembered = RecentSessions.shared.ids
            if remembered.isEmpty {
                recentIDs = store.topology.sessions.filter { $0.column == .running && $0.isOpenable }.map(\.id)
            } else {
                recentIDs = remembered
            }
        } else {
            recentIDs = prewarmIDs
        }
        let online = Set(store.hosts.lazy.filter(\.online).map(\.id))
        func eligible(_ id: String) -> Bool {
            guard id != activeSessionID, let position = index[id] else { return false }
            let session = sessions[position]
            return session.kind == .tmux && online.contains(session.hostID)
        }
        var seen = Set<String>()
        var preferred: [String] = []
        let recentLimit = limit - (activeSessionID == nil ? 0 : 1)
        // Retain the most recent return target before warming the next
        // sibling. Both compete within the existing direct/relay budgets.
        // A persisted reservation temporarily makes the head ineligible.
        // Reserve its slot until the command or the preflight rollback finishes.
        var candidates = recency.filter { entries[$0]?.agent.inFlightID != nil }
        if !underMemoryPressure, store.isRemote {
            // Keep a pending send in scope even after navigating elsewhere.
            // Unscoped legacy drafts cannot start work for a different target.
            let queued = store.agentMessageQueues?.values.compactMap { queue -> String? in
                guard let message = queue.messages.first, message.failure == nil,
                      let scope = message.scope, scope.isAgent, scope.pairingKey == store.client(forSessionID: scope.sessionID)?.pairingCacheKey,
                      let i = index[scope.sessionID], sessions[i].hostID == scope.hostID else { return nil }
                return scope.sessionID
            }
            candidates.append(contentsOf: (queued ?? []).sorted())
        }
        if let next = activeEntry?.nextSessionID, !underMemoryPressure {
            if let previous = recency.reversed().first(where: { entries[$0]?.wasVisited == true && eligible($0) }) {
                candidates.append(previous)
            }
            candidates.append(next)
        }
        for id in candidates + recentIDs {
            guard preferred.count < recentLimit else { break }
            guard eligible(id), seen.insert(id).inserted else { continue }
            preferred.append(id)
        }
        // Reserve the whole selection before inserting misses. Inserting a
        // single new candidate must not evict and rebuild another selected grid.
        let misses = preferred.count { entries[$0] == nil }
        while entries.count + misses > limit,
              let victim = recency.first(where: { !seen.contains($0) && $0 != activeSessionID && entries[$0]?.agent.inFlightID == nil }) {
            removeEntry(victim)
        }
        for id in preferred.reversed() where entries[id] == nil { _ = entry(for: id) }
        var scheduled = Set<String>()
        let runOrder = ([activeSessionID].compactMap { $0 } + preferred + recency.reversed())
            .filter { scheduled.insert($0).inserted }
        let budget = Budget(capacity: limit, isUplink: store.isUplink,
                            route: store.activeRoute.kind, constrained: constrained())
        let candidatesForWarming = runOrder.filter(eligible)
        let warmIDs = Set(candidatesForWarming.prefix(budget.warmTerminals))
        let agentIDs = Set(candidatesForWarming.prefix(budget.warmAgents))
        for entry in entries.values where entry !== activeEntry && !warmIDs.contains(entry.id) { stopTerminal(in: entry) }
        let mayStartWarm = !budget.prioritizeForeground || (store.lastSyncedAt != nil && (activeEntry == nil || foregroundLiveReady))
        for id in runOrder {
            if let entry = entries[id], let position = index[id] {
                updateRuns(for: entry, session: sessions[position], store: store,
                           canStartTerminal: entry === activeEntry || (mayStartWarm && warmIDs.contains(id)),
                           terminalBudget: 1 + budget.warmTerminals,
                           canPoll: mayStartWarm && (entry === activeEntry || agentIDs.contains(id)),
                           allowQueued: mayStartWarm && eligible(id))
            }
        }
    }

    private var foregroundLiveReady: Bool {
        activeEntry?.livePollSucceeded == true && activeEntry?.terminal.connected == true
    }

    private func updateScope(client: MacClient?, instanceID: String?) {
        if client !== self.client {
            removeAllEntries()
            self.client = client
            self.instanceID = instanceID
        } else if let instanceID, instanceID != self.instanceID {
            if self.instanceID != nil {
                for id in recency where id != activeEntry?.id { removeEntry(id) }
                // A restarted Hub invalidates its own handles, not a visible direct Core PTY.
                if let activeEntry, activeEntry.routedClient?.isUplink != true
                    || store?.client(forSessionID: activeEntry.id) !== activeEntry.routedClient {
                    // The visible screen opens new ones and keeps its objects: replacing them closes the
                    // keyboard on somebody who is typing.
                    scopeGeneration = UUID()
                    networkChangeTask?.cancel()
                    activeEntry.terminalEnded = false
                    stopTerminal(in: activeEntry, preservingAttachment: activeEntry.target?.kind == .tmux)
                    stopAgent(in: activeEntry)
                }
            }
            self.instanceID = instanceID
        }
    }

    private func removeAllEntries() {
        scopeGeneration = UUID()
        networkChangeTask?.cancel()
        if let activeEntry, entries[activeEntry.id] == nil { releaseSurface(in: activeEntry) }
        for id in recency { removeEntry(id) }
        activeEntry = nil
    }

    private func removeEntry(_ id: String, preserveActive: Bool = false) {
        guard let entry = entries.removeValue(forKey: id) else { return }
        recency.removeAll { $0 == id }
        stopTerminal(in: entry)
        stopAgent(in: entry)
        if entry === activeEntry {
            if preserveActive {
                waitForSnapshot(in: entry)
                return
            }
            activeEntry = nil
        }
        releaseSurface(in: entry)
    }

    private func waitForSnapshot(in entry: Entry) {
        if entry.waitForSnapshotAfter == nil { entry.waitForSnapshotAfter = store?.lastSyncedAt ?? .distantPast }
        entry.terminal.waitForWorkspaceSnapshot()
    }

    private func releaseSurface(in entry: Entry) {
        entry.resumeLoad?.cancel()
        entry.previewLoad?.cancel()
        if let surface = entry.surface {
            surface.stop()
            if entry.terminal.view === surface { entry.terminal.view = nil }
            entry.surface = nil
        }
    }

    private func updateRuns(for entry: Entry, session: TerminalSession, store: WorkspaceStore,
                            canStartTerminal: Bool, terminalBudget: Int, canPoll: Bool, allowQueued: Bool) {
        if let hostID = entry.hostID, hostID != session.hostID || entry.target.map({ $0.kind != session.kind }) == true {
            // A terminal and transcript belong to the original target.
            removeEntry(entry.id)
            return
        }
        if entry.hostID == nil { bindPreview(in: entry, hostID: session.hostID) }
        let previousTarget = entry.target
        entry.target = session
        guard !suspended, let client = store.client(forSessionID: entry.id) else { return }
        if let previous = entry.routedClient, previous !== client {
            stopTerminal(in: entry)
            stopAgent(in: entry)
            entry.terminalEnded = false
            entry.previewLoad?.cancel()
            entry.resumeLoad?.cancel()
            bindPreview(in: entry, hostID: session.hostID)
        }
        entry.routedClient = client
        if let waitedAt = entry.waitForSnapshotAfter, let syncedAt = store.lastSyncedAt, syncedAt > waitedAt {
            entry.waitForSnapshotAfter = nil
            entry.terminalEnded = false
        }
        let scope = DeviceScope(client)
        let used = terminalLeases.values.filter { $0 == scope }.count
        let budget = terminalBudget - (activeEntry == nil ? 1 : 0)
        if canStartTerminal, !store.isTranscriptOnly(entry.id), entry.terminalLease == nil,
           !entry.terminalEnded, entry.waitForSnapshotAfter == nil, used < budget {
            startTerminal(in: entry, session: store.wireSession(session), client: client, store: store, scope: scope)
        }
        let head = entry.agent.queue(store: store, sessionID: entry.id)?.messages.first
        let pending = allowQueued && head?.failure == nil && head?.scope?.isAgent == true
            && head?.scope?.session == store.conversationScope(entry.id) ? head?.id : nil
        let changed = entry.pendingMessageID != pending || previousTarget?.state != session.state
            || previousTarget?.attentionType != session.attentionType || previousTarget?.hookEvent != session.hookEvent
        entry.pendingMessageID = pending
        guard session.kind == .tmux, store.supports(command: "mobile:session-chat", forSessionID: entry.id),
              canPoll || (entry === activeEntry && entry.chatVisible) || pending != nil || entry.agent.inFlightID != nil
        else {
            stopAgent(in: entry)
            return
        }
        if entry.agentTask == nil {
            startAgent(in: entry, store: store, client: client)
        } else if changed && pending != nil {
            entry.agent.wake()
        }
    }

    private func startTerminal(in entry: Entry, session: TerminalSession, client: MacClient,
                               store: WorkspaceStore, scope: DeviceScope) {
        let transport = ManagedTransport(base: makeTransport(client))
        let lease = UUID()
        terminalLeases[lease] = scope
        entry.terminalLease = lease
        entry.transport = transport
        entry.livePollSucceeded = false
        entry.transportNetworkChange = networkChange()
        entry.terminal.prefersBinaryStream = store.capabilities.isEmpty || store.supports(command: "mobile:terminal-stream", forSessionID: entry.id)
        entry.terminal.keepRemoteAttachmentOnCancel = false
        entry.terminal.onDiagnostic = { [weak entry] line in
            entry?.livePollSucceeded = false
            Self.log.notice("\(line, privacy: .public)")
        }
        entry.terminal.onLivePollSucceeded = { [weak self, weak entry, weak store] in
            guard let self, let entry, entry.terminalLease == lease else { return }
            entry.transportNetworkChange = self.networkChange()
            guard !entry.livePollSucceeded else { return }
            entry.livePollSucceeded = true
            if entry === self.activeEntry, let store { self.synchronize(with: store) }
        }
        entry.terminalTask = Task { [weak self, weak entry, terminal = entry.terminal, weak store] in
            var waitForSnapshotAfter: Date?
            await entry?.resumeLoad?.value
            if !Task.isCancelled, let store {
                self?.prepareSurface(for: terminal, store: store)
                await terminal.runRecovering(client: transport, session: session)
                if !Task.isCancelled, terminal.waitingForWorkspaceSnapshot {
                    waitForSnapshotAfter = store.lastSyncedAt ?? .distantPast
                }
            }
            if !transport.isDetached { await transport.finish() }
            if let self, self.terminalLeases.removeValue(forKey: lease) != nil {
                entry?.terminalEnded = !Task.isCancelled
                if !Task.isCancelled, let waitForSnapshotAfter { entry?.waitForSnapshotAfter = waitForSnapshotAfter }
                entry?.livePollSucceeded = false
                entry?.terminalLease = nil
                entry?.terminalTask = nil
                entry?.transport = nil
                // A run that exits on its own must not immediately reopen the same PTY.
                if let store = self.store, self.client === store.macClient { self.synchronize(with: store) }
            }
        }
    }

    private func prepareSurface(for terminal: LiveTerminalModel, store: WorkspaceStore) {
        let surface = terminalSurface(for: terminal)
        guard surface.superview == nil, surface.surface == nil else { return }
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive }
        guard let bounds = scene?.coordinateSpace.bounds, !bounds.isEmpty else { return }
        let theme = store.appearancePreferences.resolvedTheme
        let dark = theme == .dark || (theme == .system && scene?.traitCollection.userInterfaceStyle == .dark)
        let palette = Palette(dark: dark, terminalDark: dark || store.appearancePreferences.terminalAlwaysDark == true)
        surface.frame = bounds.insetBy(dx: 8, dy: 0)
        surface.renderingVisible = false
        surface.applyAppearance(font: store.appearancePreferences.terminalFont, size: store.appearancePreferences.terminalSize,
                                foreground: UIColor(palette.terminalText), background: UIColor(palette.terminalBackground))
        surface.prepareDetachedInMemorySurface()
        if let grid = surface.surfaceGridDimensions {
            terminal.resize(columns: grid.columns, rows: grid.rows)
        }
    }

    private func stopTerminal(in entry: Entry, preservingAttachment: Bool = false) {
        entry.terminal.flushTerminalResume()
        guard let run = entry.terminalTask, !run.isCancelled, let transport = entry.transport else { return }
        entry.livePollSucceeded = false
        if preservingAttachment {
            entry.terminal.keepRemoteAttachmentOnCancel = true
            transport.detachWithoutClosing()
        }
        run.cancel()
        if !preservingAttachment { Task { await transport.finish() } }
    }

    private func startAgent(in entry: Entry, store: WorkspaceStore, client: MacClient) {
        let connection = store.connectionGeneration
        entry.agentTask = Task { [weak self, weak entry, scopeGeneration] in
            guard !Task.isCancelled, let agent = entry?.agent, let target = entry?.target else { return }
            await agent.run(store: store, sessionID: target.id, isCurrent: {
                guard let self, self.scopeGeneration == scopeGeneration,
                      store.client(forSessionID: target.id) === client, store.connectionGeneration == connection else { return false }
                if !client.isUplink, let current = store.remoteInstanceID, let known = self.instanceID, current != known { return false }
                return store.session(target.id)?.hostID == target.hostID && store.session(target.id)?.kind == .tmux
            }, allowsActions: { [weak self, weak entry] in
                guard let self, let entry else { return false }
                return self.activeEntry === entry && !self.suspended
            }, hasPendingDelivery: { [weak entry] in entry?.pendingMessageID != nil },
               catchUp: { [weak entry] in entry?.chatVisible == true })
        }
    }

    private func stopAgent(in entry: Entry) {
        entry.agentTask?.cancel()
        entry.agentTask = nil
    }

}

/// LiveTerminalModel closes in a deferred task. Also track the close here so a
/// replacement waits for the Mac's PTY slot and a late open can be closed.
@MainActor private final class ManagedTransport: LiveTerminalTransport {
    private let base: any LiveTerminalTransport
    nonisolated let supportsBinaryTerminalStream: Bool
    private var opening: Task<TerminalOpened, Error>?
    private var connectionID: String?
    private var closing: Task<Void, Never>?
    private(set) var isDetached = false

    init(base: any LiveTerminalTransport) {
        self.base = base
        supportsBinaryTerminalStream = base.supportsBinaryTerminalStream
    }

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened {
        try await openTerminal(hostID: hostID, sessionID: sessionID, columns: columns, rows: rows,
                               requestID: UUID().uuidString, attachmentId: nil, lastCursor: nil, generation: nil)
    }

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int, requestID: String,
                      attachmentId: String?, lastCursor: Int?, generation: String?) async throws -> TerminalOpened {
        await closing?.value
        try Task.checkCancellation()
        let open = Task {
            let response = try await base.openTerminal(hostID: hostID, sessionID: sessionID, columns: columns, rows: rows,
                requestID: requestID, attachmentId: attachmentId, lastCursor: lastCursor, generation: generation)
            connectionID = response.connectionId
            return response
        }
        opening = open
        defer { opening = nil }
        return try await open.value
    }

    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput {
        try await pollTerminal(connectionID, cursor: cursor, immediate: false)
    }

    func pollTerminal(_ connectionID: String, cursor: Int, immediate: Bool) async throws -> TerminalOutput {
        try await base.pollTerminal(connectionID, cursor: cursor, immediate: immediate)
    }

    func openTerminalStream(_ connectionID: String, cursor: Int, resync: Bool) async throws -> AsyncThrowingStream<TerminalStreamEvent, any Error> {
        try await base.openTerminalStream(connectionID, cursor: cursor, resync: resync)
    }

    func writeTerminal(_ connectionID: String, data: String) async throws {
        try await base.writeTerminal(connectionID, data: data)
    }

    func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws {
        try await base.resizeTerminal(connectionID, columns: columns, rows: rows)
    }

    func closeTerminal(_ connectionID: String) async {
        guard !isDetached else { return }
        if self.connectionID == connectionID {
            self.connectionID = nil
            closing = Task { [base] in await base.closeTerminal(connectionID) }
        }
        await closing?.value
    }

    func finish() async {
        if let opening { _ = try? await opening.value }
        if let connectionID { await closeTerminal(connectionID) }
        await closing?.value
    }

    func detachWithoutClosing() {
        isDetached = true
        opening?.cancel()
    }
}
