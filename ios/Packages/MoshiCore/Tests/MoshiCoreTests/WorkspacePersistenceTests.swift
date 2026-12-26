import Foundation
import Testing
@testable import MoshiCore

@MainActor struct WorkspacePersistenceTests {
    private func directory() throws -> URL {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    private func client() -> MacClient {
        scriptedMacClient(using: TestPinnedConnection(.failed))
    }

    private func draft() -> TaskCreationDraft {
        TaskCreationDraft(deviceID: "test", title: "Retry", note: "", stageID: "plan", priority: "medium",
                          repo: "", completed: false, checklist: [], sessionID: "")
    }

    @Test func preferencesUseOneDebouncedWriteAndFlushBypassesTheTimer() async throws {
        let disk = GatedDisk()
        let store = await WorkspaceStore(persistence: disk)
        for i in 1...100 { store.preferences.lastTerminalSessionID = "session-\(i)" }
        #expect(await disk.writes.isEmpty)
        for _ in 0..<100 {
            if await !disk.writes.isEmpty { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await disk.writes == [.preferences])
        #expect(await disk.document?.preferences.lastTerminalSessionID == "session-100")
        store.preferences.lastTerminalMacFingerprint = "fingerprint"
        await store.flushPersistence()
        #expect(await disk.writes == [.preferences, .preferences])
        #expect(await disk.document?.preferences.lastTerminalMacFingerprint == "fingerprint")
    }

    @Test func coalescedSnapshotsUseLatestStateAndDrainBeforeChangingPairing() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "first.json"), asyncWrites: true)
        let other = FileWorkspacePersistence(url: root.appending(path: "second.json"), asyncWrites: true)
        let store = await WorkspaceStore(persistence: disk)
        for i in 1...50 { try store.renameTask("v1", title: "Edit \(i)") }
        #expect(!FileManager.default.fileExists(atPath: disk.url.path))
        for _ in 0..<100 {
            if FileManager.default.fileExists(atPath: disk.url.path) { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(try await disk.load()?.snapshot == store.snapshot)
        try store.renameTask("v1", title: "Before connection")
        let preview = store.snapshot
        try await store.connect(to: client(), persistence: other)
        #expect(try await disk.load()?.snapshot == preview)
        #expect(try await other.load() == nil)
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: PreviewData.workspace(), name: "Mac", version: "1", protocol: 1, capabilities: [])
        })
        try store.renameTask("v1", title: "Before detach")
        let remote = store.snapshot
        store.detach()
        await store.flushPersistence()
        #expect(try await other.load()?.snapshot == remote)
        #expect(try await disk.load()?.snapshot == preview)
    }

    @Test func preferenceOnlyLaunchAndEditsDoNotRewriteSnapshotOrJournal() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "workspace.json"))
        let first = await WorkspaceStore(persistence: disk)
        first.preferences.terminalSize = 19
        await first.flushPersistence()
        #expect(!FileManager.default.fileExists(atPath: disk.url.path))
        #expect(!FileManager.default.fileExists(atPath: disk.journalURL.path))
        let second = await WorkspaceStore(persistence: disk)
        #expect(second.preferences.terminalSize == 19)
        #expect(!second.snapshot.sessions.isEmpty)
        try second.renameTask("v1", title: "Saved snapshot")
        await second.flushPersistence()
        let attributes = try FileManager.default.attributesOfItem(atPath: disk.url.path)
        let inode = try #require(attributes[.systemFileNumber] as? NSNumber)
        second.preferences.appearance = .beige
        await second.flushPersistence()
        let latest = try FileManager.default.attributesOfItem(atPath: disk.url.path)
        #expect(latest[.systemFileNumber] as? NSNumber == inode)
        #expect(!FileManager.default.fileExists(atPath: disk.journalURL.path))
        let reloaded = try await disk.load()
        #expect(reloaded?.preferences.appearance == .beige)
        #expect(reloaded?.snapshot == second.snapshot)
    }

    @Test func legacyDocumentMigratesWithoutDroppingOrRevivingPendingCreation() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "legacy.json"))
        var old = WorkspaceDocument(snapshot: PreviewData.workspace())
        old.preferences.appearance = .beige
        old.preferences.pendingTaskCreation = draft()
        let bytes = try JSONEncoder().encode(old)
        try bytes.write(to: disk.url)
        let store = WorkspaceStore()
        try await store.connect(to: client(), persistence: disk)
        #expect(store.preferences == old.preferences)
        store.preferences.terminalSize = 22
        await store.flushPersistence()
        #expect(try Data(contentsOf: disk.url) == bytes)
        #expect(try await disk.load()?.preferences.pendingTaskCreation == old.preferences.pendingTaskCreation)
        try store.renameTask("v1", title: "Migrated")
        await store.flushPersistence()
        let migrated = try await FileWorkspacePersistence(url: disk.url).load()
        #expect(migrated?.preferences == store.preferences)
        #expect(migrated?.snapshot == store.snapshot)
        try await store.discardPendingTaskCreation()
        #expect(try await FileWorkspacePersistence(url: disk.url).load()?.preferences.pendingTaskCreation == nil)
        // A crash before replacement of the old snapshot must not revive a discarded ID.
        try bytes.write(to: disk.url, options: .atomic)
        #expect(try await FileWorkspacePersistence(url: disk.url).load()?.preferences.pendingTaskCreation == nil)
    }

    @Test(arguments: [WorkspaceChanges.snapshot, .preferences, .journal])
    func damagedPartLocksAllWritesAndBacksUpBeforeRepair(part: WorkspaceChanges) async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "damaged.json"))
        var old = WorkspaceDocument(snapshot: PreviewData.workspace())
        old.preferences.pendingTaskCreation = draft()
        try await disk.save(old)
        let path = part == .snapshot ? disk.url : part == .preferences ? disk.preferencesURL : disk.journalURL
        let bytes = Data("broken".utf8)
        try bytes.write(to: path)
        let store = WorkspaceStore()
        await #expect(throws: (any Error).self) { try await store.connect(to: client(), persistence: disk) }
        #expect(store.canRepairCache)
        if part != .journal { #expect(store.preferences.pendingTaskCreation == old.preferences.pendingTaskCreation) }
        store.preferences.appearance = .black
        await store.flushPersistence()
        await #expect(throws: WorkspaceError.incompatibleDocument) { try await disk.save(old) }
        #expect(try Data(contentsOf: path) == bytes)
        try await store.repairRemoteCache(using: {
            MacSnapshotResponse(workspace: old.snapshot, name: "Test", version: "v1", protocol: 1, capabilities: [])
        })
        let copies = try store.cacheBackups.map { try Data(contentsOf: $0) }
        #expect(copies.contains(bytes))
        #expect(try await disk.load()?.preferences == store.preferences)
    }

    @Test func supersededLoadCannotCommitAfterNewConnection() async throws {
        let old = GatedDisk(blockLoad: true, document: WorkspaceDocument(snapshot: PreviewData.workspace()))
        let current = GatedDisk()
        let store = WorkspaceStore()
        let mac = client()
        let first = Task { try await store.connect(to: mac, persistence: old) }
        await old.waitForBlock()
        #expect(store.isRestoringCache)
        try await store.connect(to: mac, persistence: current)
        await old.resume()
        await #expect(throws: MacError.disconnected) { try await first.value }
        #expect(store.snapshot == .empty)
        #expect(!store.isRestoringCache && store.macClient === mac)
        store.preferences.appearance = .black
        try await store.connect(to: mac, persistence: current)
        #expect(store.preferences.appearance == .black)
        #expect(await current.writes == [.preferences])
        #expect(await old.writes.isEmpty)
    }

    @Test func fifoPersistsNewestSnapshotWhenFirstWriteIsSuspended() async throws {
        let disk = GatedDisk(block: .snapshot)
        let store = await WorkspaceStore(persistence: disk)
        try store.renameTask("v1", title: "First")
        await disk.waitForBlock()
        try store.renameTask("v1", title: "Second")
        #expect(await disk.writes == [.snapshot])
        await disk.resume()
        await store.flushPersistence()
        #expect(await disk.writes == [.snapshot, .snapshot])
        #expect(await disk.document?.snapshot == store.snapshot)
    }

    @Test func pendingCreationWaitsForCommitAndNeverDispatchesOnAnotherConnection() async throws {
        let connection = TestPinnedConnection(.failed)
        let client = scriptedMacClient(using: connection)
        let store = WorkspaceStore()
        let disk = GatedDisk(block: .journal)
        try await store.connect(to: client, persistence: disk)
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: PreviewData.workspace(), name: "Mac", version: "1", protocol: 1,
                                capabilities: ["mobile:task-create"])
        })
        let draft = draft()
        let sending = Task { try await store.createRemoteTask(draft) }
        await disk.waitForBlock()
        #expect(connection.sent.isEmpty)
        #expect(store.preferences.pendingTaskCreation == nil)
        await #expect(throws: MacError.self) { try await store.createRemoteTask(draft) }
        store.detach()
        await disk.resume()
        await #expect(throws: MacError.disconnected) { try await sending.value }
        #expect(connection.sent.isEmpty)
        #expect(store.preferences.pendingTaskCreation == nil)
        #expect(await disk.document?.preferences.pendingTaskCreation == draft)
    }
}

private actor GatedDisk: WorkspacePersistence {
    let blockLoad: Bool
    var block: WorkspaceChanges?
    var document: WorkspaceDocument?
    var writes: [WorkspaceChanges] = []
    private var continuation: CheckedContinuation<Void, Never>?
    private var observer: CheckedContinuation<Void, Never>?

    init(blockLoad: Bool = false, block: WorkspaceChanges? = nil, document: WorkspaceDocument? = nil) {
        self.blockLoad = blockLoad
        self.block = block
        self.document = document
    }
    func load(defaultSnapshot: WorkspaceSnapshot) async throws -> WorkspaceDocument? {
        if blockLoad { await pause() }
        return document
    }
    func save(_ value: WorkspaceDocument, changes: WorkspaceChanges) async throws {
        writes.append(changes)
        if changes == block {
            block = nil
            await pause()
        }
        document = value
    }
    private func pause() async {
        await withCheckedContinuation { waiting in
            continuation = waiting
            observer?.resume()
            observer = nil
        }
    }
    func waitForBlock() async {
        guard continuation == nil else { return }
        await withCheckedContinuation { observer = $0 }
    }
    func resume() {
        continuation?.resume()
        continuation = nil
    }
}

extension WorkspacePersistenceTests {
    @Test func queueCommitIsInvisibleUntilDurableAndSurvivesInterleavedPreferences() async throws {
        let disk = GatedDisk(block: .preferences, document: WorkspaceDocument(snapshot: PreviewData.workspace()))
        let store = WorkspaceStore()
        try await store.connect(to: client(), persistence: disk)
        let id = try #require(store.sessions.first?.id)
        let scope = try #require(store.conversationScope(id, transcriptIdentity: "agent"))
        let key = scope.session.storageKey
        let first = Task { try await store.commitAgentQueue(in: scope) { $0.enqueue("first", in: scope) } }
        await disk.waitForBlock()
        #expect(store.agentMessageQueues == nil)
        store.preferences.terminalSize = 17
        let flush = Task { await store.flushPersistence() }
        await Task.yield()
        let second = Task { try await store.commitAgentQueue(in: scope) { $0.enqueue("second", in: scope) } }
        await disk.resume()
        try await first.value
        try await second.value
        await flush.value
        #expect(await disk.document?.preferences.agentMessageQueues?[key]?.messages.map(\.text) == ["first", "second"])
        #expect(await disk.document?.preferences.terminalSize == 17)
        let firstID = try #require(store.agentMessageQueues?[key]?.messages.first?.id)
        try await store.commitAgentQueue(in: scope) { $0.remove(firstID) }
        let restarted = WorkspaceStore()
        try await restarted.connect(to: client(), persistence: disk)
        #expect(restarted.agentMessageQueues?[key]?.messages.map(\.text) == ["second"])
    }
}

extension WorkspacePersistenceTests {
    @Test(arguments: [true, false])
    func deliveryLeaseExcludesAnotherModelAndRollsBackOnlyUndispatchedReservations(dispatched: Bool) async throws {
        let disk = GatedDisk(document: WorkspaceDocument(snapshot: PreviewData.workspace()))
        let store = WorkspaceStore()
        try await store.connect(to: client(), persistence: disk)
        let id = try #require(store.sessions.first?.id)
        let scope = try #require(store.conversationScope(id, transcriptIdentity: "live"))
        let key = scope.session.storageKey
        try await store.commitAgentQueue(in: scope) { $0.enqueue("deliver", in: scope) }
        let head = try #require(store.agentMessageQueues?[key]?.messages.first)
        let lease = try #require(store.claimAgentDelivery(in: scope, message: head))
        #expect(store.claimAgentDelivery(in: scope, message: head) == nil)
        try await store.commitAgentQueue(in: scope, delivery: lease) { $0.failed(head.id, reason: AgentMessageQueue.unconfirmedDelivery) }
        #expect(store.deliveringMessage(in: scope) == head.id)
        await #expect(throws: CancellationError.self) {
            try await store.commitAgentQueue(in: scope) { $0.retry(head.id) }
        }
        await #expect(throws: CancellationError.self) {
            try await store.commitAgentQueue(in: scope) { $0.remove(head.id) }
        }
        try await store.commitAgentQueue(in: scope) { $0.enqueue("next", in: scope) }
        if dispatched { #expect(store.markDispatched(lease)) }
        store.detach()
        await store.flushPersistence()
        let messages = await disk.document?.preferences.agentMessageQueues?[key]?.messages
        #expect(messages?.map(\.text) == ["deliver", "next"])
        #expect((messages?.first?.failure != nil) == dispatched)
        #expect(store.agentMessageQueues == nil)
    }

    @Test func commitDuringDetachAcknowledgesOriginalDiskOnly() async throws {
        let disk = GatedDisk(block: .preferences, document: WorkspaceDocument(snapshot: PreviewData.workspace()))
        let store = WorkspaceStore()
        try await store.connect(to: client(), persistence: disk)
        let id = try #require(store.sessions.first?.id)
        let scope = try #require(store.conversationScope(id, transcriptIdentity: "live"))
        let commit = Task { try await store.commitAgentQueue(in: scope) { $0.enqueue("captured", in: scope) } }
        await disk.waitForBlock()
        store.detach()
        await disk.resume()
        try await commit.value
        #expect(store.agentMessageQueues == nil)
        #expect(await disk.document?.preferences.agentMessageQueues?[scope.session.storageKey]?.messages.first?.text == "captured")
    }
}
