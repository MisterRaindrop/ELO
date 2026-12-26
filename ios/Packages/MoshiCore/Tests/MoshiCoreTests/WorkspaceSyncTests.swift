import Foundation
import Observation
import Testing
@testable import MoshiCore

@MainActor struct WorkspaceSyncTests {
    @Test func rePairingOnTheSameMacDropsOldWorkspacePreferences() async throws {
        let store = WorkspaceStore()
        let full = client()
        let restricted = client(deviceID: "restricted")
        try await store.connect(to: full, persistence: SyncMemoryPersistence())
        store.preferences.appLanguage = .en
        store.preferences.customWorktrees = [.init(hostID: "private", projectName: "Private", worktreeName: "Private",
                                                    branch: "main", path: "/tmp/previous-project")]
        store.preferences.pinnedConversationIDs = ["old-chat"]
        store.preferences.lastTerminalSessionID = "old-session"

        try await store.connect(to: restricted, persistence: SyncMemoryPersistence())
        #expect(full.credentials.pairingCacheKey != restricted.credentials.pairingCacheKey)
        #expect(store.preferences.customWorktrees == nil)
        #expect(store.preferences.pinnedConversationIDs == nil)
        #expect(store.preferences.lastTerminalSessionID == nil)
        #expect(store.preferences.appLanguage == .en)
    }

    @Test func explicitRefreshAdvancesSyncTimeForIdentical200And304Responses() async throws {
        let initial = workspace("Initial")
        let connection = TestPinnedConnection(.scripted([
            try scriptedSnapshotResponse(initial, revision: 1),
            try scriptedSnapshotResponse(initial, revision: 2, etag: "\"current\""),
            scriptedHTTPResponse(status: 304),
        ]))
        let store = WorkspaceStore()
        try await store.connect(to: scriptedMacClient(using: connection), persistence: SyncMemoryPersistence())
        #expect(!store.hasCompletedInitialSync)
        await store.refreshRemote()
        #expect(store.hasCompletedInitialSync)
        let snapshot = store.snapshot
        for _ in 0..<2 {
            let before = try #require(store.lastSyncedAt)
            await store.refreshRemote()
            #expect(try #require(store.lastSyncedAt) > before)
            #expect(store.hasCompletedInitialSync)
            #expect(store.snapshot == snapshot)
        }
        try await store.disconnect(removingCredentials: {})
        #expect(!store.hasCompletedInitialSync)
        #expect(store.lastSyncedAt == nil)
    }

    @Test func unchangedRefreshRecoversWithoutChangingWorkspacePreferencesOrDisk() async throws {
        let initial = workspace("Initial")
        let tagged = try scriptedSnapshotResponse(initial, revision: 1, etag: "\"initial\"")
        let unchanged = scriptedHTTPResponse(status: 304)
        let reconnected = try scriptedSnapshotResponse(workspace("Reconnected"), revision: 2)
        let connection = TestPinnedConnection(.scripted([tagged, unchanged, reconnected]))
        let mac = scriptedMacClient(using: connection)
        let store = WorkspaceStore()
        let disk = SyncMemoryPersistence()
        try await store.connect(to: mac, persistence: disk)
        await store.refreshRemote()
        #expect(store.snapshot.tasks.first?.title == "Initial")
        #expect(store.macName == "Test Mac")
        #expect(store.capabilities == ["daily-chat:snapshot"])
        #expect(store.remoteInstanceID == "bridge")
        store.toggleFocus(initial.tasks[0].id)
        let snapshot = store.snapshot
        let preferences = store.preferences
        await store.flushPersistence()
        let saved = disk.saveCalls

        await store.refreshRemote(using: { throw URLError(.notConnectedToInternet) })
        #expect(store.connectionError != nil)
        disk.failSave = true
        await store.refreshRemote()
        #expect(store.connectionStatus == "已连接")
        #expect(store.connectionDiagnosis == nil)
        #expect(store.connectionError == nil)
        #expect(store.lastSyncedAt != nil)
        #expect(store.snapshot == snapshot)
        #expect(store.preferences == preferences)
        await store.flushPersistence()
        #expect(disk.saveCalls == saved)
        #expect(store.persistenceError == nil)

        try await store.connect(to: mac, persistence: SyncMemoryPersistence())
        #expect(!store.hasCompletedInitialSync)
        await store.refreshRemote()
        #expect(store.snapshot.tasks.first?.title == "Reconnected")
        #expect(store.hasCompletedInitialSync)
        let requests = connection.sent.map { String(decoding: $0, as: UTF8.self).lowercased() }
        try #require(requests.count == 3)
        #expect(!requests[0].contains("if-none-match:"))
        #expect(requests[1].contains("\r\nif-none-match: \"initial\"\r\n"))
        #expect(!requests[2].contains("if-none-match:"))
    }

    @Test func cacheRepairDiscardsTheSnapshotValidator() async throws {
        let current = workspace("Current")
        let tagged = try scriptedSnapshotResponse(current, revision: 1, etag: "\"before-repair\"")
        let repair = try scriptedSnapshotResponse(current, revision: 2, etag: "\"repair\"")
        let refreshed = try scriptedSnapshotResponse(current, revision: 3)
        let connection = TestPinnedConnection(.scripted([tagged, repair, refreshed]))
        let store = WorkspaceStore()
        let disk = SyncMemoryPersistence()
        disk.failLoad = true
        await #expect(throws: URLError(.cannotDecodeContentData)) { try await store.connect(to: scriptedMacClient(using: connection), persistence: disk) }
        await store.refreshRemote()
        #expect(store.cacheNeedsRepair)
        let beforeRepair = try #require(store.lastSyncedAt)
        try await store.repairRemoteCache()
        #expect(try #require(store.lastSyncedAt) > beforeRepair)
        #expect(store.hasCompletedInitialSync)
        #expect(!store.cacheNeedsRepair)
        await store.refreshRemote()
        try #require(connection.sent.count == 3)
        #expect(connection.sent.allSatisfy { !String(decoding: $0, as: UTF8.self).lowercased().contains("if-none-match:") })
    }

    @Test(arguments: [false, true]) func obsoleteUnchangedReplyCannotRecoverConnection(reconnect: Bool) async throws {
        let store = WorkspaceStore()
        let mac = client()
        try await store.connect(to: mac, persistence: SyncMemoryPersistence())
        let delayed = SuspendedReply<MacSnapshotFetchResult>()
        let refresh = Task { await store.refreshRemoteConditional(using: delayed.get) }
        await delayed.waitUntilStarted()
        if reconnect {
            try await store.connect(to: mac, persistence: SyncMemoryPersistence())
        } else {
            refresh.cancel()
        }
        delayed.finish(.success(.unchanged))
        await refresh.value
        #expect(store.connectionStatus == "正在连接")
        #expect(store.lastSyncedAt == nil)
        #expect(!store.hasCompletedInitialSync)
        #expect(!store.isRefreshing)
    }

    @Test func typedCommandsReturnTheirOwnResultAndOnlyApplyAcceptedWorkspaces() async throws {
        func reply(_ title: String, _ revision: Int) throws -> Data {
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .secondsSince1970
            let encoded = String(decoding: try encoder.encode(workspace(title)), as: UTF8.self)
            let data = Data("""
                {"result":{"title":"\(title)"},"workspace":\(encoded),"sync":{"instanceID":"bridge","revision":\(revision)}}
                """.utf8)
            return scriptedHTTPResponse(body: data)
        }
        struct Result: Decodable, Sendable { let title: String }

        let tagged = try scriptedSnapshotResponse(workspace("Initial"), revision: 1, etag: "\"initial\"")
        let final = try scriptedSnapshotResponse(workspace("Initial"), revision: 4)
        let connection = TestPinnedConnection(.scripted([tagged, try reply("Newer", 3), try reply("Older", 2), final]))
        let store = WorkspaceStore()
        let disk = SyncMemoryPersistence()
        try await store.connect(to: scriptedMacClient(using: connection), persistence: disk)
        await store.refreshRemote()
        let newer: Result = try await store.command("mobile:task-read")
        let older = try await store.command("mobile:task-read", as: Result.self)
        #expect(newer.title == "Newer")
        #expect(older.title == "Older")
        #expect(store.snapshot.tasks.first?.title == "Newer")
        await store.flushPersistence()
        #expect(disk.document?.snapshot.tasks.first?.title == "Newer")
        #expect(disk.saveCalls == 2)
        await store.refreshRemote()
        #expect(store.snapshot.tasks.first?.title == "Initial")
        let lastRequest = String(decoding: try #require(connection.sent.last), as: UTF8.self).lowercased()
        #expect(!lastRequest.contains("if-none-match:"))
    }

    @Test func messageUpdatesLeaveTopologySessionsAndBotDirectoryObservedIndependently() async throws {
        let store = WorkspaceStore()
        let bot = try store.createBot(name: "Helper", symbol: "eye", responsibility: "", runHostID: nil, hostIDs: [])
        let before = store.localBotRevision
        let topology = store.topologyRevision
        try await confirmation(expectedCount: 0) { unrelated in
            withObservationTracking {
                _ = store.host(nil)
                _ = store.session(nil)
                _ = store.workTasks
                _ = store.stages
                _ = store.bots
                _ = store.topology
            } onChange: { unrelated() }
            try await confirmation { messages in
                withObservationTracking { _ = store.messages } onChange: { messages() }
                try store.savePreviewMessage("Only a message", botID: bot.id)
            }
        }
        #expect(store.messages == store.snapshot.messages)
        #expect(store.localBotRevision == before + 1)
        #expect(store.topologyRevision == topology)
    }

    @Test func preferencesObserveAppearanceNavigationSystemAndQueuesSeparately() async {
        let store = WorkspaceStore()
        #expect(store.navigationPreferences.focusedTaskIDs == store.preferences.focusedTaskIDs)
        await confirmation(expectedCount: 0) { unrelated in
            withObservationTracking {
                _ = store.navigationPreferences
                _ = store.appearancePreferences
                _ = store.systemPreferences
                _ = store.topologyRevision
            } onChange: { unrelated() }
            await confirmation { queues in
                withObservationTracking { _ = store.agentMessageQueues } onChange: { queues() }
                store.preferences.agentMessageQueues = ["one": AgentMessageQueue(macFingerprint: "mac")]
            }
        }
        await confirmation(expectedCount: 3) { changed in
            withObservationTracking { _ = store.appearancePreferences } onChange: { changed() }
            withObservationTracking { _ = store.navigationPreferences } onChange: { changed() }
            withObservationTracking { _ = store.systemPreferences } onChange: { changed() }
            store.preferences.terminalSize += 1
            store.preferences.mode = .chat
            store.preferences.liveActivityEnabled = true
        }
        #expect(store.appearancePreferences.terminalSize == store.preferences.terminalSize)
        #expect(store.navigationPreferences.mode == .chat)
        #expect(store.systemPreferences.liveActivityEnabled == true)
    }

    @Test func topologyRevisionsAdvanceBeforeFirstReadAndDiscardStaleBuilds() async throws {
        let store = WorkspaceStore()
        let first = store.topologyRevision
        let host = try store.addHost(name: "Build", address: "example.test", username: "dev", port: "22")
        #expect(store.hostsRevision == 1 && store.sessionsRevision == 0)
        let second = store.topologyRevision
        #expect(second != first)
        #expect(await store.topology(for: first) == nil)
        let added = try store.createSession(hostID: host.id, name: "check", directory: "/repo", kind: .tmux)
        #expect(store.sessionsRevision == 1 && store.hostsRevision == 1)
        #expect(store.session(added.id) == added)
        #expect(await store.topology(for: second) == nil)
        let third = store.topologyRevision
        async let left = store.topology(for: third)
        async let right = store.topology(for: third)
        let (a, b) = await (left, right)
        let firstBuild = try #require(a)
        let sharedBuild = try #require(b)
        #expect(firstBuild.sessionsByID[added.id]?.session == added)
        firstBuild.sessions.withUnsafeBufferPointer { first in
            sharedBuild.sessions.withUnsafeBufferPointer { second in
                #expect(first.baseAddress == second.baseAddress)
            }
        }
        store.preferences.lastTerminalSessionID = added.id
        #expect(await store.topology(for: third) == nil)
        #expect(store.topology.sessionsByID[added.id]?.isCurrent == true)
    }

    @Test func cachedTopologyTracksBothSnapshotAndPreferencesOnCacheHits() async throws {
        let store = WorkspaceStore()
        let initial = store.topology
        let cached = store.topology
        initial.sessions.withUnsafeBufferPointer { first in
            cached.sessions.withUnsafeBufferPointer { second in
                #expect(!first.isEmpty)
                #expect(first.baseAddress == second.baseAddress)
            }
        }
        let order = initial.hosts.reversed().map(\.id)
        await confirmation { changed in
            withObservationTracking { _ = store.topology } onChange: { changed() }
            store.preferences.hostOrder = order
        }
        #expect(store.topology.hosts.map(\.id) == order)
        await confirmation { changed in
            withObservationTracking { _ = store.topology } onChange: { changed() }
            store.removeHost(order[0])
        }
        #expect(store.topology.hosts.map(\.id) == Array(order.dropFirst()))
    }

    private func client(deviceID: String = "test") -> MacClient {
        MacClient(credentials: PairedMac(baseURL: URL(string: "https://127.0.0.1:48847")!, fingerprint: String(repeating: "b", count: 64), token: "unused", name: "Temporary Mac", deviceID: deviceID))
    }
    private func workspace(_ title: String) -> WorkspaceSnapshot {
        var value = PreviewData.workspace()
        value.tasks = Array(value.tasks.prefix(1))
        value.tasks[0].title = title
        return value
    }
    private func response(_ title: String, revision: UInt64? = nil, instance: String = "first") -> MacSnapshotResponse {
        MacSnapshotResponse(workspace: workspace(title), name: "Temporary Mac", version: "test", protocol: 1, capabilities: [], sync: revision.map { MacWorkspaceStamp(instanceID: instance, revision: $0) })
    }
    private func command(_ title: String, revision: UInt64? = nil, instance: String = "first") -> MacCommandResponse {
        MacCommandResponse(result: ["title": .string(title)], workspace: workspace(title), sync: revision.map { MacWorkspaceStamp(instanceID: instance, revision: $0) })
    }
    @Test(arguments: [false, true]) func lateRefreshCannotEraseNewTaskOrItsFocusAndCache(stamped: Bool) async throws {
        let store = WorkspaceStore(); let disk = SyncMemoryPersistence()
        try await store.connect(to: client(), persistence: disk)
        let delayed = SuspendedReply<MacSnapshotResponse>()
        let refresh = Task { await store.refreshRemote(using: delayed.get) }
        await delayed.waitUntilStarted()
        let fresh = workspace("Created task")
        try await store.performRemoteCommand(using: { MacCommandResponse(result: [:], workspace: fresh, sync: stamped ? MacWorkspaceStamp(instanceID: "first", revision: 2) : nil) })
        store.toggleFocus(fresh.tasks[0].id)
        // The earlier read predates this task entirely.
        let old = MacSnapshotResponse(workspace: WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: []), name: "Old Mac name", version: "test", protocol: 1, capabilities: [], sync: stamped ? MacWorkspaceStamp(instanceID: "first", revision: 1) : nil)
        delayed.finish(.success(old)); await refresh.value
        #expect(store.snapshot == fresh)
        #expect(store.preferences.focusedTaskIDs == [fresh.tasks[0].id])
        await store.flushPersistence()
        #expect(disk.document?.snapshot == fresh)
        #expect(disk.document?.preferences.focusedTaskIDs == [fresh.tasks[0].id])
        #expect(store.macName == "Temporary Mac")
    }
    @Test func refreshProgressFinishesAfterFailureAndReconnectClearsTheError() async throws {
        let store = WorkspaceStore(); try await store.connect(to: client(), persistence: SyncMemoryPersistence())
        let delayed = SuspendedReply<MacSnapshotResponse>()
        #expect(!store.isRefreshing)
        let refresh = Task { await store.refreshRemote(using: delayed.get) }
        await delayed.waitUntilStarted()
        #expect(store.isRefreshing)
        delayed.finish(.failure(URLError(.cannotConnectToHost))); await refresh.value
        #expect(!store.isRefreshing && store.connectionStatus == "连接中断")
        #expect(store.connectionError?.contains("手机连接") == true)
        await store.refreshRemote(using: { response("Recovered", revision: 1) })
        #expect(!store.isRefreshing && store.connectionStatus == "已连接")
        #expect(store.connectionError == nil && store.snapshot.tasks[0].title == "Recovered")
    }
    @Test func commandsApplySnapshotOrderButAlwaysReturnTheirOwnResults() async throws {
        let store = WorkspaceStore(); try await store.connect(to: client(), persistence: SyncMemoryPersistence())
        let delayed = SuspendedReply<MacCommandResponse>()
        let older = Task { try await store.performRemoteCommand(using: delayed.get) }
        await delayed.waitUntilStarted()
        try await store.performRemoteCommand(using: { command("Newer", revision: 3) })
        delayed.finish(.success(command("Older", revision: 2)))
        #expect(try await older.value.result["title"].string == "Older")
        #expect(store.snapshot.tasks[0].title == "Newer")

        // A slow command started before a refresh may produce a newer snapshot.
        let slow = Task { try await store.performRemoteCommand(using: delayed.get) }
        await delayed.waitUntilStarted()
        await store.refreshRemote(using: { response("During command", revision: 4) })
        delayed.finish(.success(command("Completed command", revision: 5)))
        _ = try await slow.value
        #expect(store.snapshot.tasks[0].title == "Completed command")
    }

    @Test func unchangedCommandDoesNotInvalidateWorkspaceOrConnectionObservers() async throws {
        let store = WorkspaceStore()
        try await store.connect(to: client(), persistence: SyncMemoryPersistence())
        await store.refreshRemote(using: { response("Initial", revision: 1) })
        let syncedAt = try #require(store.lastSyncedAt)
        let unchanged = MacCommandResponse(
            result: [:], workspace: store.snapshot, sync: MacWorkspaceStamp(instanceID: "first", revision: 2)
        )
        try await confirmation(expectedCount: 0) { changed in
            withObservationTracking {
                _ = store.snapshot
                _ = store.preferences
                _ = store.remoteInstanceID
                _ = store.hasCompletedInitialSync
                _ = store.lastSyncedAt
                _ = store.connectionStatus
                _ = store.connectionError
                _ = store.connectionDiagnosis
            } onChange: { changed() }
            try await store.performRemoteCommand(using: { unchanged })
        }
        #expect(store.lastSyncedAt == syncedAt)
    }

    @Test func unchangedCommandAdvancesSyncTimeWhenRecoveringFromFailure() async throws {
        let store = WorkspaceStore()
        try await store.connect(to: client(), persistence: SyncMemoryPersistence())
        let unchanged = MacCommandResponse(result: [:], workspace: store.snapshot, sync: nil)
        try await store.performRemoteCommand(using: { unchanged })
        #expect(store.hasCompletedInitialSync)
        let beforeFailure = try #require(store.lastSyncedAt)
        await store.refreshRemote(using: { throw URLError(.timedOut) })
        #expect(store.connectionDiagnosis != nil)
        try await store.performRemoteCommand(using: { unchanged })
        #expect(try #require(store.lastSyncedAt) > beforeFailure)
        #expect(store.connectionStatus == "已连接")
        #expect(store.connectionError == nil)
        #expect(store.connectionDiagnosis == nil)
    }

    @Test func pollResponsesOnlySaveChangedWorkspaceOrRetryFailedSave() async throws {
        let store = WorkspaceStore()
        let disk = SyncMemoryPersistence()
        try await store.connect(to: client(), persistence: disk)
        let initial = workspace("Initial")
        var changed = initial
        changed.tasks[0].title = "Updated"

        func poll(_ snapshot: WorkspaceSnapshot, revision: UInt64) async throws {
            let response = MacCommandResponse(result: [:], workspace: snapshot,
                                              sync: MacWorkspaceStamp(instanceID: "first", revision: revision))
            try await store.performRemoteCommand(using: { response })
            await store.flushPersistence()
        }

        try await poll(initial, revision: 1)
        #expect(disk.saveCalls == 1)
        try await poll(initial, revision: 2)
        #expect(disk.saveCalls == 1)
        let beforeChange = try #require(store.lastSyncedAt)

        disk.failSave = true
        try await poll(changed, revision: 3)
        #expect(try #require(store.lastSyncedAt) > beforeChange)
        #expect(store.hasCompletedInitialSync)
        #expect(disk.saveCalls == 2 && store.persistenceError != nil)
        #expect(store.snapshot == changed && disk.document?.snapshot == initial)

        disk.failSave = false
        try await poll(changed, revision: 4)
        #expect(disk.saveCalls == 3 && store.persistenceError == nil)
        #expect(disk.document?.snapshot == changed)
    }
    @Test func supersededRefreshFailureDoesNotMarkNewerSuccessOffline() async throws {
        let store = WorkspaceStore(); try await store.connect(to: client(), persistence: SyncMemoryPersistence())
        let delayed = SuspendedReply<MacSnapshotResponse>()
        let refresh = Task { await store.refreshRemote(using: delayed.get) }
        await delayed.waitUntilStarted()
        try await store.performRemoteCommand(using: { command("Connected", revision: 2) })
        delayed.finish(.failure(URLError(.timedOut))); await refresh.value
        #expect(store.connectionStatus == "已连接" && store.connectionError == nil)
        await store.refreshRemote(using: { throw URLError(.notConnectedToInternet) })
        #expect(store.connectionStatus == "连接中断" && store.connectionError != nil)
    }
    @Test func reconnectStartsRefreshImmediatelyAndOldCompletionCannotReleaseItsLock() async throws {
        let store = WorkspaceStore(); let mac = client()
        try await store.connect(to: mac, persistence: SyncMemoryPersistence())
        let old = SuspendedReply<MacSnapshotResponse>(); let current = SuspendedReply<MacSnapshotResponse>()
        let before = Task { await store.refreshRemote(using: old.get) }
        await old.waitUntilStarted()
        let disk = SyncMemoryPersistence(); try await store.connect(to: mac, persistence: disk)
        let after = Task { await store.refreshRemote(using: current.get) }
        await current.waitUntilStarted()
        old.finish(.success(response("Old connection", revision: 100))); await before.value
        #expect(store.snapshot.tasks.isEmpty && disk.document == nil)
        var duplicateFetch = false
        await store.refreshRemote(using: { duplicateFetch = true; return response("Duplicate", revision: 1000) })
        #expect(!duplicateFetch)
        current.finish(.success(response("Reconnected", revision: 1))); await after.value
        #expect(store.snapshot.tasks[0].title == "Reconnected")
        await store.refreshRemote(using: { response("Next refresh", revision: 2) })
        #expect(store.snapshot.tasks[0].title == "Next refresh")
    }
    @Test func oldCommandCannotWriteReconnectedCacheEvenWithSameClientObject() async throws {
        let store = WorkspaceStore(); let mac = client()
        try await store.connect(to: mac, persistence: SyncMemoryPersistence())
        let delayed = SuspendedReply<MacCommandResponse>()
        let commandTask = Task { try await store.performRemoteCommand(using: delayed.get) }
        await delayed.waitUntilStarted()
        let disk = SyncMemoryPersistence(); try await store.connect(to: mac, persistence: disk)
        delayed.finish(.success(command("Old connection", revision: 99)))
        await #expect(throws: MacError.disconnected) { try await commandTask.value }
        #expect(store.snapshot.tasks.isEmpty && disk.document == nil)
    }
    @Test func serviceRestartAcceptsNewCounterAndRejectsBothKnownAndUnseenOldInstances() async throws {
        let store = WorkspaceStore(); try await store.connect(to: client(), persistence: SyncMemoryPersistence())
        await store.refreshRemote(using: { response("Initial", revision: 100) })
        let delayed = SuspendedReply<MacCommandResponse>()
        let earlier = Task { try await store.performRemoteCommand(using: delayed.get) }
        await delayed.waitUntilStarted()
        await store.refreshRemote(using: { response("Restarted", revision: 1, instance: "second") })
        delayed.finish(.success(command("Unseen old service", revision: 999, instance: "intermediate")))
        _ = try await earlier.value
        await store.refreshRemote(using: { response("Retired old service", revision: 101) })
        await store.refreshRemote(using: { response("Same revision", revision: 1, instance: "second") })
        await store.refreshRemote(using: { response("Missing stamp") })
        #expect(store.snapshot.tasks[0].title == "Restarted")
        await store.refreshRemote(using: { response("New progress", revision: 2, instance: "second") })
        #expect(store.snapshot.tasks[0].title == "New progress")
    }
    @Test func repairRebuildsNewestAcceptedStateWhenItsFetchArrivesLate() async throws {
        let store = WorkspaceStore(); let disk = SyncMemoryPersistence(); disk.failLoad = true
        await #expect(throws: URLError(.cannotDecodeContentData)) { try await store.connect(to: client(), persistence: disk) }
        let delayed = SuspendedReply<MacSnapshotResponse>()
        let repair = Task { try await store.repairRemoteCache(using: delayed.get) }
        await delayed.waitUntilStarted()
        try await store.performRemoteCommand(using: { command("Fresh during repair", revision: 2) })
        store.preferences.focusedTaskIDs = [store.snapshot.tasks[0].id]
        delayed.finish(.success(response("Stale repair", revision: 1))); try await repair.value
        #expect(store.snapshot.tasks[0].title == "Fresh during repair")
        #expect(disk.document?.snapshot == store.snapshot)
        #expect(disk.document?.preferences.focusedTaskIDs == store.preferences.focusedTaskIDs)
        #expect(!store.cacheNeedsRepair && !store.isRepairingCache)
    }
    @Test func cancelledRefreshCannotOverwriteWorkspaceOrConnectionStatus() async throws {
        let store = WorkspaceStore(); try await store.connect(to: client(), persistence: SyncMemoryPersistence())
        await store.refreshRemote(using: { response("Initial", revision: 1) })
        let delayed = SuspendedReply<MacSnapshotResponse>()
        let refresh = Task { await store.refreshRemote(using: delayed.get) }
        await delayed.waitUntilStarted(); refresh.cancel()
        delayed.finish(.success(response("Cancelled", revision: 2))); await refresh.value
        #expect(store.snapshot.tasks[0].title == "Initial" && store.connectionStatus == "已连接")
        await store.refreshRemote(using: { response("Resumed", revision: 3) })
        #expect(store.snapshot.tasks[0].title == "Resumed")
    }
}

@MainActor private final class SyncMemoryPersistence: RecoverableWorkspacePersistence {
    var document: WorkspaceDocument?
    var failLoad = false
    var failSave = false
    private(set) var saveCalls = 0
    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { if failLoad { throw URLError(.cannotDecodeContentData) }; return document }
    func save(_ value: WorkspaceDocument, changes: WorkspaceChanges) throws {
        saveCalls += 1
        if failSave { throw CocoaError(.fileWriteUnknown) }
        document = value
    }
    func rebuild(_ value: WorkspaceDocument) throws { document = value }
    func recoveryBackups() throws -> [URL] { [] }
}

@MainActor private final class SuspendedReply<Value: Sendable> {
    private var continuation: CheckedContinuation<Value, any Error>?
    func get() async throws -> Value { try await withCheckedThrowingContinuation { continuation = $0 } }
    func waitUntilStarted() async {
        for _ in 0..<10_000 {
            if continuation != nil { return }
            await Task.yield()
        }
        Issue.record("Request did not start")
    }
    func finish(_ result: Result<Value, any Error>) { continuation?.resume(with: result); continuation = nil }
}
