import Foundation
import Testing
@testable import MoshiCore

@MainActor struct CacheRecoveryTests {
    private func directory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appending(path: "Moshi-cache-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
    private func client(_ name: String = "one") -> MacClient {
        MacClient(credentials: PairedMac(baseURL: URL(string: "https://127.0.0.1:48847")!, fingerprint: String(repeating: "a", count: 64), token: "unused", name: name, deviceID: name))
    }
    private func response() -> MacSnapshotResponse {
        var workspace = PreviewData.workspace()
        workspace.tasks.removeAll { $0.id != "v1" }
        return MacSnapshotResponse(workspace: workspace, name: "Temporary Mac", version: "test", protocol: 1, capabilities: ["mobile:task-create"])
    }
    @Test func repairsOnlyAfterBackupAndKeepsInMemoryDraftsAcrossRelaunch() async throws {
        let root = try directory(); defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "cache.json"))
        let original = Data([0, 255, 3, 123]); try original.write(to: disk.url)
        let store = WorkspaceStore(); let mac = client()
        await #expect(throws: (any Error).self) { try await store.connect(to: mac, persistence: disk) }
        store.preferences.appearance = .beige
        store.preferences.focusedTaskIDs = ["v1", "deleted"]
        store.preferences.terminalAlwaysDark = true
        #expect(try Data(contentsOf: disk.url) == original)
        let fresh = response()
        try await store.repairRemoteCache(using: { fresh })
        #expect(!store.cacheNeedsRepair && !store.isRepairingCache && store.persistenceError == nil)
        #expect(store.snapshot == fresh.workspace)
        #expect(store.cacheBackups.count == 1)
        let backup = try #require(store.cacheBackups.first)
        #expect(try Data(contentsOf: backup) == original)
        store.preferences.terminalSize = 19
        await store.flushPersistence()
        let reopened = WorkspaceStore(); try await reopened.connect(to: mac, persistence: disk)
        #expect(reopened.cacheBackups == [backup])
        #expect(reopened.preferences.terminalSize == 19 && reopened.preferences.appearance == .beige)
        #expect(reopened.preferences.focusedTaskIDs == ["v1"])
        #expect(reopened.preferences.terminalAlwaysDark == true)
        #expect(try Data(contentsOf: backup) == original)
        await #expect(throws: (any Error).self) { try await reopened.repairRemoteCache(using: response) }
        #expect(try await disk.recoveryBackups().count == 1)
    }
    @Test func networkFailureOrCancellationNeverReplacesTheOriginal() async throws {
        let root = try directory(); defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "cache.json"))
        let original = Data("broken cache".utf8); try original.write(to: disk.url)
        let store = WorkspaceStore()
        await #expect(throws: (any Error).self) { try await store.connect(to: client(), persistence: disk) }
        await #expect(throws: URLError(.notConnectedToInternet)) {
            try await store.repairRemoteCache(using: { throw URLError(.notConnectedToInternet) })
        }
        let task = Task { try await store.repairRemoteCache(using: response) }
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(store.cacheNeedsRepair && !store.isRepairingCache)
        #expect(try await disk.recoveryBackups().isEmpty)
        #expect(try Data(contentsOf: disk.url) == original)
    }
    @Test func switchedConnectionAndDuplicateRepairCannotCommitOldSnapshot() async throws {
        let root = try directory(); defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "cache.json"))
        let original = Data("damaged".utf8); try original.write(to: disk.url)
        let store = WorkspaceStore(); let mac = client()
        await #expect(throws: (any Error).self) { try await store.connect(to: mac, persistence: disk) }
        var resume: CheckedContinuation<MacSnapshotResponse, Never>?
        let repair = Task { try await store.repairRemoteCache(using: { await withCheckedContinuation { resume = $0 } }) }
        while resume == nil { await Task.yield() }
        #expect(store.isRepairingCache)
        await #expect(throws: (any Error).self) { try await store.repairRemoteCache(using: response) }
        // Even reconnecting the same client creates a new storage scope.
        let other = FileWorkspacePersistence(url: root.appending(path: "new.json"))
        try await store.connect(to: mac, persistence: other)
        resume?.resume(returning: response())
        await #expect(throws: MacError.disconnected) { try await repair.value }
        #expect(store.snapshot.tasks.isEmpty && !store.isRepairingCache)
        #expect(try Data(contentsOf: disk.url) == original)
        #expect(try await disk.recoveryBackups().isEmpty)
        #expect(try await other.load() == nil)
    }
    @Test func backupFailureLeavesCacheLockedAndCanRetry() async throws {
        let root = try directory(); defer { try? FileManager.default.removeItem(at: root) }
        let disk = FileWorkspacePersistence(url: root.appending(path: "cache.json"))
        let original = Data("bad JSON".utf8); try original.write(to: disk.url)
        let store = WorkspaceStore()
        await #expect(throws: (any Error).self) { try await store.connect(to: client(), persistence: disk) }
        let obstruction = root.appending(path: "CacheBackups"); try Data("not a directory".utf8).write(to: obstruction)
        await #expect(throws: (any Error).self) { try await store.repairRemoteCache(using: response) }
        #expect(store.cacheNeedsRepair && store.persistenceError != nil)
        store.preferences.appearance = .black
        #expect(try Data(contentsOf: disk.url) == original)
        await #expect(throws: (any Error).self) { try await store.retrySavingRemoteCache() }
        try FileManager.default.removeItem(at: obstruction)
        try await store.repairRemoteCache(using: response)
        #expect(try await disk.load()?.preferences.appearance == .black)
    }
    @Test func ordinaryWriteFailureRetriesWithoutDiscardingPendingCreation() async throws {
        let root = try directory(); defer { try? FileManager.default.removeItem(at: root) }
        let disk = FailingCachePersistence(url: root.appending(path: "cache.json"))
        let store = WorkspaceStore(); try await store.connect(to: client(), persistence: disk)
        disk.fail = true
        let draft = TaskCreationDraft(deviceID: "one", title: "uncertain result", note: "", stageID: "plan", priority: "medium", repo: "", completed: false, checklist: [], sessionID: "")
        store.preferences.pendingTaskCreation = draft
        await store.flushPersistence()
        #expect(store.persistenceError != nil && !store.cacheNeedsRepair && !store.canRepairCache)
        await #expect(throws: (any Error).self) { try await store.retrySavingRemoteCache() }
        disk.fail = false; try await store.retrySavingRemoteCache()
        #expect(store.persistenceError == nil)
        #expect(try await disk.load()?.preferences.pendingTaskCreation == draft)
    }
    @Test func failedReplacementKeepsBothOriginalAndCompletedBackup() async throws {
        let root = try directory()
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
            try? FileManager.default.removeItem(at: root)
        }
        let disk = FileWorkspacePersistence(url: root.appending(path: "cache.json"))
        let original = Data("cache before write failure".utf8); try original.write(to: disk.url)
        // The backup directory remains writable; the parent cannot receive the
        // atomic replacement file, reproducing failure after a successful copy.
        try FileManager.default.createDirectory(at: root.appending(path: "CacheBackups/cache.json"), withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: root.path)
        await #expect(throws: (any Error).self) { try await disk.rebuild(WorkspaceDocument(snapshot: response().workspace)) }
        #expect(try Data(contentsOf: disk.url) == original)
        let backup = try #require(try await disk.recoveryBackups().first)
        #expect(try Data(contentsOf: backup) == original)
    }
}

@MainActor private final class FailingCachePersistence: WorkspacePersistence {
    let disk: FileWorkspacePersistence
    var fail = false
    init(url: URL) { disk = FileWorkspacePersistence(url: url) }
    func load(defaultSnapshot: WorkspaceSnapshot) async throws -> WorkspaceDocument? { try await disk.load(defaultSnapshot: defaultSnapshot) }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) async throws {
        if fail { throw CocoaError(.fileWriteOutOfSpace) }
        try await disk.save(document, changes: changes)
    }
}
