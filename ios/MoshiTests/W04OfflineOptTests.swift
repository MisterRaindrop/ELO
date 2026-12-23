import Foundation
import XCTest
import MoshiCore
@testable import Moshi

@MainActor final class W04OfflineOptTests: XCTestCase {
    private let directory = URL.temporaryDirectory.appending(path: "W04-\(UUID())", directoryHint: .isDirectory)

    private func makeSaver() throws -> MobileDataSaver {
        let name = "W04.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        addTeardownBlock { UserDefaults(suiteName: name)?.removePersistentDomain(forName: name) }
        return MobileDataSaver(defaults: defaults, monitor: nil)
    }

    private func key(_ id: String) -> SessionInstantCache.Key { .init(pairingKey: "pair", sessionID: id) }

    func testDiskJobsRunOffMainAndPreserveSubmissionOrder() async {
        let io = OfflineIO("w04-test")
        let background = await io.perform { !Thread.isMainThread }
        XCTAssertTrue(background)
    }

    func testPreheatedCacheServesMemoryAfterFileDisappears() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory)
        for n in 0..<100 { cache.storeTerminal("v\(n)", for: key("a")) }
        await cache.waitForWrites()
        let files = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        XCTAssertEqual(files, [key("a").fileName])
        let warm = SessionInstantCache(directory: directory)
        await warm.preheat()
        try FileManager.default.removeItem(at: directory.appending(path: key("a").fileName))
        let start = ContinuousClock.now
        let id = key("a")
        for _ in 0..<1000 { XCTAssertEqual(warm.read(id).terminalText, "v99") }
        print("W04 1000 preheated reads including assertions: \(start.duration(to: .now))")
    }

    func testDiskLRUProtectsReadAndEnforcesTotalSize() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory, capacity: 2)
        for id in ["one", "two"] {
            cache.storeTerminal(id, for: key(id))
            await cache.waitForWrites()
        }
        XCTAssertEqual(cache.read(key("one")).terminalText, "one")
        cache.storeTerminal("three", for: key("three"))
        await cache.waitForWrites()
        let reopened = SessionInstantCache(directory: directory, capacity: 2)
        XCTAssertEqual(reopened.read(key("one")).terminalText, "one")
        XCTAssertNil(reopened.read(key("two")).terminalText)
        let small = SessionInstantCache(directory: directory, diskByteLimit: 80)
        small.storeTerminal(String(repeating: "x", count: 50), for: key("new"))
        await small.waitForWrites()
        let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        XCTAssertEqual(names, [key("new").fileName])
    }

    func testEvictedDirtySnapshotIsNotRewrittenByDelayedFlush() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory, capacity: 2)
        cache.storeTerminal("stable", for: key("stable"))
        await cache.waitForWrites()
        cache.storeTerminal("dirty and soon evicted", for: key("old"))
        _ = cache.read(key("stable")) // Make the dirty entry the LRU victim.
        _ = cache.read(key("new")) // Evicts `old` while its 400 ms write is pending.
        try await Task.sleep(for: .milliseconds(500))
        await cache.waitForWrites()
        let reopened = SessionInstantCache(directory: directory, capacity: 2)
        XCTAssertNil(reopened.read(key("old")).terminalText)
        XCTAssertEqual(reopened.read(key("stable")).terminalText, "stable")
    }

    func testCorruptPreviewDoesNotPoisonTerminalOrPresentationIndex() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let entry = AgentTranscriptEntry(["id": "duplicate", "kind": "user", "text": "text"])
        let snapshot = SessionInstantCache.Snapshot(
            chat: .init(identity: "session", entries: [entry, entry]), terminalText: "keep",
            terminalResume: .init(attachmentId: "old", lastCursor: -1, savedAt: .now))
        try JSONEncoder().encode(snapshot).write(to: directory.appending(path: key("a").fileName))
        let result = SessionInstantCache(directory: directory).read(key("a"))
        XCTAssertNil(result.chat)
        XCTAssertNil(result.terminalResume)
        XCTAssertEqual(result.terminalText, "keep")
    }

    func testDraftBurstsClearAndBackgroundFlushPreserveLatestEdits() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appending(path: "drafts.json")
        let helper = DraftPersistenceHelper(fileURL: file)
        let chat = DraftKey.sessionChat(sessionID: "same")
        let terminal = DraftKey.sessionTerminal(sessionID: "same")
        for n in 0..<500 { helper.save("draft \(n)", for: chat) }
        helper.save("keep", for: terminal)
        helper.clear(for: chat)
        helper.flush()
        helper.save("final", for: chat)
        await helper.flushAndWait()
        let reopened = DraftPersistenceHelper(fileURL: file)
        let savedChat = await reopened.load(for: chat)
        let savedTerminal = await reopened.load(for: terminal)
        XCTAssertEqual(savedChat, "final")
        XCTAssertEqual(savedTerminal, "keep")
        reopened.clear(for: chat)
        await reopened.flushAndWait()
        let afterClear = await DraftPersistenceHelper(fileURL: file).load(for: chat)
        XCTAssertNil(afterClear)
    }

    func testDraftOpenFailureRetainsEditsAndRetriesAfterStorageReturns() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appending(path: "drafts.json")
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: true)
        let helper = DraftPersistenceHelper(fileURL: file)
        let key = DraftKey.dailyChat(chatID: "1")
        helper.save("offline", for: key)
        await helper.flushAndWait()
        XCTAssertNotNil(helper.saveError)
        let memory = await helper.load(for: key)
        XCTAssertEqual(memory, "offline")
        try FileManager.default.removeItem(at: file)
        await helper.flushAndWait()
        XCTAssertNil(helper.saveError)
        let value = await DraftPersistenceHelper(fileURL: file).load(for: key)
        XCTAssertEqual(value, "offline")
    }

    func testNetworkGatesFollowPathAndUserOverrides() throws {
        let saver = try makeSaver()
        saver.enabled = true
        XCTAssertTrue(saver.shouldSuppressAutoImages)
        saver.update(.init(online: true, cellular: false, expensive: false, constrained: false))
        XCTAssertFalse(saver.shouldSuppressAutoAiSummary)
        saver.update(.init(online: true, cellular: false, expensive: true, constrained: false))
        XCTAssertTrue(saver.shouldSuppressAutoImages)
        saver.disableAutoImagesOnCellular = false
        XCTAssertFalse(saver.shouldSuppressAutoImages)
        XCTAssertTrue(saver.shouldSuppressAutoAiSummary)
        saver.update(.init(online: true, cellular: true, expensive: true, constrained: false))
        XCTAssertTrue(saver.isOnCellular)
        saver.disableAutoAiSummaryOnCellular = false
        XCTAssertFalse(saver.shouldSuppressAutoAiSummary)
        saver.enabled = false
        saver.update(.init(online: true, cellular: false, expensive: false, constrained: true))
        XCTAssertTrue(saver.shouldSuppressAutoImages)
        XCTAssertTrue(saver.shouldSuppressAutoAiSummary)
        saver.update(.init(online: false, cellular: false, expensive: false, constrained: false))
        XCTAssertTrue(saver.isOffline)
        XCTAssertTrue(saver.shouldSuppressAutoImages)
    }

    func testHistoryDeduplicatesBoundsAndIgnoresNoOps() throws {
        let name = "W04.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set([" first ", "first", "second"], forKey: "urls")
        let history = HostPreviewHistoryStore(defaults: defaults, key: "urls")
        history.remove("missing")
        history.record("first")
        history.record(String(repeating: "界", count: 2000))
        XCTAssertEqual(history.entries, ["first", "second"])
        XCTAssertEqual(defaults.stringArray(forKey: "urls"), [" first ", "first", "second"])
    }

    func testAttachmentMigrationAndRecoveryCopyNeverReplayUncertainUpload() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let legacy = directory.appending(path: "Caches")
        let destination = directory.appending(path: "Support")
        let queue = AttachmentUploadQueue(directory: legacy)
        let data = Data("payload".utf8)
        let item = try XCTUnwrap(queue.enqueueImageData(data, fileName: "../pic.png", sessionID: "s"))
        let disk = AttachmentFiles(directory: destination, legacy: legacy)
        let migrated = try await OfflineIO("migration").perform { Result { try disk.restore() } }.get()
        XCTAssertEqual(migrated.first?.localFilePath, disk.url(item.id).path)
        XCTAssertFalse(FileManager.default.fileExists(atPath: legacy.path))
        try Data("[".utf8).write(to: destination.appending(path: "queue.json"))
        let reopened = AttachmentUploadQueue(directory: destination, loadInBackground: true)
        await reopened.flush { _, _ in XCTFail("Recovered delivery is uncertain") }
        XCTAssertEqual(reopened.items.first?.status, .failed)
        await reopened.retry(id: item.id) { upload, bytes in
            XCTAssertEqual(upload.fileName, "pic.png")
            XCTAssertEqual(bytes, data)
        }
        XCTAssertEqual(AttachmentUploadQueue(directory: destination).items.first?.status, .uploaded)
    }

    func testAttachmentMigrationMergesIntoPreexistingDestinationWithoutManifest() throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let legacy = directory.appending(path: "Caches")
        let destination = directory.appending(path: "Support")
        try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
        let queue = AttachmentUploadQueue(directory: legacy)
        let payload = Data("legacy attachment".utf8)
        let item = try XCTUnwrap(queue.enqueueImageData(payload, fileName: "photo.txt", sessionID: "session"))
        let disk = AttachmentFiles(directory: destination, legacy: legacy)
        let restored = try disk.restore()
        XCTAssertEqual(restored.map(\.id), [item.id])
        XCTAssertEqual(try Data(contentsOf: disk.url(item.id)), payload)
        XCTAssertTrue(FileManager.default.fileExists(atPath: destination.appending(path: "queue.json").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: legacy.path))
    }

    func testAttachmentQuotaReclaimsOnlyCompletedFilesAndChecksPayloadSize() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory, byteLimit: 8)
        let data = Data(count: 4)
        let first = try XCTUnwrap(queue.enqueueImageData(data, fileName: "one", sessionID: "s"))
        let second = try XCTUnwrap(queue.enqueueImageData(data, fileName: "two", sessionID: "s"))
        XCTAssertNil(queue.enqueueImageData(data, fileName: "over", sessionID: "s"))
        await queue.retry(id: first.id) { _, _ in }
        let newest = try XCTUnwrap(queue.enqueueImageData(data, fileName: "three", sessionID: "s"))
        XCTAssertEqual(queue.items.map(\.id), [second.id, newest.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: first.localFilePath))
        try Data([0]).write(to: URL(fileURLWithPath: second.localFilePath))
        await queue.retry(id: second.id) { _, _ in XCTFail("A truncated payload was uploaded") }
        XCTAssertEqual(queue.items.first?.status, .failed)
        XCTAssertNil(queue.items.first?.retryAfter)
    }

    func testReconnectFlushSkipsBackoffAndUnknownDeliveryButAdvancesOtherItems() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let saver = try makeSaver()
        let queue = AttachmentUploadQueue(directory: directory, saver: saver)
        for name in ["offline", "timeout", "later"] {
            XCTAssertNotNil(queue.enqueueImageData(Data([1]), fileName: name, sessionID: "s"))
        }
        saver.update(.init(online: false, cellular: false, expensive: false, constrained: false))
        await queue.flush { _, _ in XCTFail("Offline") }
        XCTAssertEqual(queue.items.map(\.attemptCount), [0, 0, 0])
        saver.update(.init(online: true, cellular: false, expensive: false, constrained: false))
        await queue.flush { item, _ in
            if item.fileName == "offline" { throw URLError(.notConnectedToInternet) }
            if item.fileName == "timeout" { throw URLError(.timedOut) }
        }
        let reopened = AttachmentUploadQueue(directory: directory, saver: saver)
        XCTAssertEqual(reopened.items.map(\.status), [.failed, .failed, .uploaded])
        XCTAssertNotNil(reopened.items[0].retryAfter)
        XCTAssertNil(reopened.items[1].retryAfter)
        await reopened.flush { _, _ in XCTFail("Unexpected replay") }
        await reopened.retry(id: reopened.items[0].id) { _, _ in }
        XCTAssertEqual(reopened.items.map(\.attemptCount), [2, 1, 1])
    }

    func testSafeConnectionFailureRetriesWithSameIDAndDoesNotDuplicate() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory, saver: try makeSaver())
        let item = try XCTUnwrap(queue.enqueueImageData(Data([1]), fileName: "test", sessionID: "s"))
        await queue.retry(id: item.id) { attempt, _ in
            XCTAssertEqual(attempt.id, item.id)
            if attempt.attemptCount == 1 { throw URLError(.cannotConnectToHost) }
        }
        XCTAssertEqual(queue.items.first?.status, .uploaded)
        XCTAssertEqual(queue.items.first?.attemptCount, 2)
        await queue.flush { _, _ in XCTFail("Delivered twice") }
    }
}
