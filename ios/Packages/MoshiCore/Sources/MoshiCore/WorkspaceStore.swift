import Foundation
import Observation
import CryptoKit

/// Small read-only slices for views. The Codable document remains the single
/// source of truth for persistence, bindings and the Mac protocol.
public struct AppearancePreferences: Equatable, Sendable {
    public let resolvedTheme: ColorTheme
    public let terminalAlwaysDark: Bool?
    public let terminalFont: TerminalFont
    public let terminalSize: Int
    public let appLanguage: AppLanguage?
    public var resolvedAppLanguage: AppLanguage { appLanguage ?? .system }

    fileprivate init(_ value: Preferences) {
        resolvedTheme = value.resolvedTheme
        terminalAlwaysDark = value.terminalAlwaysDark
        terminalFont = value.terminalFont
        terminalSize = value.terminalSize
        appLanguage = value.appLanguage
    }
}

public struct NavigationPreferences: Equatable, Sendable {
    public let focusedTaskIDs: [String]
    public let selectedStageID: String
    public let selectedHostID: String?
    public let selectedServerIDs: [String]?
    public let mode: WorkspaceMode
    public let lastTerminalSessionID: String?
    public let lastTerminalMacFingerprint: String?
    public let pinnedConversationIDs: [String]?

    fileprivate init(_ value: Preferences) {
        focusedTaskIDs = value.focusedTaskIDs
        selectedStageID = value.selectedStageID
        selectedHostID = value.selectedHostID
        selectedServerIDs = value.selectedServerIDs
        mode = value.mode
        lastTerminalSessionID = value.lastTerminalSessionID
        lastTerminalMacFingerprint = value.lastTerminalMacFingerprint
        pinnedConversationIDs = value.pinnedConversationIDs
    }
}

public struct SystemPreferences: Equatable, Sendable {
    public let liveActivityEnabled: Bool?
    public let botNotificationsEnabled: Bool?

    fileprivate init(_ value: Preferences) {
        liveActivityEnabled = value.liveActivityEnabled
        botNotificationsEnabled = value.botNotificationsEnabled
    }
}

@Observable @MainActor public final class WorkspaceStore {
    // Use explicit setters so nested edits (including SwiftUI Bindings) check for
    // equality before Observation sends willSet or the persistence layer writes.
    @ObservationIgnored private var storedSnapshot: WorkspaceSnapshot
    @ObservationIgnored private var storedPreferences: Preferences
    @ObservationIgnored private var cachedTopology: WorkspaceTopology?
    @ObservationIgnored private var pendingTopology: Task<WorkspaceTopology, Never>?
    @ObservationIgnored private var hostIndices: [String: Int]
    @ObservationIgnored private var sessionIndices: [String: Int]
    @ObservationIgnored private var taskIndices: [String: Int]
    @ObservationIgnored private var selectionNeedsValidation = true

    private static func indices<T: Identifiable>(_ rows: [T]) -> [String: Int] where T.ID == String {
        Dictionary(rows.enumerated().lazy.map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
    }

    // Observation tracks each revision independently. Read the backing arrays
    // directly to preserve CoW storage and avoid observing the aggregate.
    public private(set) var hostsRevision: UInt64 = 0
    public private(set) var sessionsRevision: UInt64 = 0
    public private(set) var workspaceRevision: UInt64 = 0
    public private(set) var inboxRevision: UInt64 = 0
    public private(set) var remoteChatEventVersion: UInt64 = 0
    private var chatHealth: [String: RemoteChatHostHealth] = [:]
    @ObservationIgnored private var pendingChats: [String: TerminalSession] = [:]
    @ObservationIgnored private var lastChatCreation: (sessionID: String, result: RemoteChatCreateResponse)?
    public private(set) var tasksRevision: UInt64 = 0
    public private(set) var topologyRevision: UInt64 = 0
    public private(set) var localBotRevision: UInt64 = 0
    private var stagesRevision: UInt64 = 0
    private var botsRevision: UInt64 = 0
    private var messagesRevision: UInt64 = 0
    private(set) var cloudProjectsRevision: UInt64 = 0
    @ObservationIgnored var cloudProjectsFetchGeneration: UInt64 = 0
    private var queuesRevision: UInt64 = 0
    public var hosts: [Host] { _ = hostsRevision; return storedSnapshot.hosts }
    public var sessions: [TerminalSession] { _ = sessionsRevision; return storedSnapshot.sessions }
    public var workTasks: [WorkTask] { _ = tasksRevision; return storedSnapshot.tasks }
    public var stages: [BoardStage] { _ = stagesRevision; return storedSnapshot.stages }
    public var bots: [Bot] { _ = botsRevision; return storedSnapshot.bots }
    public var messages: [ChatMessage] { _ = messagesRevision; return storedSnapshot.messages }
    public var cloudProjects: [CloudProjectRecord] { _ = cloudProjectsRevision; return storedSnapshot.cloudProjects ?? [] }
    public var agentMessageQueues: [String: AgentMessageQueue]? {
        _ = queuesRevision
        return storedPreferences.agentMessageQueues
    }
    public private(set) var appearancePreferences = AppearancePreferences(Preferences())
    public private(set) var navigationPreferences = NavigationPreferences(Preferences())
    public private(set) var systemPreferences = SystemPreferences(Preferences())

    public private(set) var snapshot: WorkspaceSnapshot {
        get {
            access(keyPath: \.snapshot)
            return storedSnapshot
        }
        set { replaceSnapshot(newValue) }
    }

    @discardableResult
    private func replaceSnapshot(_ value: WorkspaceSnapshot) -> Bool {
        let hostsChanged = storedSnapshot.hosts != value.hosts
        let sessionsChanged = storedSnapshot.sessions != value.sessions
        let tasksChanged = storedSnapshot.tasks != value.tasks
        let projectsChanged = storedSnapshot.cloudProjects != value.cloudProjects
        let topologyChanged = hostsChanged || sessionsChanged || tasksChanged || projectsChanged
        let stagesChanged = storedSnapshot.stages != value.stages
        let botsChanged = storedSnapshot.bots != value.bots
        let messagesChanged = storedSnapshot.messages != value.messages
        guard topologyChanged || stagesChanged || botsChanged || messagesChanged else { return false }
        withMutation(keyPath: \.snapshot) {
            if hostsChanged { hostIndices = Self.indices(value.hosts) }
            if sessionsChanged { sessionIndices = Self.indices(value.sessions) }
            if tasksChanged { taskIndices = Self.indices(value.tasks) }
            if hostsChanged || tasksChanged || stagesChanged { selectionNeedsValidation = true }
            storedSnapshot = value
            workspaceRevision &+= 1
            if hostsChanged { hostsRevision &+= 1 }
            if sessionsChanged { sessionsRevision &+= 1 }
            if tasksChanged { tasksRevision &+= 1 }
            if stagesChanged { stagesRevision &+= 1 }
            if botsChanged { botsRevision &+= 1 }
            if messagesChanged { messagesRevision &+= 1 }
            if projectsChanged { cloudProjectsRevision &+= 1 }
            if botsChanged || messagesChanged { localBotRevision &+= 1 }
            if topologyChanged { invalidateTopology() }
        }
        return true
    }

    public var preferences: Preferences {
        get {
            access(keyPath: \.preferences)
            return storedPreferences
        }
        set {
            let old = storedPreferences
            guard old != newValue else { return }
            withMutation(keyPath: \.preferences) {
                storedPreferences = newValue
                let appearance = AppearancePreferences(newValue)
                let navigation = NavigationPreferences(newValue)
                let system = SystemPreferences(newValue)
                if appearancePreferences != appearance { appearancePreferences = appearance }
                if navigationPreferences != navigation { navigationPreferences = navigation }
                if systemPreferences != system { systemPreferences = system }
                if old.agentMessageQueues != newValue.agentMessageQueues {
                    queueState.committed = newValue.agentMessageQueues
                    queuesRevision &+= 1
                }
                if old.focusedTaskIDs != newValue.focusedTaskIDs || old.selectedStageID != newValue.selectedStageID ||
                    old.selectedHostID != newValue.selectedHostID { selectionNeedsValidation = true }
                if old.hostOrder != newValue.hostOrder || old.folderOrderByHost != newValue.folderOrderByHost ||
                    old.worktreeOrderByProject != newValue.worktreeOrderByProject || old.customWorktrees != newValue.customWorktrees ||
                    old.manualSessionWorktrees != newValue.manualSessionWorktrees || old.focusedTaskIDs != newValue.focusedTaskIDs ||
                    old.lastTerminalSessionID != newValue.lastTerminalSessionID { invalidateTopology() }
            }
            if let client = macClient {
                let nodeID = client.pairedNodeID
                let oldRoute = old.resolvedConnectionPath(forNodeID: nodeID)
                let newRoute = newValue.resolvedConnectionPath(forNodeID: nodeID)
                if oldRoute != newRoute {
                    let preferred = PreferredConnectionRoute(preferenceString: newRoute)
                    Task { await client.setPreferredRoute(preferred) }
                }
            }
            if old.pendingTaskCreation != newValue.pendingTaskCreation { persist(.journal) }
            schedulePreferences()
        }
    }

    private func invalidateTopology() {
        cachedTopology = nil
        pendingTopology?.cancel()
        pendingTopology = nil
        topologyRevision &+= 1
    }

    public var topology: WorkspaceTopology {
        _ = topologyRevision
        if let cachedTopology { return cachedTopology }
        let value = WorkspaceTopology(snapshot: storedSnapshot, preferences: storedPreferences)
        cachedTopology = value
        return value
    }

    /// Home and drawer may request the same cold topology concurrently. Build
    /// once off the main actor and only publish it if the inputs still match.
    public func topology(for revision: UInt64) async -> WorkspaceTopology? {
        guard revision == topologyRevision, !Task.isCancelled else { return nil }
        if let cachedTopology { return cachedTopology }
        let build: Task<WorkspaceTopology, Never>
        if let pendingTopology {
            build = pendingTopology
        } else {
            build = Task.detached(priority: .userInitiated) { [storedSnapshot, storedPreferences] in
                WorkspaceTopology(snapshot: storedSnapshot, preferences: storedPreferences)
            }
            pendingTopology = build
        }
        let value = await build.value
        guard revision == topologyRevision else { return nil }
        pendingTopology = nil
        if cachedTopology == nil { cachedTopology = value }
        return Task.isCancelled ? nil : cachedTopology
    }

    public private(set) var persistenceError: String?
    public private(set) var cacheNeedsRepair = false
    public private(set) var cacheBackups: [URL] = []
    private var cacheRepairID: UUID?
    public private(set) var connectionGeneration = UUID()
    @ObservationIgnored var mobileAccountSwitchID = UUID()
    @ObservationIgnored var mobileAccountSwitchTask: Task<MobileAccountSwitchResult, any Error>?
    public var isRepairingCache: Bool { cacheRepairID != nil }
    public var canRepairCache: Bool { isRemote && cacheNeedsRepair && remotePersistence is any RecoverableWorkspacePersistence }
    @ObservationIgnored private var persistence: (any WorkspacePersistence)?
    @ObservationIgnored private var canSave = true
    @ObservationIgnored private var pendingSnapshot: Task<Void, Never>?
    @ObservationIgnored private var pendingPreferences: Task<Void, Never>?
    // Writes already scheduled for a detached Mac must still see the last
    // committed queues of that pairing, even if a different one is now active.
    private final class QueueState {
        var committed: [String: AgentMessageQueue]?
    }
    @ObservationIgnored private var queueState = QueueState()

    public struct AgentDelivery: Equatable, Sendable {
        fileprivate let token = UUID()
        fileprivate let key: String
        fileprivate let id: String
        fileprivate var dispatched = false
    }
    private var deliveries: [String: AgentDelivery] = [:]
    @ObservationIgnored private var writeTail: Task<Void, Error>?
    @ObservationIgnored private var failedWrites: WorkspaceChanges = []
    @ObservationIgnored private var creatingTask = false
    public private(set) var isRestoringCache = false
    public private(set) var isRemote = false
    public private(set) var connectionStatus = "本地预览"
    public private(set) var connectionError: String?
    /// The likely cause of the last connection failure, cleared after recovery.
    public private(set) var connectionDiagnosis: ConnectionDiagnosis?
    @ObservationIgnored private var lastConnectionFailure: (any Error)?
    @ObservationIgnored private var lastConnectionWasUplink = false
    @ObservationIgnored private var lastConnectionTargetName: String?
    @ObservationIgnored private var lastConnectionRestorationFailed = false
    public private(set) var connectionLog = ConnectionLog()
    /// A cached workspace alone does not complete the current connection's first sync.
    public private(set) var hasCompletedInitialSync = false
    /// Explicit refreshes advance this even when unchanged. Healthy command polls only advance it on a workspace change.
    public private(set) var lastSyncedAt: Date?
    public private(set) var capabilities: [String] = [] {
        didSet {
            let hasEvents = !isFederated && capabilities.contains("mobile:events")
            if hasEvents != oldValue.contains("mobile:events") { eventCapabilityUpdates?.yield(hasEvents) }
        }
    }
    public private(set) var macName = "Mac"
    public private(set) var macClient: MacClient?
    public let federation = HostClientPool()
    public var primaryMacClient: MacClient? { federation.primaryMacClient }
    public var isFederated: Bool { federation.isDirect }
    public var isUplink: Bool { isFederated || macClient?.isUplink == true }
    public private(set) var federatedClientsByHostID: [String: MacClient] = [:]
    public private(set) var federatedInbox: MobileInboxSnapshot?
    public private(set) var primaryLastSyncedAt: Date?
    public private(set) var primaryLatencyMs: Int?
    public private(set) var activeSessionID: String?
    private(set) var retainedSession: FederatedSessionRoute?
    @ObservationIgnored var federatedOutput = FederatedSnapshotBuilder.Output()
    @ObservationIgnored private var hubSnapshot: WorkspaceSnapshot?
    @ObservationIgnored private var hubCapabilities: [String] = []
    @ObservationIgnored private var topologyCache = FederatedTopologyCache()
    @ObservationIgnored private var topologyKey: String?
    @ObservationIgnored private var savedTopology: FederatedTopologyCache?
    @ObservationIgnored private var topologyWrite: Task<Void, Never>?
    @ObservationIgnored private var federationDefaults: UserDefaults = .standard
    @ObservationIgnored private var primaryFailed = false
    public var workspaceCacheKey: String { macClient?.pairingCacheKey ?? federation.scope ?? "" }
    public private(set) var activeRoute = TransportRouteStatus(kind: .direct)
    public private(set) var isEventStreamConnected = false
    public private(set) var botEventVersion: UInt64 = 0
    public private(set) var dailyChatEventVersion: UInt64 = 0
    public private(set) var unscopedDailyChatEventVersion: UInt64 = 0
    public private(set) var dailyChatEventVersions: [String: UInt64] = [:]
    @ObservationIgnored private var eventStreamTask: Task<Void, Never>?
    @ObservationIgnored private var eventStreamID: UUID?
    @ObservationIgnored private var eventCapabilityUpdates: AsyncStream<Bool>.Continuation?
    @ObservationIgnored private var snapshotRefreshRequested = false
    /// Changes when the paired bridge restarts and its in-memory revisions start over.
    public private(set) var remoteInstanceID: String?
    @ObservationIgnored private var remotePersistence: (any WorkspacePersistence)?
    private var refreshID: UUID?
    public var isRefreshing: Bool { refreshID != nil }
    @ObservationIgnored private var responseOrder = WorkspaceResponseOrder()
    @ObservationIgnored private var snapshotETag: String?

    public func connect(to client: MacClient, persistence supplied: (any WorkspacePersistence)? = nil) async throws {
        // Pairing the same Mac again can change its grants. A fingerprint alone
        // cannot establish which grant produced an offline workspace.
        let directory = URL.applicationSupportDirectory.appending(path: "Moshi", directoryHint: .isDirectory)
        let persistence: any WorkspacePersistence = supplied ?? FileWorkspacePersistence(
            url: directory.appending(path: "live-\(client.credentials.pairingCacheKey).json"),
            asyncWrites: true
        )
        drainPendingWrites()
        resetFederation()
        detachAgentQueues()
        canSave = false
        isRestoringCache = true
        failedWrites = []
        creatingTask = false
        resetMobileAccountSwitch()
        resetEventStream(route: client.initialRouteStatus)
        connectionGeneration = UUID(); cacheRepairID = nil; cacheNeedsRepair = false; cacheBackups = []
        refreshID = nil; responseOrder = WorkspaceResponseOrder(); remoteInstanceID = nil
        snapshotETag = nil
        isRemote = true; macClient = nil; remotePersistence = persistence
        persistenceError = nil
        snapshot = .empty
        preferences = appPreferences(from: preferences)
        capabilities = []
        connectionDiagnosis = nil; lastConnectionFailure = nil; lastConnectionWasUplink = false; lastConnectionTargetName = nil; lastConnectionRestorationFailed = false; connectionLog = ConnectionLog()
        macName = client.credentials.name; connectionStatus = "正在连接"; connectionError = nil; lastSyncedAt = nil
        hasCompletedInitialSync = false
        // No network response can race cache restoration. A second connect or
        // detach invalidates this read even if the same MacClient is reused.
        let generation = connectionGeneration
        _ = await writeTail?.result
        guard generation == connectionGeneration else { throw MacError.disconnected }
        let recoverable = persistence as? any RecoverableWorkspacePersistence
        let backups = (try? await recoverable?.recoveryBackups()) ?? []
        var document: WorkspaceDocument?
        var fallbackPreferences: Preferences?
        var failure: Error?
        do {
            document = try await persistence.load(defaultSnapshot: .empty)
            if document == nil, supplied == nil,
               client.credentials.fingerprint.range(of: "^[0-9a-fA-F]{64}$", options: .regularExpression) != nil {
                let legacy = FileWorkspacePersistence(url: directory.appending(path: "live-\(client.credentials.fingerprint).json"))
                if let old = try? await legacy.load() { fallbackPreferences = appPreferences(from: old.preferences) }
            }
        } catch {
            failure = error
            fallbackPreferences = await recoverable?.recoverablePreferences()
        }
        guard generation == connectionGeneration else { throw MacError.disconnected }
        cacheBackups = backups
        if let document { snapshot = document.snapshot.projectingStructuredChats() }
        if let restored = document?.preferences ?? fallbackPreferences { preferences = restored }
        macClient = client
        federation.reset(primary: client.isUplink ? nil : client)
        isRestoringCache = false
        let preferred = PreferredConnectionRoute(preferenceString: preferences.resolvedConnectionPath(forNodeID: client.pairedNodeID))
        Task { await client.setPreferredRoute(preferred) }
        if let failure {
            // Remain attached and sync live data, but preserve the original bytes.
            cacheNeedsRepair = true
            persistenceError = "无法读取手机缓存，原文件已保留。在线数据会重新同步；草稿与手机设置暂时无法保存，请修复手机缓存。\n\(failure.localizedDescription)"
            throw failure
        }
        canSave = true
    }
    private func resetMobileAccountSwitch() {
        mobileAccountSwitchTask?.cancel()
        mobileAccountSwitchTask = nil
        mobileAccountSwitchID = UUID()
    }

    public func connectionRestorationFailed(_ error: Error) {
        guard macClient == nil else { return }
        canSave = false
        snapshot = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
        connectionStatus = "无法恢复连接"
        connectionDiagnosis = .unreadablePairing
        lastConnectionFailure = nil
        lastConnectionRestorationFailed = true
        connectionLog.record("失败：无法读取 Mac 配对信息")
        connectionError = "无法读取 Mac 配对信息，请在连接设置中重试。\n\(error.localizedDescription)"
    }
    public func disconnect() async throws {
        try await disconnect(removingCredentials: { try await MacCredentials.shared.remove() })
    }
    func disconnect(removingCredentials: () async throws -> Void) async throws {
        let generation = connectionGeneration
        if macClient?.isUplink != true { try await removingCredentials() }
        guard generation == connectionGeneration else { throw MacError.disconnected }
        detach()
    }

    /// Leave the current workspace without removing the saved Mac pairing.
    public func detach() {
        drainPendingWrites()
        resetFederation()
        detachAgentQueues()
        canSave = false
        isRestoringCache = false
        failedWrites = []
        creatingTask = false
        resetEventStream(route: TransportRouteStatus(kind: .direct))
        macClient = nil; isRemote = false; remotePersistence = nil; capabilities = []; lastSyncedAt = nil
        hasCompletedInitialSync = false
        resetMobileAccountSwitch()
        connectionGeneration = UUID(); cacheRepairID = nil; cacheNeedsRepair = false; cacheBackups = []; persistenceError = nil
        refreshID = nil; responseOrder = WorkspaceResponseOrder(); remoteInstanceID = nil
        snapshotETag = nil
        connectionDiagnosis = nil; lastConnectionFailure = nil; lastConnectionRestorationFailed = false; connectionLog = ConnectionLog()
        connectionStatus = "未连接 Mac"; connectionError = nil
        snapshot = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
        preferences = appPreferences(from: preferences)
    }

    private func appPreferences(from value: Preferences) -> Preferences {
        var next = value
        next.focusedTaskIDs = []
        next.selectedStageID = Preferences().selectedStageID
        next.selectedHostID = nil
        next.pendingTaskCreation = nil
        next.pinnedConversationIDs = nil
        next.lastTerminalSessionID = nil
        next.lastTerminalMacFingerprint = nil
        next.agentMessageQueues = nil
        next.selectedServerIDs = nil
        next.manualSessionWorktrees = nil
        next.hostOrder = nil
        next.folderOrderByHost = nil
        next.worktreeOrderByProject = nil
        next.customWorktrees = nil
        next.projectIcons = nil
        next.snoozedSessionUntil = nil
        return next
    }

    private func resetEventStream(route: TransportRouteStatus) {
        eventStreamTask?.cancel()
        eventStreamTask = nil
        eventStreamID = nil
        eventCapabilityUpdates?.finish()
        eventCapabilityUpdates = nil
        activeRoute = route
        isEventStreamConnected = false
        botEventVersion = 0
        dailyChatEventVersion = 0
        unscopedDailyChatEventVersion = 0
        dailyChatEventVersions = [:]
        snapshotRefreshRequested = false
    }

    public func runEventStream() async {
        await runEventStream(reconnectSleep: { try await Task.sleep(for: $0) })
    }

    func runEventStream(
        reconnectSleep: @escaping @Sendable (Duration) async throws -> Void,
        workspaceBatchSleep: @escaping @MainActor @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) async {
        guard !Task.isCancelled, isRemote, let client = macClient else { return }
        let previous = eventStreamTask
        previous?.cancel()
        eventCapabilityUpdates?.finish()
        let id = UUID()
        eventStreamID = id
        isEventStreamConnected = false
        let (updates, continuation) = AsyncStream.makeStream(of: Bool.self, bufferingPolicy: .bufferingNewest(1))
        let (workspaceUpdates, invalidateWorkspace) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        eventCapabilityUpdates = continuation
        if snapshotRefreshRequested { invalidateWorkspace.yield(()) }
        continuation.yield(!isFederated && capabilities.contains("mobile:events"))
        let worker = Task {
            await previous?.value
            guard !Task.isCancelled, eventStreamID == id else { return }
            async let _: Void = watchRoutes(from: client, id: id)
            async let _: Void = refreshOnWorkspaceEvents(workspaceUpdates, id: id, sleep: workspaceBatchSleep)
            var subscription: Task<Void, Never>?
            for await available in updates {
                subscription?.cancel()
                await subscription?.value
                guard !Task.isCancelled, eventStreamID == id else { break }
                subscription = available ? Task {
                    await receivePushEvents(from: client, id: id, invalidateWorkspace: invalidateWorkspace, reconnectSleep: reconnectSleep)
                } : nil
            }
            subscription?.cancel()
            await subscription?.value
        }
        eventStreamTask = worker
        await withTaskCancellationHandler {
            await worker.value
        } onCancel: {
            worker.cancel()
        }
        continuation.finish()
        invalidateWorkspace.finish()
        guard eventStreamID == id else { return }
        eventCapabilityUpdates = nil
        eventStreamTask = nil
        eventStreamID = nil
        isEventStreamConnected = false
    }

    private func watchRoutes(from client: MacClient, id: UUID) async {
        for await status in await client.routeStatusUpdates() {
            guard !Task.isCancelled, eventStreamID == id else { return }
            guard status != activeRoute else { continue }
            let changedPath = activeRoute.kind != status.kind
            activeRoute = status
            if changedPath, !isFederated, capabilities.contains("mobile:events") {
                eventCapabilityUpdates?.yield(true)
            }
        }
    }

    private func refreshOnWorkspaceEvents(
        _ updates: AsyncStream<Void>, id: UUID, sleep: @MainActor @Sendable (Duration) async throws -> Void
    ) async {
        for await _ in updates {
            guard !Task.isCancelled, eventStreamID == id else { return }
            // A bounded window batches a hello and its burst of invalidations.
            // An explicit poll can satisfy them while this task is suspended.
            guard snapshotRefreshRequested else { continue }
            do { try await sleep(.milliseconds(30)) } catch { return }
            guard eventStreamID == id, snapshotRefreshRequested else { continue }
            snapshotRefreshRequested = false
            await refreshRemote(explicit: false)
        }
    }

    private func requestWorkspaceRefresh(_ updates: AsyncStream<Void>.Continuation) {
        guard !snapshotRefreshRequested else { return }
        snapshotRefreshRequested = true
        updates.yield(())
    }

    private func receivePushEvents(
        from client: MacClient, id: UUID, invalidateWorkspace: AsyncStream<Void>.Continuation,
        reconnectSleep: @Sendable (Duration) async throws -> Void
    ) async {
        var backoff = 1
        while !Task.isCancelled, eventStreamID == id, !isFederated, capabilities.contains("mobile:events") {
            do {
                let stream = try await client.openEventStream()
                for try await event in stream {
                    guard !Task.isCancelled, eventStreamID == id,
                          capabilities.contains("mobile:events") else { break }
                    switch event.type {
                    case "hello":
                        isEventStreamConnected = true
                        backoff = 1
                        // Changes while disconnected have no corresponding push frame.
                        requestWorkspaceRefresh(invalidateWorkspace)
                        botEventVersion &+= 1
                        dailyChatEventVersion &+= 1
                        unscopedDailyChatEventVersion &+= 1
                        remoteChatEventVersion &+= 1
                    case "workspace", "workspace.changed":
                        workspaceRevision &+= 1
                        requestWorkspaceRefresh(invalidateWorkspace)
                    case "inbox", "inbox.changed", "approvals", "approvals.changed":
                        inboxRevision &+= 1
                        requestWorkspaceRefresh(invalidateWorkspace)
                    case "bot":
                        botEventVersion &+= 1
                    case "daily-chat":
                        dailyChatEventVersion &+= 1
                        if let chatId = event.chatId { dailyChatEventVersions[chatId, default: 0] &+= 1 }
                        else { unscopedDailyChatEventVersion &+= 1 }
                    default:
                        if event.isRemoteChatEvent {
                            receivedChatEvent(event)
                            requestWorkspaceRefresh(invalidateWorkspace)
                        }
                    }
                }
            } catch {
                // Polling remains available while the event subscription reconnects.
            }
            guard eventStreamID == id else { return }
            isEventStreamConnected = false
            guard !Task.isCancelled, capabilities.contains("mobile:events") else { return }
            do { try await reconnectSleep(.seconds(backoff)) }
            catch { return }
            backoff = min(backoff * 2, 15)
        }
    }

    public func refreshRemote() async {
        if isFederated {
            for uid in federation.uplinkClients.keys { federation.refresh(uid) }
            return
        }
        await probePrimaryMac()
    }

    /// The primary stays attached during failover. Never persist a composite as a Hub response.
    public func probePrimaryMac() async {
        await refreshRemote(explicit: true)
    }

    private func refreshRemote(explicit: Bool) async {
        guard let client = macClient, refreshID == nil, !isRepairingCache else { return }
        let generation = connectionGeneration
        let operation = UUID()
        refreshID = operation
        defer { if refreshID == operation { refreshID = nil } }
        var updateSyncTime = explicit
        if explicit { snapshotRefreshRequested = false }
        repeat {
            await fetchSnapshot(client: client, generation: generation, updateSyncTime: updateSyncTime) {
                try await client.snapshotIfModified(etag: isFederated ? nil : snapshotETag)
            }
            // A late response must not consume a new connection's invalidation.
            guard connectionGeneration == generation, refreshID == operation else { return }
            // Keep the flag set during the request so a burst cannot enqueue
            // another refresh while this one is already observing the latest ETag.
            let pending = snapshotRefreshRequested
            snapshotRefreshRequested = false
            updateSyncTime = false
            if !pending { break }
        } while !Task.isCancelled
            && connectionGeneration == generation && !isRepairingCache
    }
    // Keep suspended network responses controllable in isolated timing tests.
    // Production callers always use the certificate-pinned MacClient.
    func refreshRemote(using fetch: () async throws -> MacSnapshotResponse) async {
        await refreshRemoteConditional(using: { .updated(try await fetch(), etag: nil) })
    }
    func refreshRemoteConditional(using fetch: () async throws -> MacSnapshotFetchResult) async {
        guard let client = macClient, refreshID == nil, !isRepairingCache else { return }
        let operation = UUID()
        refreshID = operation
        defer { if refreshID == operation { refreshID = nil } }
        await fetchSnapshot(client: client, generation: connectionGeneration, updateSyncTime: true, using: fetch)
    }

    private func fetchSnapshot(client: MacClient, generation: UUID, updateSyncTime: Bool,
                               using fetch: () async throws -> MacSnapshotFetchResult) async {
        let request = responseOrder.begin()
        let started = Date()
        do {
            let result = try await fetch()
            guard macClient === client, generation == connectionGeneration, !isRepairingCache, !Task.isCancelled else { return }
            primaryLatencyMs = max(0, Int(Date().timeIntervalSince(started) * 1000))
            switch result {
            case .unchanged:
                if isFederated, let hubSnapshot {
                    capabilities = hubCapabilities
                    applyRemote(hubSnapshot)
                    return
                }
                markConnectionRecovered(updateSyncTime: updateSyncTime || connectionDiagnosis != nil)
            case let .updated(response, etag):
                guard responseOrder.accept(response.sync, for: request) else {
                    // An unchanged Hub revision can still prove recovery after the grace window.
                    if isFederated, response.sync != nil, response.sync?.instanceID == remoteInstanceID,
                       !responseOrder.hasAcceptedResponse(since: request), let hubSnapshot {
                        capabilities = hubCapabilities
                        applyRemote(hubSnapshot)
                    }
                    return
                }
                applyMetadata(response)
                applyRemote(response.workspace, updateSyncTime: updateSyncTime)
                snapshotETag = etag
                await updateDirectRoute(for: client, endpoints: response.directEndpoints, generation: generation)
            }
        } catch {
            guard macClient === client, generation == connectionGeneration, !isRepairingCache, !Task.isCancelled,
                  !responseOrder.hasAcceptedResponse(since: request) else { return }
            primaryFailed = true
            if isFederated { return }
            if !federation.nodes.isEmpty, !client.isUplink {
                beginFederation()
                return
            }
            let diagnosis = ConnectionDiagnosis.explain(error, isUplink: client.isUplink, targetName: client.credentials.name)
            lastConnectionFailure = error
            lastConnectionWasUplink = client.isUplink
            lastConnectionTargetName = client.credentials.name
            lastConnectionRestorationFailed = false
            guard connectionDiagnosis != diagnosis else { return }
            connectionDiagnosis = diagnosis
            connectionLog.record("失败：\(diagnosis.cause)")
            let prefix = client.isUplink ? "无法连接 \(client.credentials.name)" : "无法连接 Mac"
            connectionStatus = "连接中断"; connectionError = "\(prefix)：\(diagnosis.cause)\n\(diagnosis.check)"
        }
    }
    private func applyMetadata(_ response: MacSnapshotResponse) {
        if capabilities != response.capabilities { capabilities = response.capabilities }
        if macName != response.name { macName = response.name }
        if remoteInstanceID != response.sync?.instanceID {
            chatHealth.removeAll()
            remoteInstanceID = response.sync?.instanceID
        }
    }

    private func updateDirectRoute(for client: MacClient, endpoints: [DirectEndpoint]?, generation: UUID) async {
        await client.updateDirectEndpoints(endpoints ?? [])
        guard eventStreamTask == nil, connectionGeneration == generation else { return }
        let status = await client.routeStatus
        if connectionGeneration == generation, eventStreamTask == nil, activeRoute != status { activeRoute = status }
    }
    public func repairRemoteCache() async throws {
        guard let client = macClient else { throw MacError.disconnected }
        try await repairRemoteCache(using: { try await client.snapshot() })
    }
    // The fetch seam lets tests cover cancellation and switching Macs while the
    // network is suspended. Production always uses the pinned MacClient above.
    func repairRemoteCache(using fetch: () async throws -> MacSnapshotResponse) async throws {
        guard canRepairCache, let disk = remotePersistence as? any RecoverableWorkspacePersistence else {
            throw MacError.server("当前缓存无需重建。")
        }
        guard !isRepairingCache else { throw MacError.server("正在修复手机缓存，请稍候。") }
        let operation = UUID(); let generation = connectionGeneration
        let request = responseOrder.begin()
        cacheRepairID = operation
        snapshotETag = nil
        defer { if cacheRepairID == operation { cacheRepairID = nil } }
        let response = try await fetch()
        try Task.checkCancellation()
        guard generation == connectionGeneration else { throw MacError.disconnected }
        var nextOrder = responseOrder
        let useResponse = nextOrder.accept(response.sync, for: request)
        guard useResponse || (isFederated ? primaryLastSyncedAt : lastSyncedAt) != nil else { throw MacError.invalidResponse }
        let workspace = useResponse ? response.workspace : (hubSnapshot ?? snapshot)
        let next = validatedPreferences(preferences, for: workspace)
        let replacement = WorkspaceDocument(snapshot: workspace, preferences: next)
        let rebuild = Task {
            try Task.checkCancellation()
            guard generation == connectionGeneration else { throw MacError.disconnected }
            try await disk.rebuild(replacement)
        }
        writeTail = rebuild
        let result = await withTaskCancellationHandler {
            await rebuild.result
        } onCancel: {
            rebuild.cancel()
        }
        let backups = try? await disk.recoveryBackups()
        guard generation == connectionGeneration else { throw MacError.disconnected }
        cacheBackups = backups ?? cacheBackups
        if case .failure(let error) = result {
            persistenceError = "修复未完成，原缓存或备份已保留。\n\(error.localizedDescription)"
            throw error
        }
        // A command or preference edit may have completed during the backup.
        let accepted = responseOrder.accept(response.sync, for: request)
        if accepted {
            applyMetadata(response)
            if isFederated { leaveFederation(retainSession: true) }
            snapshot = workspace
            if topologyKey != nil {
                cacheHubTopology(workspace)
            }
        }
        preferences = validatedPreferences(preferences, for: snapshot)
        cacheNeedsRepair = false; canSave = true; persistenceError = nil
        if snapshot != workspace || preferences != next { persist(.all) }
        markConnectionRecovered()
        if accepted, let client = macClient {
            await updateDirectRoute(for: client, endpoints: response.directEndpoints, generation: generation)
        }
    }
    public func retrySavingRemoteCache() async throws {
        guard isRemote, canSave, !cacheNeedsRepair, let remotePersistence else { throw MacError.server("请先修复手机缓存。") }
        guard !creatingTask else { throw MacError.server("请等待任务创建完成。") }
        let generation = connectionGeneration
        pendingPreferences?.cancel()
        pendingPreferences = nil
        try await enqueue(.all, on: remotePersistence).value
        guard generation == connectionGeneration else { throw MacError.disconnected }
    }
    @discardableResult public func command(_ name: String, input: JSONValue = [:], requestID: String = UUID().uuidString) async throws -> JSONValue {
        return try await routedCommand(name, input: input) { client, wire in
            try await client.command(name, input: wire, requestID: requestID)
        }.result
    }
    @discardableResult public func command<Result: Decodable & Sendable>(
        _ name: String, input: JSONValue = [:], requestID: String = UUID().uuidString,
        as type: Result.Type = Result.self
    ) async throws -> Result {
        return try await routedCommand(name, input: input) { client, wire in
            try await client.command(name, input: wire, requestID: requestID, as: type)
        }.result
    }
    @discardableResult func performRemoteCommand<Response: WorkspaceCommandResponse>(
        applyingWorkspaceIf shouldApply: () -> Bool = { true },
        using execute: () async throws -> Response
    ) async throws -> Response {
        guard let client = macClient else { throw MacError.disconnected }
        let generation = connectionGeneration; let request = responseOrder.begin()
        let response = try await execute()
        guard macClient === client, generation == connectionGeneration else { throw MacError.disconnected }
        if !isFederated, shouldApply(), responseOrder.accept(response.sync, for: request) {
            if remoteInstanceID != response.sync?.instanceID {
                snapshotETag = nil
                remoteInstanceID = response.sync?.instanceID
            }
            applyRemote(response.workspace, updateSyncTime: false)
        }
        return response
    }
    @discardableResult public func createRemoteTask(_ draft: TaskCreationDraft) async throws -> String {
        guard let client = macClient else { throw MacError.disconnected }
        guard capabilities.contains("mobile:task-create") else { throw MacError.server("请先更新 Mac 手机连接服务，再新建任务。") }
        guard draft.deviceID == client.credentials.deviceID else { throw MacError.server("这次创建属于之前的配对。请先在 Mac 确认任务是否已创建。") }
        if let pending = preferences.pendingTaskCreation, pending != draft { throw MacError.server("请先确认上一次任务创建结果。") }
        // A failed local write prevents sending: otherwise a killed app could
        // lose the operation ID after the Mac has already committed the task.
        guard !creatingTask else { throw MacError.server("请等待任务创建完成。") }
        creatingTask = true
        let generation = connectionGeneration
        defer { if generation == connectionGeneration { creatingTask = false } }
        try await savePendingTaskCreation(draft)
        guard generation == connectionGeneration, macClient === client else { throw MacError.disconnected }
        try Task.checkCancellation()
        let response = try await performRemoteCommand(using: { try await client.command("mobile:task-create", input: draft.input) })
        // A newer snapshot may already contain a later edit or deletion. The
        // creation receipt is confirmed against its own response, without
        // replacing that newer workspace or retaining an already-satisfied draft.
        guard let id = response.result["taskId"].string, response.workspace.tasks.contains(where: { $0.id == id }) else {
            throw MacError.server("暂时无法确认任务结果，请重试确认。")
        }
        guard generation == connectionGeneration, macClient === client else { throw MacError.disconnected }
        try await savePendingTaskCreation(nil)
        return id
    }
    public func discardPendingTaskCreation() async throws {
        guard !creatingTask else { throw MacError.server("请等待任务创建完成。") }
        let generation = connectionGeneration
        creatingTask = true
        defer { if generation == connectionGeneration { creatingTask = false } }
        try await savePendingTaskCreation(nil)
    }
    private func savePendingTaskCreation(_ draft: TaskCreationDraft?) async throws {
        guard isRemote, canSave, let remotePersistence else { throw MacError.server("无法保存创建记录，请先恢复本地缓存。") }
        let generation = connectionGeneration
        var next = preferences
        next.pendingTaskCreation = draft
        try await enqueue(.journal, on: remotePersistence, preferences: next).value
        guard generation == connectionGeneration else { throw MacError.disconnected }
        // Preserve unrelated edits made while writing the operation ID.
        if storedPreferences.pendingTaskCreation != draft {
            withMutation(keyPath: \.preferences) { storedPreferences.pendingTaskCreation = draft }
        }
    }

    func cacheCloudProjects(_ projects: [CloudProjectRecord]) {
        guard storedSnapshot.cloudProjects != projects else { return }
        snapshot.cloudProjects = projects
        persist()
    }

    private func applyRemote(_ value: WorkspaceSnapshot, updateSyncTime: Bool = true) {
        if isFederated { leaveFederation(retainSession: true) }
        // Some bridges provide projects only via RPC. An explicit [] clears the list.
        var workspace = value.projectingStructuredChats()
        includePendingChats(in: &workspace)
        if workspace.cloudProjects == nil { workspace.cloudProjects = storedSnapshot.cloudProjects }
        let snapshotChanged = replaceSnapshot(workspace)
        if topologyKey != nil, !isUplink, snapshotChanged || primaryLastSyncedAt == nil {
            cacheHubTopology(workspace)
        }
        let firstSync = !hasCompletedInitialSync
        let hadFailure = connectionDiagnosis != nil || connectionError != nil || connectionStatus != "已连接"
        if snapshotChanged { snapshotETag = nil }
        let next = selectionNeedsValidation ? validatedPreferences(preferences, for: snapshot) : nil
        if let next, preferences != next { preferences = next }
        if snapshotChanged || firstSync { persist() }
        else if !failedWrites.isEmpty { persist(failedWrites) }
        selectionNeedsValidation = false
        markConnectionRecovered(updateSyncTime: updateSyncTime || snapshotChanged || firstSync || hadFailure)
    }
    private func markConnectionRecovered(updateSyncTime: Bool = true) {
        primaryFailed = false
        if primaryMacClient != nil, updateSyncTime || primaryLastSyncedAt == nil { primaryLastSyncedAt = .now }
        if connectionDiagnosis != nil {
            connectionLog.record("已恢复连接")
            connectionDiagnosis = nil
        }
        if lastConnectionFailure != nil { lastConnectionFailure = nil }
        if lastConnectionRestorationFailed { lastConnectionRestorationFailed = false }
        if !hasCompletedInitialSync { hasCompletedInitialSync = true }
        if updateSyncTime || lastSyncedAt == nil { lastSyncedAt = .now }
        if connectionStatus != "已连接" { connectionStatus = "已连接" }
        if connectionError != nil { connectionError = nil }
    }

    public func localizedConnectionStatus(in language: ResolvedAppLanguage) -> String {
        switch connectionStatus {
        case "自动直连": language.t("Direct hosts", zh: "自动直连")
        case "本地预览": language.t("Local Preview", zh: "本地预览")
        case "正在连接": language.t("Connecting", zh: "正在连接")
        case "无法恢复连接": language.t("Could Not Restore Connection", zh: "无法恢复连接")
        case "未连接 Mac": language.t("Not Connected to Mac", zh: "未连接 Mac")
        case "连接中断": language.t("Disconnected", zh: "连接中断")
        case "已连接": language.t("Connected", zh: "已连接")
        default: connectionStatus
        }
    }

    public func localizedConnectionDiagnosis(in language: ResolvedAppLanguage) -> ConnectionDiagnosis? {
        guard connectionDiagnosis != nil else { return nil }
        if lastConnectionRestorationFailed { return ConnectionDiagnosis.unreadablePairing(language: language) }
        if let lastConnectionFailure {
            return ConnectionDiagnosis.explain(
                lastConnectionFailure,
                language: language,
                isUplink: lastConnectionWasUplink,
                targetName: lastConnectionTargetName
            )
        }
        return connectionDiagnosis
    }
    private func validatedPreferences(_ value: Preferences, for workspace: WorkspaceSnapshot) -> Preferences {
        var next = value
        if !workspace.stages.contains(where: { $0.id == next.selectedStageID }), let first = workspace.stages.first { next.selectedStageID = first.id }
        if let host = next.selectedHostID, !workspace.hosts.contains(where: { $0.id == host }) { next.selectedHostID = nil }
        if workspace.tasks == storedSnapshot.tasks {
            next.focusedTaskIDs.removeAll { taskIndices[$0] == nil }
        } else {
            let ids = Set(workspace.tasks.lazy.map(\.id))
            next.focusedTaskIDs.removeAll { !ids.contains($0) }
        }
        return next
    }

    public init(initialSnapshot: WorkspaceSnapshot = PreviewData.workspace()) {
        let initialSnapshot = initialSnapshot.projectingStructuredChats()
        storedSnapshot = initialSnapshot
        storedPreferences = Preferences()
        hostIndices = Self.indices(initialSnapshot.hosts)
        sessionIndices = Self.indices(initialSnapshot.sessions)
        taskIndices = Self.indices(initialSnapshot.tasks)
        storedPreferences = validatedPreferences(storedPreferences, for: initialSnapshot)
        navigationPreferences = NavigationPreferences(storedPreferences)
        // Observe the pool's existing stream. A second subscription would double the
        // number of open connections on a direct Relay.
        federation.transport.events = { [weak self] client in
            try await client.openEventStream { [weak self] event in
                if event.isRemoteChatEvent || event.type == "hello" || event.type.hasPrefix("inbox") ||
                    event.type == "approvals" || event.type == "approvals.changed" ||
                    event.type == "workspace" || event.type == "workspace.changed" {
                    await self?.receivedChatEvent(event, from: client)
                }
            }
        }
    }

    public convenience init(persistence: any WorkspacePersistence) async {
        self.init(initialSnapshot: .empty)
        await restorePreview(from: persistence)
    }

    public func restorePreview(from disk: any WorkspacePersistence) async {
        guard !isRemote, !isRestoringCache, persistence == nil else { return }
        isRestoringCache = true
        canSave = false
        let generation = connectionGeneration
        let preview = PreviewData.workspace()
        var document = WorkspaceDocument(snapshot: preview)
        var failure: Error?
        do { if let loaded = try await disk.load(defaultSnapshot: preview) { document = loaded } }
        catch { failure = error }
        guard generation == connectionGeneration else { return }
        persistence = disk
        document.preferences.terminalSize = min(24, max(10, document.preferences.terminalSize))
        snapshot = document.snapshot.projectingStructuredChats()
        preferences = validatedPreferences(document.preferences, for: snapshot)
        isRestoringCache = false
        if let failure { persistenceError = "无法读取本地数据，原文件已保留。\n\(failure.localizedDescription)" }
        else { canSave = true }
    }

    public var focusedTasks: [WorkTask] {
        let tasks = workTasks
        return navigationPreferences.focusedTaskIDs.compactMap { id in taskIndices[id].map { tasks[$0] } }
    }

    public func host(_ id: String?) -> Host? {
        let rows = hosts
        if let id, let index = hostIndices[id] { return rows[index] }
        if let retainedSession, id == retainedSession.host.id { return retainedSession.host }
        return nil
    }

    public func session(_ id: String?) -> TerminalSession? {
        let rows = sessions
        if let retainedSession, id == retainedSession.session.id { return retainedSession.session }
        return id.flatMap { sessionIndices[$0] }.map { rows[$0] }
    }
    public func hostForTask(_ task: WorkTask) -> Host? { host(task.hostID ?? session(task.sessionID)?.hostID) }
    public func tasks(in stageID: String? = nil) -> [WorkTask] {
        let hostID = navigationPreferences.selectedHostID
        if stageID == nil, hostID == nil { return workTasks }
        let sessions = hostID == nil ? [] : self.sessions
        return workTasks.filter { task in
            guard stageID == nil || task.stageID == stageID else { return false }
            guard let hostID else { return true }
            if let owner = task.hostID { return owner == hostID }
            guard let id = task.sessionID, let index = sessionIndices[id] else { return false }
            return sessions[index].hostID == hostID
        }
    }
    /// Tasks across every stage that are blocked on the user: the Mac flagged
    /// them, or their Agent session is waiting for a confirmation.
    public var attentionTasks: [WorkTask] {
        tasks().filter { $0.completed != true && ($0.needsAttention || ["waiting", "waiting_permission"].contains(session($0.sessionID)?.state ?? "")) }
            .sorted { $0.updatedAt > $1.updatedAt }
    }
    public func moveStage(_ offset: Int) {
        guard !snapshot.stages.isEmpty else { return }
        let current = snapshot.stages.firstIndex { $0.id == preferences.selectedStageID } ?? 0
        let index = (current + offset % snapshot.stages.count + snapshot.stages.count) % snapshot.stages.count
        preferences.selectedStageID = snapshot.stages[index].id
    }
    public func isFocused(_ taskID: String) -> Bool { navigationPreferences.focusedTaskIDs.contains(taskID) }
    public func toggleFocus(_ taskID: String) {
        guard taskIndices[taskID] != nil else { return }
        if isFocused(taskID) { preferences.focusedTaskIDs.removeAll { $0 == taskID } }
        else { preferences.focusedTaskIDs.append(taskID) }
    }
    public func setTerminalSize(_ text: String) -> Bool {
        guard let value = Int(text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return false }
        preferences.terminalSize = min(24, max(10, value))
        return true
    }
    @discardableResult public func addHost(name: String, address: String, username: String, port: String) throws -> Host {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let username = username.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !address.isEmpty, !username.isEmpty, let port = Int(port), (1...65535).contains(port),
              !address.contains(where: \.isWhitespace), !username.contains(where: \.isWhitespace) else { throw WorkspaceError.invalidHost }
        guard !snapshot.hosts.contains(where: { $0.address.lowercased() == address.lowercased() && $0.username == username && $0.port == port }) else { throw WorkspaceError.duplicateHost }
        let host = Host(id: UUID().uuidString, name: name, address: address, username: username, port: port, online: true)
        snapshot.hosts.append(host)
        persist()
        return host
    }
    public func removeHost(_ id: String) {
        var next = snapshot
        next.hosts.removeAll { $0.id == id }
        // Keep sessions and tasks for history; opening a missing host fails explicitly.
        for index in next.bots.indices {
            next.bots[index].hostIDs.removeAll { $0 == id }
            if next.bots[index].runHostID == id { next.bots[index].runHostID = nil }
        }
        let changed = replaceSnapshot(next)
        if preferences.selectedHostID == id { preferences.selectedHostID = nil }
        if changed { persist() }
    }
    public func requireSession(for task: WorkTask) throws -> TerminalSession {
        guard let session = session(task.sessionID) else { throw WorkspaceError.missingSession }
        try validateHost(session.hostID)
        return session
    }
    public func validateHost(_ id: String) throws {
        guard let host = host(id) else { throw WorkspaceError.missingHost }
        guard host.online else { throw WorkspaceError.offlineHost }
    }
    /// The store's terminal creation endpoints accept only PTY transports. In
    /// particular, openSession must never forward "structured_chat" to session:create.
    public enum TerminalKind: String, Sendable {
        case tmux, shell

        var modelKind: MoshiCore.SessionKind { self == .tmux ? .tmux : .shell }

        init(_ kind: MoshiCore.SessionKind) throws {
            guard let transport = Self(rawValue: kind.rawValue) else { throw WorkspaceError.invalidSession }
            self = transport
        }

        static func == (lhs: MoshiCore.SessionKind, rhs: Self) -> Bool { lhs == rhs.modelKind }
    }

    /// The unqualified kind in WorkspaceStore.openSession is a terminal kind.
    public typealias SessionKind = TerminalKind

    // Keep callers passing a stored MoshiCore.SessionKind source-compatible.
    // Contextual .tmux and .shell should resolve to the terminal overloads.
    @_disfavoredOverload
    @discardableResult public func openSession(
        hostID: String, name: String, directory: String, kind: MoshiCore.SessionKind, existing: Bool = false,
        backend: String? = nil, target: String? = nil
    ) async throws -> TerminalSession {
        try await openSession(hostID: hostID, name: name, directory: directory, kind: TerminalKind(kind),
                              existing: existing, backend: backend, target: target)
    }

    @_disfavoredOverload
    @discardableResult public func createSession(
        hostID: String, name: String, directory: String, kind: MoshiCore.SessionKind
    ) throws -> TerminalSession {
        try createSession(hostID: hostID, name: name, directory: directory, kind: TerminalKind(kind))
    }

    @discardableResult public func createSession(hostID: String, name: String, directory: String, kind: TerminalKind) throws -> TerminalSession {
        try validateHost(hostID)
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let directory = directory.trimmingCharacters(in: .whitespacesAndNewlines)
        if kind == .tmux {
            guard name.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil,
                  directory.isEmpty || directory.hasPrefix("/") || directory.hasPrefix("~/") else { throw WorkspaceError.invalidSession }
            guard !snapshot.sessions.contains(where: { $0.hostID == hostID && $0.kind == .tmux && $0.name == name }) else { throw WorkspaceError.duplicateSession }
        }
        let session = TerminalSession(id: UUID().uuidString, hostID: hostID, name: kind == .shell ? "普通终端" : name, kind: kind.modelKind, directory: directory.isEmpty ? "~" : directory)
        snapshot.sessions.append(session)
        persist()
        return session
    }
    public func renameTask(_ id: String, title: String) throws {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { throw WorkspaceError.emptyName }
        guard let index = taskIndices[id], snapshot.tasks[index].title != title else { return }
        var task = snapshot.tasks[index]
        task.title = title
        task.updatedAt = .now
        snapshot.tasks[index] = task
        persist()
    }
    public func deleteTask(_ id: String) {
        let exists = taskIndices[id] != nil
        if exists { snapshot.tasks.removeAll { $0.id == id } }
        if isFocused(id) { preferences.focusedTaskIDs.removeAll { $0 == id } }
        if exists { persist() }
    }
    @discardableResult public func createBot(name: String, symbol: String, responsibility: String, runHostID: String?, hostIDs: [String]) throws -> Bot {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { throw WorkspaceError.emptyName }
        guard runHostID == nil || host(runHostID) != nil, hostIDs.allSatisfy({ host($0) != nil }) else { throw WorkspaceError.missingHost }
        let bot = Bot(id: UUID().uuidString, name: name, symbol: symbol, responsibility: responsibility, runHostID: runHostID, hostIDs: Array(Set(hostIDs)).sorted())
        snapshot.bots.append(bot)
        persist()
        return bot
    }
    public func savePreviewMessage(_ text: String, botID: String) throws {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw WorkspaceError.emptyMessage }
        guard snapshot.bots.contains(where: { $0.id == botID }) else { return }
        snapshot.messages.append(ChatMessage(id: UUID().uuidString, botID: botID, author: .user, text: text, createdAt: .now))
        persist()
    }
    public func isConversationPinned(_ id: String) -> Bool {
        navigationPreferences.pinnedConversationIDs?.contains(id) == true
    }
    public func toggleConversationPinned(_ id: String) {
        var ids = preferences.pinnedConversationIDs ?? []
        if let index = ids.firstIndex(of: id) { ids.remove(at: index) }
        else { ids.insert(id, at: 0) }
        preferences.pinnedConversationIDs = ids.isEmpty ? nil : ids
    }
    private var activeDisk: (any WorkspacePersistence)? { isRemote ? remotePersistence : persistence }

    private func schedulePreferences() {
        guard canSave, activeDisk != nil else { return }
        pendingPreferences?.cancel()
        pendingPreferences = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
            self?.drainPreferences()
        }
    }

    private func drainPreferences() {
        guard let pendingPreferences else { return }
        pendingPreferences.cancel()
        self.pendingPreferences = nil
        persist(.preferences)
    }

    private func drainSnapshot() {
        guard let pendingSnapshot else { return }
        pendingSnapshot.cancel()
        self.pendingSnapshot = nil
        if canSave, let disk = activeDisk { enqueue(.snapshot, on: disk) }
    }

    private func drainPendingWrites() {
        drainSnapshot()
        drainPreferences()
    }

    /// A lifecycle boundary must not leave the latest edit waiting for a timer.
    public func flushPersistence() async {
        flushTopology()
        drainPendingWrites()
        _ = await writeTail?.result
    }

    private func persist(_ changes: WorkspaceChanges = .snapshot) {
        guard canSave, let disk = activeDisk else { return }
        var parts = changes
        if creatingTask { parts.remove(.journal) }
        // Coalesce only replaceable snapshots, before the FIFO captures the
        // document. Journal and queue commits must still wait for durable I/O.
        if parts == .snapshot, let file = disk as? FileWorkspacePersistence, file.asyncWrites {
            guard pendingSnapshot == nil else { return }
            pendingSnapshot = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
                self?.drainSnapshot()
            }
        } else if !parts.isEmpty {
            enqueue(parts, on: disk)
        }
    }

    // A standalone Chat page and the warm pool may have different models for
    // the same pane. Only one of them may reserve or dispatch its queue head.
    public func deliveringMessage(in scope: ConversationScope) -> String? {
        deliveries[scope.session.storageKey]?.id
    }

    public func claimAgentDelivery(in scope: ConversationScope, message: QueuedAgentMessage) -> AgentDelivery? {
        let key = scope.session.storageKey
        guard deliveries[key] == nil, scope.session == conversationScope(scope.sessionID),
              message.matches(scope), message.failure == nil, message.movingToDraft != true else { return nil }
        let lease = AgentDelivery(key: key, id: message.id)
        deliveries[key] = lease
        return lease
    }

    public func markDispatched(_ lease: AgentDelivery) -> Bool {
        guard deliveries[lease.key] == lease else { return false }
        deliveries[lease.key]?.dispatched = true
        return true
    }

    public func endAgentDelivery(_ lease: AgentDelivery) {
        if deliveries[lease.key]?.token == lease.token { deliveries[lease.key] = nil }
    }

    private func detachAgentQueues() {
        let unsent = deliveries.values.filter { !$0.dispatched }
        if !unsent.isEmpty, canSave, let disk = activeDisk {
            // Ordered behind the reservation on the original disk, even when
            // detach races the save. Sent requests must remain uncertain.
            enqueue(.preferences, on: disk, queueEdit: { preferences in
                for lease in unsent {
                    guard let head = preferences.agentMessageQueues?[lease.key]?.messages.first,
                          head.id == lease.id, head.failure == AgentMessageQueue.unconfirmedDelivery else { continue }
                    preferences.agentMessageQueues?[lease.key]?.retry(lease.id)
                }
            })
        }
        deliveries = [:]
        queueState = QueueState()
    }

    /// Apply on the same FIFO as all preference snapshots. Uncommitted edits
    /// are invisible even to a concurrent observer attempting auto-delivery.
    public func commitAgentQueue(
        in scope: ConversationScope, delivery: AgentDelivery? = nil,
        _ edit: @escaping @MainActor (inout AgentMessageQueue) throws -> Void
    ) async throws {
        guard let client = client(forSessionID: scope.sessionID), conversationScope(scope.sessionID) == scope.session else {
            throw MacError.disconnected
        }
        guard canSave, let disk = activeDisk else { throw MacError.server("无法保存队列，请先恢复手机缓存。") }
        let fingerprint = client.credentials.fingerprint
        let key = scope.session.storageKey
        let active = deliveries[key]
        if let delivery, active?.token != delivery.token { throw CancellationError() }
        try await enqueue(.preferences, on: disk, queueEdit: { preferences in
            var queues = preferences.agentMessageQueues ?? [:]
            var queue = queues[key] ?? AgentMessageQueue(macFingerprint: fingerprint)
            guard queue.macFingerprint == fingerprint else { throw MacError.disconnected }
            if queues[key] == nil, let legacy = queues[scope.sessionID], legacy.macFingerprint == fingerprint {
                queues.removeValue(forKey: scope.sessionID)
                queue = legacy
                queue.lastSentSequence = nil
            }
            let head = queue.messages.first
            try edit(&queue)
            if let active, delivery == nil, active.id == head?.id, queue.messages.first != head {
                throw CancellationError()
            }
            queues[key] = queue.messages.isEmpty && queue.lastSentSequence == nil ? nil : queue
            preferences.agentMessageQueues = queues.isEmpty ? nil : queues
        }).value
        // Success belongs to the captured pairing. Reporting failure after
        // detach would leave the caller holding an already enqueued draft.
    }

    /// Establish FIFO order *before* leaving MainActor. Actor mailboxes alone
    /// cannot order independently scheduled tasks, even for the same disk.
    @discardableResult private func enqueue(
        _ parts: WorkspaceChanges, on disk: any WorkspacePersistence, preferences: Preferences? = nil,
        queueEdit: (@MainActor (inout Preferences) throws -> Void)? = nil
    ) -> Task<Void, Error> {
        if parts.contains(.snapshot) {
            // A full save (including an explicit retry) supersedes the timer.
            pendingSnapshot?.cancel()
            pendingSnapshot = nil
        }
        let captured = WorkspaceDocument(snapshot: hubSnapshot ?? snapshot, preferences: preferences ?? self.preferences)
        let task = Task { [weak self, previous = writeTail, generation = connectionGeneration, queueState] in
            _ = await previous?.result
            // Rebase snapshots captured while an earlier transaction was waiting on disk.
            var document = captured
            document.preferences.agentMessageQueues = queueState.committed
            try queueEdit?(&document.preferences)
            do {
                try await disk.save(document, changes: parts)
                if queueEdit != nil { queueState.committed = document.preferences.agentMessageQueues }
                guard let self, self.connectionGeneration == generation else { return }
                if queueEdit != nil, self.storedPreferences.agentMessageQueues != queueState.committed {
                    self.withMutation(keyPath: \.preferences) {
                        self.storedPreferences.agentMessageQueues = queueState.committed
                        self.queuesRevision &+= 1
                    }
                }
                self.failedWrites.subtract(parts)
                if self.failedWrites.isEmpty { self.persistenceError = nil }
            } catch {
                if let self, self.connectionGeneration == generation {
                    self.failedWrites.formUnion(parts)
                    self.persistenceError = "无法保存修改：\(error.localizedDescription)"
                }
                throw error
            }
        }
        writeTail = task
        return task
    }
}

// MARK: - Automatic Hub / Space transitions

extension WorkspaceStore {
    /// The catalog has already verified the owner signature, device grant and allowed host scope.
    public func configureFederation(catalog: NodeCatalog, discovery: SpaceDiscoverySnapshot) async {
        guard let account = catalog.account else {
            if federation.scope != nil { removeFederation() }
            return
        }
        let identity = [account.relayURL.absoluteString, account.spaceID, account.clientID,
                        account.ownerPublicKey.base64EncodedString(), primaryMacClient?.pairingCacheKey ?? ""]
        let scope = SHA256.hash(data: Data(identity.joined(separator: "|").utf8)).map { String(format: "%02x", $0) }.joined()
        if primaryMacClient == nil, federation.scope != scope {
            guard !isRestoringCache else { return }
            // Space-only enrollment has one preferences file independent of roster order.
            let disk = FileWorkspacePersistence(url: URL.applicationSupportDirectory.appending(path: "Moshi/space-\(scope).json"),
                                                asyncWrites: true)
            detach()
            let generation = connectionGeneration
            isRemote = true
            isRestoringCache = true
            remotePersistence = disk
            do {
                let document = try await disk.load(defaultSnapshot: .empty)
                guard connectionGeneration == generation else { return }
                if let document { preferences = document.preferences }
                canSave = true
            } catch {
                guard connectionGeneration == generation else { return }
                persistenceError = error.localizedDescription
            }
            isRestoringCache = false
        }
        guard !Task.isCancelled else { return }
        configureFederation(scope: scope, nodes: catalog.uplinkNodes, discovery: discovery) { node in
            try catalog.makeClient(for: node.id)
        }
    }

    func configureFederation(scope: String, nodes: [PairedNode], discovery: SpaceDiscoverySnapshot,
                             defaults: UserDefaults = .standard, makeClient: @escaping (PairedNode) throws -> MacClient) {
        let scopeChanged = federation.scope != scope
        let addedHost = nodes.contains { !federation.nodes.contains($0) }
        if scopeChanged {
            if isFederated { leaveFederation(retainSession: false) }
            retainedSession = nil
            flushTopology()
            federationDefaults = defaults
            topologyKey = "elo.hostTopology.v1." + scope
            savedTopology = topologyKey.flatMap { defaults.data(forKey: $0) }
                .flatMap { try? JSONDecoder().decode(FederatedTopologyCache.self, from: $0) }
            topologyCache = savedTopology ?? .init()
        }
        // The first signed roster can arrive after the Hub snapshot. Do not overwrite newer
        // direct projections with the on-disk Hub document on a cold launch.
        if scopeChanged || addedHost, primaryMacClient != nil, !isFederated, !snapshot.hosts.isEmpty {
            if savedTopology == nil || primaryLastSyncedAt != nil {
                topologyCache.recordHub(snapshot, name: macName)
            } else if nodes.contains(where: { $0.uplinkHostID.map { topologyCache.hosts[$0] == nil } == true }) {
                var disk = FederatedTopologyCache()
                disk.recordHub(snapshot, name: macName)
                topologyCache.hosts.merge(disk.hosts) { current, _ in current }
            }
        }
        if let retainedSession, !nodes.contains(retainedSession.node) { self.retainedSession = nil }
        federation.onUpdate = { [weak self] in self?.publishFederation() }
        topologyCache.restrictToRoster(Set(nodes.compactMap(\.uplinkHostID)))
        federation.configure(scope: scope, nodes: nodes, discovery: discovery, makeClient: makeClient)
        saveTopology()
        if primaryMacClient == nil || primaryFailed { beginFederation() }
    }

    public func updateFederationPresence(_ value: SpaceDiscoverySnapshot, returned: String? = nil) {
        if let retainedSession, let uid = retainedSession.node.uplinkHostID,
           value.lastSnapshotSeq != nil, value.discoveredHost(for: uid)?.isCoreReadyOnline != true {
            self.retainedSession = nil
        }
        federation.updatePresence(value, returned: returned)
    }

    public func beginFederation() {
        guard !isFederated, federation.scope != nil, !isRestoringCache,
              primaryMacClient == nil || !federation.nodes.isEmpty && (primaryFailed || primaryLastSyncedAt == nil) else { return }
        hubSnapshot = snapshot
        chatHealth.removeAll()
        hubCapabilities = capabilities
        snapshotETag = nil
        snapshotRefreshRequested = false
        eventCapabilityUpdates?.yield(false)
        isEventStreamConnected = false
        isRemote = true
        connectionError = nil
        connectionDiagnosis = nil
        connectionStatus = "自动直连"
        federation.activate()
    }

    private func publishFederation() {
        guard isFederated else { return }
        let snapshots = federation.workers.compactMapValues { worker -> MacSnapshotResponse? in
            guard var response = worker.snapshot else { return nil }
            response.workspace = response.workspace.projectingStructuredChats()
            return response
        }
        let output = FederatedSnapshotBuilder.build(
            primaryName: primaryMacClient == nil ? nil : macName, nodes: federation.nodes,
            discovery: federation.discovery, snapshots: snapshots,
            inboxes: federation.workers.compactMapValues { $0.inbox?.applying($0.pendingInboxActions) },
            cache: &topologyCache)
        federatedOutput = output
        var clients: [String: MacClient] = [:]
        for uid in snapshots.keys { clients[topologyCache.hostID(for: uid)] = federation.uplinkClients[uid] }
        if clients.count != federatedClientsByHostID.count || clients.contains(where: { federatedClientsByHostID[$0.key] !== $0.value }) {
            chatHealth = chatHealth.filter { clients[$0.key] != nil && clients[$0.key] === federatedClientsByHostID[$0.key] }
            federatedClientsByHostID = clients
        }
        let union = Set(snapshots.values.flatMap(\.capabilities)).sorted()
        if capabilities != union { capabilities = union }
        var workspace = output.workspace
        includePendingChats(in: &workspace)
        snapshot = workspace
        if federatedInbox?.items != output.inbox?.items { inboxRevision &+= 1 }
        if federatedInbox != output.inbox { federatedInbox = output.inbox }
        if let latest = snapshots.keys.compactMap({ federation.status[$0]?.lastSync }).max(), lastSyncedAt != latest {
            lastSyncedAt = latest
            hasCompletedInitialSync = true
        }
        saveTopology()
    }

    /// Keep the visible PTY and chat bound to their original Core until the screen closes.
    public func setActiveSession(_ id: String?) {
        activeSessionID = id
        if id != retainedSession?.session.id { retainedSession = nil }
    }

    private func leaveFederation(retainSession: Bool) {
        chatHealth.removeAll()
        if retainSession, let activeSessionID, let session = session(activeSessionID),
           let host = host(session.hostID), let uid = host.uplinkHostID, let worker = federation.workers[uid],
           let node = federation.nodes.first(where: { $0.uplinkHostID == uid }) {
            retainedSession = FederatedSessionRoute(node: node, host: host, session: session, wire: wireSession(session),
                                                    client: worker.client, capabilities: worker.snapshot?.capabilities ?? [])
        } else if !retainSession { retainedSession = nil }
        federation.deactivate()
        federatedClientsByHostID = [:]
        federatedInbox = nil
        federatedOutput = .init()
        if let hubSnapshot { snapshot = hubSnapshot }
        hubSnapshot = nil
        if capabilities.contains("mobile:events") { eventCapabilityUpdates?.yield(true) }
    }

    public func removeFederation() {
        if primaryMacClient == nil { detach(); return }
        if isFederated {
            capabilities = hubCapabilities
            leaveFederation(retainSession: false)
            lastSyncedAt = primaryLastSyncedAt
            connectionStatus = "正在连接"
        }
        retainedSession = nil
        topologyWrite?.cancel()
        if let topologyKey { federationDefaults.removeObject(forKey: topologyKey) }
        topologyKey = nil
        savedTopology = nil
        topologyCache = .init()
        federation.reset(primary: primaryMacClient)
    }

    private func resetFederation() {
        chatHealth.removeAll()
        pendingChats.removeAll()
        lastChatCreation = nil
        flushTopology()
        topologyKey = nil
        savedTopology = nil
        topologyCache = .init()
        retainedSession = nil
        activeSessionID = nil
        primaryLastSyncedAt = nil
        primaryLatencyMs = nil
        primaryFailed = false
        hubSnapshot = nil
        hubCapabilities = []
        federatedClientsByHostID = [:]
        federatedInbox = nil
        federatedOutput = .init()
        federation.reset(primary: nil)
    }

    private func cacheHubTopology(_ workspace: WorkspaceSnapshot) {
        topologyCache.recordHub(workspace, name: macName)
        topologyCache.restrictToRoster(Set(federation.nodes.compactMap(\.uplinkHostID)))
        saveTopology()
    }

    public func cacheSessionTitles(_ titles: [String: String]) {
        guard topologyKey != nil else { return }
        topologyCache.recordTitles(titles, sessions: sessions)
        saveTopology()
    }

    func applySessionTitle(_ title: String?, to target: TerminalSession, confirmed: Bool) {
        guard let current = session(target.id), current.hostID == target.hostID,
              current.conversationKey == target.conversationKey else { return }
        if retainedSession?.session.id == target.id {
            retainedSession?.session.title = title
            retainedSession?.wire.title = title
        } else if let index = sessionIndices[target.id] {
            snapshot.sessions[index].title = title
        }
        guard confirmed else { return }
        invalidateMobileActivityPreviews()
        if let uid = host(target.hostID)?.uplinkHostID {
            topologyCache.hosts[uid]?.setTitle(title, for: target)
            // A cleared title must also disappear from a former Hub ID retained by a board task.
            if let key = target.conversationKey, let hubSnapshot {
                for alias in hubSnapshot.sessions where alias.hostID == target.hostID && alias.conversationKey == key {
                    topologyCache.hosts[uid]?.setTitle(title, for: alias)
                }
            }
            saveTopology()
            // A sibling publishing its workspace must not restore this worker's pre-rename title.
            if let worker = federation.workers[uid], let raw = federatedOutput.wireSessions[target.id],
               let index = worker.snapshot?.workspace.sessions.firstIndex(where: { $0.id == raw }) {
                worker.snapshot?.workspace.sessions[index].title = title
            }
        }
        if !isFederated, retainedSession?.session.id != target.id {
            snapshotETag = nil
            persist()
        }
    }

    private func saveTopology() {
        guard topologyKey != nil, topologyWrite == nil, topologyCache != savedTopology else { return }
        topologyWrite = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
            self?.flushTopology()
        }
    }

    private func flushTopology() {
        topologyWrite?.cancel()
        topologyWrite = nil
        guard let topologyKey, topologyCache != savedTopology else { return }
        topologyCache.trim(sessions: sessions)
        if let bytes = try? JSONEncoder().encode(topologyCache) {
            federationDefaults.set(bytes, forKey: topologyKey)
            savedTopology = topologyCache
        }
    }
}

// MARK: - Structured chats on the primary Hub and individual Cores

extension WorkspaceStore {
    /// Supply the canonical host to the same router used by files and Git. It translates
    /// hostId for a direct Core and applies replies only to the owning worker.
    @discardableResult public func command(
        _ name: String, input: JSONValue = [:], targetHostID: String,
        requestID: String = UUID().uuidString
    ) async throws -> JSONValue {
        try await command(name, input: input, targetHostID: targetHostID, requestID: requestID, as: JSONValue.self)
    }

    @discardableResult public func command<Result: Decodable & Sendable>(
        _ name: String, input: JSONValue = [:], targetHostID: String,
        requestID: String = UUID().uuidString, as type: Result.Type
    ) async throws -> Result {
        guard !targetHostID.isEmpty, case .object(var fields) = input else { throw WorkspaceError.offlineHost }
        fields["hostID"] = nil
        if ["remote-chat:snapshot", "remote-chat:models", "remote-chat:list", "mobile:server-info"].contains(name) {
            guard let owner = client(forHostID: targetHostID) else { throw WorkspaceError.offlineHost }
            let generation = connectionGeneration
            fields["hostId"] = .string(wireHostID(targetHostID))
            let value = try await owner.chatRead(name, input: .object(fields), requestID: requestID,
                                                core: isFederated || owner.isUplink, as: type)
            guard connectionGeneration == generation, client(forHostID: targetHostID) === owner else {
                throw MacError.disconnected
            }
            return value
        }
        fields["hostId"] = .string(targetHostID)
        return try await command(name, input: .object(fields), requestID: requestID, as: type)
    }

    public func chatHostHealth(forHostID id: String) -> RemoteChatHostHealth? {
        guard host(id)?.online == true, supports(command: "mobile:server-info", forHostID: id) else { return nil }
        return chatHealth[id]
    }

    public func refreshChatHostHealth(forHostID id: String) async {
        guard let owner = client(forHostID: id), host(id)?.online == true,
              supports(command: "mobile:server-info", forHostID: id) else { return }
        let generation = connectionGeneration
        let info = try? await command("mobile:server-info", targetHostID: id, as: ServerInfo.self)
        guard !Task.isCancelled, generation == connectionGeneration, client(forHostID: id) === owner else { return }
        if chatHealth[id] != info?.chatHost { chatHealth[id] = info?.chatHost }
    }

    private func receivedChatEvent(_ event: MacPushEvent, from client: MacClient? = nil) {
        if let client {
            guard isFederated, let uid = federation.uplinkClients.first(where: { $0.value === client })?.key else { return }
            if event.type == "approvals" || event.type == "approvals.changed" {
                inboxRevision &+= 1
                return // HostClientPool handles the workspace invalidation.
            }
            if event.type == "workspace" || event.type == "workspace.changed" {
                // The pool already invalidates the workspace. A streaming token
                // may only change the chat version and leave all rows identical.
                if let activeSessionID, self.client(forSessionID: activeSessionID) === client { workspaceRevision &+= 1 }
                return
            }
            if event.type != "hello" { federation.refresh(uid, invalidating: true) }
            if event.type.hasPrefix("inbox") { inboxRevision &+= 1; return }
            if let activeSessionID, self.client(forSessionID: activeSessionID) !== client { return }
        }
        if let chatID = event.chatId, let current = session(activeSessionID)?.resolvedChatID, current != chatID { return }
        remoteChatEventVersion &+= 1
    }

    public func createRemoteChat(hostID: String, input: JSONValue) async throws
        -> (session: TerminalSession, result: RemoteChatCreateResponse) {
        guard supports(command: "remote-chat:create", forHostID: hostID) else { throw WorkspaceError.offlineHost }
        let response = try await command("remote-chat:create", input: input, targetHostID: hostID,
                                         as: RemoteChatCreateResponse.self)
        guard !response.chat.id.isEmpty else { throw MacError.invalidResponse }
        var created: TerminalSession
        if let current = sessions.first(where: { $0.hostID == hostID && $0.resolvedChatID == response.chat.id }) {
            created = current
        } else {
            created = response.chat.asTerminalSession(hostID: hostID)
            if let existing = session(created.id), existing.hostID != hostID {
                guard let uid = host(hostID)?.uplinkHostID else { throw WorkspaceError.invalidSession }
                created.id = "uplink:\(uid):\(created.id)"
            }
            // A deferred launch may return the preceding workspace through several
            // command replies, including a sibling Core's first refresh.
            pendingChats[created.id] = created
            snapshot.sessions.append(created)
        }
        lastChatCreation = (created.id, response)
        return (created, response)
    }

    /// Carry the first message's delivery status across the New Work dismissal.
    public func takeRemoteChatCreation(for sessionID: String) -> RemoteChatCreateResponse? {
        guard lastChatCreation?.sessionID == sessionID else { return nil }
        defer { lastChatCreation = nil }
        return lastChatCreation?.result
    }

    private func includePendingChats(in workspace: inout WorkspaceSnapshot) {
        guard !pendingChats.isEmpty else { return }
        for (id, chat) in pendingChats {
            if workspace.sessions.contains(where: { $0.id == id || ($0.hostID == chat.hostID && $0.resolvedChatID == chat.chatID) }) {
                pendingChats[id] = nil
            } else if workspace.hosts.contains(where: { $0.id == chat.hostID && $0.online }) {
                workspace.sessions.append(chat)
            }
        }
    }

    public func renameRemoteChat(_ session: TerminalSession, title: String) async throws {
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let chatID = session.resolvedChatID, !chatID.isEmpty,
              self.session(session.id)?.hostID == session.hostID else { throw WorkspaceError.invalidSession }
        let generation = connectionGeneration
        applySessionTitle(name, to: session, confirmed: false)
        do {
            let result = try await command("remote-chat:rename", input: ["chatId": .string(chatID), "title": .string(name)],
                                           targetHostID: session.hostID)
            let confirmed = result["chat"]["title"].string ?? name
            applySessionTitle(confirmed, to: session, confirmed: true)
            pendingChats[session.id]?.title = confirmed
        } catch {
            if generation == connectionGeneration, self.session(session.id)?.title == name {
                applySessionTitle(session.title, to: session, confirmed: false)
            }
            throw error
        }
    }

    public func removeRemoteChat(_ session: TerminalSession, delete: Bool) async throws {
        guard let chatID = session.resolvedChatID, !chatID.isEmpty,
              self.session(session.id)?.hostID == session.hostID else { throw WorkspaceError.invalidSession }
        var fields: [String: JSONValue] = ["chatId": .string(chatID)]
        if !delete { fields["archived"] = true }
        try await command(delete ? "remote-chat:delete" : "remote-chat:archive",
                          input: .object(fields), targetHostID: session.hostID)
        pendingChats[session.id] = nil
        if lastChatCreation?.sessionID == session.id { lastChatCreation = nil }
        snapshot.sessions.removeAll { $0.id == session.id && $0.hostID == session.hostID }
        if let uid = host(session.hostID)?.uplinkHostID, let worker = federation.workers[uid] {
            worker.snapshot?.workspace.sessions.removeAll { $0.resolvedChatID == chatID }
        }
    }
}
