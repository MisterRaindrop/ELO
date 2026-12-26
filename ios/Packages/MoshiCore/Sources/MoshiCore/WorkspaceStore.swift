import Foundation
import Observation

@MainActor public protocol WorkspacePersistence {
    func load() throws -> WorkspaceDocument?
    func save(_ document: WorkspaceDocument) throws
}

@MainActor public protocol RecoverableWorkspacePersistence: WorkspacePersistence {
    func rebuild(_ document: WorkspaceDocument) throws
    func recoveryBackups() throws -> [URL]
}

@MainActor public final class FileWorkspacePersistence: RecoverableWorkspacePersistence {
    public let url: URL
    public let asyncWrites: Bool
    private let writeQueue: DispatchQueue
    private var pendingDocument: WorkspaceDocument?
    private var pendingGeneration: UInt64 = 0
    private var scheduledWorkItem: DispatchWorkItem?
    private var lastAsyncWriteError: Error?

    public init(url: URL, asyncWrites: Bool = false) {
        self.url = url
        self.asyncWrites = asyncWrites
        self.writeQueue = DispatchQueue(label: "com.moshi.workspace-persistence", qos: .utility)
    }

    public func load() throws -> WorkspaceDocument? {
        flush()
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let document = try JSONDecoder().decode(WorkspaceDocument.self, from: Data(contentsOf: url))
        guard document.version == 1 else { throw WorkspaceError.incompatibleDocument }
        return document
    }

    public func save(_ document: WorkspaceDocument) throws {
        guard asyncWrites else {
            try saveImmediate(document)
            return
        }
        pendingGeneration &+= 1
        let generation = pendingGeneration
        pendingDocument = document
        scheduledWorkItem?.cancel()
        let targetURL = url
        let work = DispatchWorkItem { [weak self] in
            do {
                try Self.writeAtomically(document, to: targetURL)
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.pendingGeneration == generation else { return }
                    self.pendingDocument = nil
                    self.scheduledWorkItem = nil
                    self.lastAsyncWriteError = nil
                }
            } catch {
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.pendingGeneration == generation else { return }
                    self.lastAsyncWriteError = error
                }
            }
        }
        scheduledWorkItem = work
        writeQueue.asyncAfter(deadline: .now() + .milliseconds(150), execute: work)
    }

    /// Writes immediately and synchronously on the caller's thread (draining any queued async write first).
    public func saveImmediate(_ document: WorkspaceDocument) throws {
        pendingGeneration &+= 1
        scheduledWorkItem?.cancel()
        scheduledWorkItem = nil
        pendingDocument = nil
        writeQueue.sync {}
        try Self.writeAtomically(document, to: url)
        lastAsyncWriteError = nil
    }

    /// Synchronously drains any debounced background write so disk reflects the latest in-memory state.
    public func flush() {
        scheduledWorkItem?.cancel()
        scheduledWorkItem = nil
        if let pending = pendingDocument {
            pendingGeneration &+= 1
            pendingDocument = nil
            let targetURL = url
            writeQueue.sync {
                do { try Self.writeAtomically(pending, to: targetURL) }
                catch { /* best-effort flush */ }
            }
        } else {
            writeQueue.sync {}
        }
    }

    private nonisolated static func writeAtomically(_ document: WorkspaceDocument, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(document).write(to: url, options: .atomic)
    }

    private var backupDirectory: URL {
        url.deletingLastPathComponent().appending(path: "CacheBackups/\(url.lastPathComponent)", directoryHint: .isDirectory)
    }
    public func recoveryBackups() throws -> [URL] {
        guard FileManager.default.fileExists(atPath: backupDirectory.path) else { return [] }
        return try FileManager.default.contentsOfDirectory(at: backupDirectory, includingPropertiesForKeys: [.creationDateKey, .isRegularFileKey, .isSymbolicLinkKey])
            .filter { url in
                let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                return url.pathExtension == "json" && info.isRegularFile == true && info.isSymbolicLink != true
            }
            .sorted { $0.lastPathComponent > $1.lastPathComponent }
    }
    public func rebuild(_ document: WorkspaceDocument) throws {
        flush()
        // Encode first; an invalid replacement must never touch the old bytes.
        let replacement = try JSONEncoder().encode(document)
        let manager = FileManager.default
        try manager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if manager.fileExists(atPath: url.path) {
            let info = try manager.attributesOfItem(atPath: url.path)
            guard info[.type] as? FileAttributeType == .typeRegular else { throw CocoaError(.fileReadUnsupportedScheme) }
            try manager.createDirectory(at: backupDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let name = "\(Int(Date.now.timeIntervalSince1970 * 1000))-\(UUID().uuidString).json"
            let backup = backupDirectory.appending(path: name)
            try manager.copyItem(at: url, to: backup)
            try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: backup.path)
            // Keep the backup even if replacing the live file subsequently fails.
        }
        try replacement.write(to: url, options: .atomic)
    }
}

@Observable @MainActor public final class WorkspaceStore {
    // Use explicit setters so nested edits (including SwiftUI Bindings) check for
    // equality before Observation sends willSet or the persistence layer writes.
    @ObservationIgnored private var storedSnapshot: WorkspaceSnapshot
    @ObservationIgnored private var storedPreferences: Preferences
    @ObservationIgnored private var cachedTopology: WorkspaceTopology?
    @ObservationIgnored private var hostIndices: [String: Int]
    @ObservationIgnored private var sessionIndices: [String: Int]
    @ObservationIgnored private var taskIndices: [String: Int]
    @ObservationIgnored private var selectionNeedsValidation = true

    private static func indices<T: Identifiable>(_ rows: [T]) -> [String: Int] where T.ID == String {
        Dictionary(rows.enumerated().lazy.map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
    }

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
        let topologyChanged = hostsChanged || sessionsChanged || tasksChanged
        let stagesChanged = storedSnapshot.stages != value.stages
        guard topologyChanged || stagesChanged ||
                storedSnapshot.bots != value.bots || storedSnapshot.messages != value.messages else { return false }
        withMutation(keyPath: \.snapshot) {
            if hostsChanged { hostIndices = Self.indices(value.hosts) }
            if sessionsChanged { sessionIndices = Self.indices(value.sessions) }
            if tasksChanged { taskIndices = Self.indices(value.tasks) }
            if hostsChanged || tasksChanged || stagesChanged { selectionNeedsValidation = true }
            storedSnapshot = value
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
                if old.focusedTaskIDs != newValue.focusedTaskIDs || old.selectedStageID != newValue.selectedStageID ||
                    old.selectedHostID != newValue.selectedHostID { selectionNeedsValidation = true }
                if old.hostOrder != newValue.hostOrder || old.folderOrderByHost != newValue.folderOrderByHost ||
                    old.worktreeOrderByProject != newValue.worktreeOrderByProject || old.customWorktrees != newValue.customWorktrees ||
                    old.manualSessionWorktrees != newValue.manualSessionWorktrees || old.focusedTaskIDs != newValue.focusedTaskIDs ||
                    old.lastTerminalSessionID != newValue.lastTerminalSessionID { invalidateTopology() }
            }
            if old.preferredConnectionPath != newValue.preferredConnectionPath, let client = macClient {
                let preferred = PreferredConnectionRoute(preferenceString: newValue.preferredConnectionPath)
                Task { await client.setPreferredRoute(preferred) }
            }
            persist()
        }
    }

    private func invalidateTopology() {
        guard cachedTopology != nil else { return }
        withMutation(keyPath: \.topology) { cachedTopology = nil }
    }

    public var topology: WorkspaceTopology {
        access(keyPath: \.topology)
        if let cachedTopology { return cachedTopology }
        let value = WorkspaceTopology(snapshot: storedSnapshot, preferences: storedPreferences)
        cachedTopology = value
        return value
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
    @ObservationIgnored private let persistence: (any WorkspacePersistence)?
    @ObservationIgnored private var canSave = true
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
            let hasEvents = capabilities.contains("mobile:events")
            if hasEvents != oldValue.contains("mobile:events") { eventCapabilityUpdates?.yield(hasEvents) }
        }
    }
    public private(set) var macName = "Mac"
    public private(set) var macClient: MacClient?
    public var isUplink: Bool { macClient?.isUplink == true }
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

    public func connect(to client: MacClient, persistence supplied: (any WorkspacePersistence)? = nil) throws {
        // Pairing the same Mac again can change its grants. A fingerprint alone
        // cannot establish which grant produced an offline workspace.
        let directory = URL.applicationSupportDirectory.appending(path: "Moshi", directoryHint: .isDirectory)
        let persistence: any WorkspacePersistence = supplied ?? FileWorkspacePersistence(
            url: directory.appending(path: "live-\(client.credentials.pairingCacheKey).json"),
            asyncWrites: true
        )
        canSave = false
        resetMobileAccountSwitch()
        resetEventStream(route: client.initialRouteStatus)
        connectionGeneration = UUID(); cacheRepairID = nil; cacheNeedsRepair = false; cacheBackups = []
        refreshID = nil; responseOrder = WorkspaceResponseOrder(); remoteInstanceID = nil
        snapshotETag = nil
        isRemote = true; macClient = client; remotePersistence = persistence
        cacheBackups = (try? (persistence as? any RecoverableWorkspacePersistence)?.recoveryBackups()) ?? []
        snapshot = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
        preferences = appPreferences(from: preferences)
        capabilities = []
        connectionDiagnosis = nil; lastConnectionFailure = nil; lastConnectionWasUplink = false; lastConnectionTargetName = nil; lastConnectionRestorationFailed = false; connectionLog = ConnectionLog()
        macName = client.credentials.name; connectionStatus = "正在连接"; connectionError = nil; lastSyncedAt = nil
        hasCompletedInitialSync = false
        defer {
            let preferred = PreferredConnectionRoute(preferenceString: preferences.preferredConnectionPath)
            Task { await client.setPreferredRoute(preferred) }
        }
        do {
            if let document = try persistence.load() {
                snapshot = document.snapshot
                preferences = document.preferences
            } else if supplied == nil, client.credentials.fingerprint.range(of: "^[0-9a-fA-F]{64}$", options: .regularExpression) != nil {
                let legacy = FileWorkspacePersistence(url: directory.appending(path: "live-\(client.credentials.fingerprint).json"))
                if let document = try? legacy.load() { preferences = appPreferences(from: document.preferences) }
            }
            canSave = true; persistenceError = nil
        } catch {
            // Stay attached to this Mac and recover its live snapshot. Never fall
            // back to preview or overwrite a damaged local cache during recovery.
            cacheNeedsRepair = true
            persistenceError = "无法读取手机缓存，原文件已保留。在线数据会重新同步；草稿与手机设置暂时无法保存，请修复手机缓存。\n\(error.localizedDescription)"
            throw error
        }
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
    public func disconnect() throws {
        try disconnect(removingCredentials: MacCredentials.remove)
    }
    func disconnect(removingCredentials: () throws -> Void) throws {
        if macClient?.isUplink != true { try removingCredentials() }
        detach()
    }

    /// Leave the current workspace without removing the saved Mac pairing.
    public func detach() {
        canSave = false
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

    func runEventStream(reconnectSleep: @escaping @Sendable (Duration) async throws -> Void) async {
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
        continuation.yield(capabilities.contains("mobile:events"))
        let worker = Task {
            await previous?.value
            guard !Task.isCancelled, eventStreamID == id else { return }
            async let _: Void = watchRoutes(from: client, id: id)
            async let _: Void = refreshOnWorkspaceEvents(workspaceUpdates, id: id)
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
            if changedPath, capabilities.contains("mobile:events") {
                eventCapabilityUpdates?.yield(true)
            }
        }
    }

    private func refreshOnWorkspaceEvents(_ updates: AsyncStream<Void>, id: UUID) async {
        for await _ in updates {
            guard !Task.isCancelled, eventStreamID == id else { return }
            // A bounded window batches a hello and its burst of invalidations.
            // An explicit poll can satisfy them while this task is suspended.
            guard snapshotRefreshRequested else { continue }
            do { try await Task.sleep(for: .milliseconds(30)) } catch { return }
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
        while !Task.isCancelled, eventStreamID == id, capabilities.contains("mobile:events") {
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
                    case "workspace":
                        requestWorkspaceRefresh(invalidateWorkspace)
                    case "bot":
                        botEventVersion &+= 1
                    case "daily-chat":
                        dailyChatEventVersion &+= 1
                        if let chatId = event.chatId { dailyChatEventVersions[chatId, default: 0] &+= 1 }
                        else { unscopedDailyChatEventVersion &+= 1 }
                    default:
                        break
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
                try await client.snapshotIfModified(etag: snapshotETag)
            }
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
        do {
            let result = try await fetch()
            guard macClient === client, generation == connectionGeneration, !isRepairingCache, !Task.isCancelled else { return }
            switch result {
            case .unchanged:
                markConnectionRecovered(updateSyncTime: updateSyncTime || connectionDiagnosis != nil)
            case let .updated(response, etag):
                guard responseOrder.accept(response.sync, for: request) else { return }
                applyMetadata(response)
                applyRemote(response.workspace, updateSyncTime: updateSyncTime)
                snapshotETag = etag
                await updateDirectRoute(for: client, endpoints: response.directEndpoints, generation: generation)
            }
        } catch {
            guard macClient === client, generation == connectionGeneration, !isRepairingCache, !Task.isCancelled,
                  !responseOrder.hasAcceptedResponse(since: request) else { return }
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
        if remoteInstanceID != response.sync?.instanceID { remoteInstanceID = response.sync?.instanceID }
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
        guard useResponse || lastSyncedAt != nil else { throw MacError.invalidResponse }
        let workspace = useResponse ? response.workspace : snapshot
        let next = validatedPreferences(preferences, for: workspace)
        do { try disk.rebuild(WorkspaceDocument(snapshot: workspace, preferences: next)) }
        catch {
            cacheBackups = (try? disk.recoveryBackups()) ?? cacheBackups
            persistenceError = "修复未完成，原缓存或备份已保留。\n\(error.localizedDescription)"
            throw error
        }
        responseOrder = nextOrder
        snapshot = workspace; preferences = next // Saving is still disabled here.
        if useResponse { applyMetadata(response) }
        cacheBackups = (try? disk.recoveryBackups()) ?? []
        cacheNeedsRepair = false; canSave = true; persistenceError = nil
        markConnectionRecovered()
        if useResponse, let client = macClient {
            await updateDirectRoute(for: client, endpoints: response.directEndpoints, generation: generation)
        }
    }
    public func retrySavingRemoteCache() throws {
        guard isRemote, canSave, !cacheNeedsRepair, let remotePersistence else { throw MacError.server("请先修复手机缓存。") }
        do {
            try remotePersistence.save(WorkspaceDocument(snapshot: snapshot, preferences: preferences))
            persistenceError = nil
        } catch {
            persistenceError = "无法保存修改：\(error.localizedDescription)"
            throw error
        }
    }
    @discardableResult public func command(_ name: String, input: JSONValue = [:], requestID: String = UUID().uuidString) async throws -> JSONValue {
        guard let client = macClient else { throw MacError.disconnected }
        return try await performRemoteCommand(using: { try await client.command(name, input: input, requestID: requestID) }).result
    }
    @discardableResult public func command<Result: Decodable & Sendable>(
        _ name: String, input: JSONValue = [:], requestID: String = UUID().uuidString,
        as type: Result.Type = Result.self
    ) async throws -> Result {
        guard let client = macClient else { throw MacError.disconnected }
        return try await performRemoteCommand(using: { try await client.command(name, input: input, requestID: requestID, as: type) }).result
    }
    @discardableResult func performRemoteCommand<Response: WorkspaceCommandResponse>(
        using execute: () async throws -> Response
    ) async throws -> Response {
        guard let client = macClient else { throw MacError.disconnected }
        let generation = connectionGeneration; let request = responseOrder.begin()
        let response = try await execute()
        guard macClient === client, generation == connectionGeneration else { throw MacError.disconnected }
        if responseOrder.accept(response.sync, for: request) {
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
        try savePendingTaskCreation(draft)
        let response = try await performRemoteCommand(using: { try await client.command("mobile:task-create", input: draft.input) })
        // A newer snapshot may already contain a later edit or deletion. The
        // creation receipt is confirmed against its own response, without
        // replacing that newer workspace or retaining an already-satisfied draft.
        guard let id = response.result["taskId"].string, response.workspace.tasks.contains(where: { $0.id == id }) else {
            throw MacError.server("暂时无法确认任务结果，请重试确认。")
        }
        try savePendingTaskCreation(nil)
        return id
    }
    public func discardPendingTaskCreation() throws { try savePendingTaskCreation(nil) }
    private func savePendingTaskCreation(_ draft: TaskCreationDraft?) throws {
        guard isRemote, canSave, let remotePersistence else { throw MacError.server("无法保存创建记录，请先恢复本地缓存。") }
        var next = preferences; next.pendingTaskCreation = draft
        let doc = WorkspaceDocument(snapshot: snapshot, preferences: next)
        if let file = remotePersistence as? FileWorkspacePersistence {
            try file.saveImmediate(doc)
        } else {
            try remotePersistence.save(doc)
        }
        canSave = false; preferences = next; canSave = true
        persistenceError = nil
    }

    public func flushPersistence() {
        (remotePersistence as? FileWorkspacePersistence)?.flush()
        (persistence as? FileWorkspacePersistence)?.flush()
    }
    private func applyRemote(_ value: WorkspaceSnapshot, updateSyncTime: Bool = true) {
        let snapshotChanged = replaceSnapshot(value)
        let firstSync = !hasCompletedInitialSync
        let hadFailure = connectionDiagnosis != nil || connectionError != nil || connectionStatus != "已连接"
        if snapshotChanged { snapshotETag = nil }
        let next = selectionNeedsValidation ? validatedPreferences(preferences, for: snapshot) : nil
        if let next, preferences != next {
            preferences = next // The preference setter persists the new snapshot too.
        } else if snapshotChanged || firstSync || persistenceError != nil {
            persist()
        }
        selectionNeedsValidation = false
        markConnectionRecovered(updateSyncTime: updateSyncTime || snapshotChanged || firstSync || hadFailure)
    }
    private func markConnectionRecovered(updateSyncTime: Bool = true) {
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

    public init(persistence: (any WorkspacePersistence)? = nil) {
        self.persistence = persistence
        var document = WorkspaceDocument(snapshot: PreviewData.workspace())
        do { if let loaded = try persistence?.load() { document = loaded } }
        catch { canSave = false; persistenceError = "无法读取本地数据，原文件已保留。\n\(error.localizedDescription)" }
        document.preferences.terminalSize = min(24, max(10, document.preferences.terminalSize))
        storedSnapshot = document.snapshot
        storedPreferences = document.preferences
        hostIndices = Self.indices(document.snapshot.hosts)
        sessionIndices = Self.indices(document.snapshot.sessions)
        taskIndices = Self.indices(document.snapshot.tasks)
        storedPreferences = validatedPreferences(document.preferences, for: document.snapshot)
    }

    public var focusedTasks: [WorkTask] {
        let tasks = snapshot.tasks
        return preferences.focusedTaskIDs.compactMap { id in taskIndices[id].map { tasks[$0] } }
    }

    public func host(_ id: String?) -> Host? {
        let rows = snapshot.hosts
        return id.flatMap { hostIndices[$0] }.map { rows[$0] }
    }

    public func session(_ id: String?) -> TerminalSession? {
        let rows = snapshot.sessions
        return id.flatMap { sessionIndices[$0] }.map { rows[$0] }
    }
    public func hostForTask(_ task: WorkTask) -> Host? { host(session(task.sessionID)?.hostID) }
    public func tasks(in stageID: String? = nil) -> [WorkTask] {
        let hostID = preferences.selectedHostID
        let rows = snapshot
        if stageID == nil, hostID == nil { return rows.tasks }
        return rows.tasks.filter { task in
            guard stageID == nil || task.stageID == stageID else { return false }
            guard let hostID else { return true }
            guard let id = task.sessionID, let index = sessionIndices[id] else { return false }
            return rows.sessions[index].hostID == hostID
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
    public func isFocused(_ taskID: String) -> Bool { preferences.focusedTaskIDs.contains(taskID) }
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
        else if changed { persist() }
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
    @discardableResult public func createSession(hostID: String, name: String, directory: String, kind: SessionKind) throws -> TerminalSession {
        try validateHost(hostID)
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let directory = directory.trimmingCharacters(in: .whitespacesAndNewlines)
        if kind == .tmux {
            guard name.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil,
                  directory.isEmpty || directory.hasPrefix("/") || directory.hasPrefix("~/") else { throw WorkspaceError.invalidSession }
            guard !snapshot.sessions.contains(where: { $0.hostID == hostID && $0.kind == .tmux && $0.name == name }) else { throw WorkspaceError.duplicateSession }
        }
        let session = TerminalSession(id: UUID().uuidString, hostID: hostID, name: kind == .shell ? "普通终端" : name, kind: kind, directory: directory.isEmpty ? "~" : directory)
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
        else if exists { persist() }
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
        preferences.pinnedConversationIDs?.contains(id) == true
    }
    public func toggleConversationPinned(_ id: String) {
        var ids = preferences.pinnedConversationIDs ?? []
        if let index = ids.firstIndex(of: id) { ids.remove(at: index) }
        else { ids.insert(id, at: 0) }
        preferences.pinnedConversationIDs = ids.isEmpty ? nil : ids
    }
    private func persist() {
        guard canSave else { return }
        do { try (isRemote ? remotePersistence : persistence)?.save(WorkspaceDocument(snapshot: snapshot, preferences: preferences)); persistenceError = nil }
        catch { persistenceError = "无法保存修改：\(error.localizedDescription)" }
    }
}
