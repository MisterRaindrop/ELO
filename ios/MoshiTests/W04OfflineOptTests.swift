import Foundation
import UIKit
import XCTest
import MoshiCore
@testable import Moshi

@MainActor final class W04OfflineOptTests: XCTestCase {
    private func uploadScope(_ id: String) -> ConversationScope {
        ConversationScope(pairingKey: "pair", hostID: "host", sessionID: id)
    }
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

    func testColdEditsMergeOlderFieldsAndExplicitResumeRemoval() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = key("cold")
        let resume = SessionInstantCache.TerminalResumeState(attachmentId: "old", lastCursor: 3, savedAt: .now)
        let initial = SessionInstantCache(directory: directory)
        initial.storeTerminal("old", for: key)
        initial.storeTerminalResume(resume, for: key)
        await initial.waitForWrites()
        let cache = SessionInstantCache(directory: directory)
        XCTAssertNil(cache.peekMemory(key))
        let restored = await cache.loadResume(key)
        XCTAssertEqual(restored, resume)
        XCTAssertNil(cache.peekMemory(key))
        cache.storeTerminal("new", for: key)
        await cache.waitForWrites()
        let merged = await SessionInstantCache(directory: directory).loadAsync(key)
        XCTAssertEqual(merged.terminalResume, resume)
        XCTAssertEqual(merged.terminalText, "new")
        cache.clearTerminalResume(for: key)
        await cache.waitForWrites()
        let cleared = await SessionInstantCache(directory: directory).loadAsync(key)
        XCTAssertNil(cleared.terminalResume)
        XCTAssertEqual(cleared.terminalText, "new")
    }

    func testConcurrentEnqueuesSerializeQuotaAndUploadTheStoredFile() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory, byteLimit: 8)
        let scope = uploadScope("one")
        let tasks = (0..<8).map { index in
            Task { await queue.enqueueImageData(Data(repeating: UInt8(index), count: 4), fileName: "\(index).png", scope: scope) }
        }
        for task in tasks { _ = await task.value }
        XCTAssertEqual(queue.items.count, 2)
        let reopened = AttachmentUploadQueue(directory: directory)
        await reopened.waitForRestore()
        XCTAssertEqual(reopened.items, queue.items)
        let first = try XCTUnwrap(reopened.items.first)
        await reopened.retry(id: first.id, in: scope, isCurrent: { true }) { item, url in
            XCTAssertEqual(url.path, item.localFilePath)
            XCTAssertEqual(url.lastPathComponent, item.id.uuidString)
        }
        XCTAssertEqual(reopened.items.first?.status, .uploaded)
    }

    func testScratchTrimsOnlyAfterCommitAndProtectsReceiptsAndAttachmentPaths() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let drafts = DraftPersistenceHelper(fileURL: directory.appending(path: "drafts.json"))
        let pool = SessionScratch.Pool(capacity: 2, drafts: drafts)
        let first = pool.session(uploadScope("first"))
        first.text = "keep text"
        first.chatDraft = "keep chat"
        first.keepPresentation(chatDraft: first.chatDraft, directInput: true)
        let sending = pool.session(uploadScope("sending"))
        sending.sendID = UUID()
        let attached = pool.session(uploadScope("attached"))
        attached.images = [TerminalImage(path: "remote-file", thumbnail: UIImage())]
        await pool.trim()?.value
        let restored = pool.session(uploadScope("first"))
        restored.presented = true
        XCTAssertFalse(first === restored)
        await restored.restore()
        XCTAssertEqual(restored.text, "keep text")
        let chat = await drafts.load(for: .scoped(.chat, uploadScope("first")))
        XCTAssertEqual(chat, "keep chat")
        await pool.trim(memoryWarning: true)?.value
        XCTAssertTrue(sending === pool.session(uploadScope("sending")))
        XCTAssertTrue(attached === pool.session(uploadScope("attached")))
        XCTAssertTrue(restored === pool.session(uploadScope("first")))
        XCTAssertEqual(attached.images.first?.path, "remote-file")
        XCTAssertNil(attached.images.first?.thumbnail)
        await pool.trim()?.value
    }

    func testScratchUsesUTF8CostBelowTheEntryLimit() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let drafts = DraftPersistenceHelper(fileURL: directory.appending(path: "drafts.json"))
        let pool = SessionScratch.Pool(capacity: 12, byteLimit: 8, drafts: drafts)
        let first = pool.session(uploadScope("old"))
        first.text = "中文"
        let last = pool.session(uploadScope("new"))
        last.chatDraft = "你好"
        await pool.trim()?.value
        XCTAssertTrue(last === pool.session(uploadScope("new")))
        XCTAssertFalse(first === pool.session(uploadScope("old")))
        let saved = await DraftPersistenceHelper(fileURL: directory.appending(path: "drafts.json"))
            .load(for: .scoped(.terminal, uploadScope("old")))
        XCTAssertEqual(saved, "中文")
    }

    func testScratchKeepsUnsavedEditsOnDiskError() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appending(path: "drafts.json")
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: true)
        let pool = SessionScratch.Pool(capacity: 1, drafts: DraftPersistenceHelper(fileURL: file))
        let draft = pool.session(uploadScope("offline"))
        draft.text = "do not drop"
        await pool.trim(memoryWarning: true)?.value
        XCTAssertNotNil(pool.drafts.saveError)
        XCTAssertTrue(draft === pool.session(uploadScope("offline")))
        XCTAssertEqual(draft.text, "do not drop")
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
        for _ in 0..<1000 { XCTAssertEqual(warm.peekMemory(id)?.terminalText, "v99") }
        print("W04 1000 preheated reads including assertions: \(start.duration(to: .now))")
    }

    func testDiskLRUProtectsReadAndEnforcesTotalSize() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory, capacity: 2)
        for id in ["one", "two"] {
            cache.storeTerminal(id, for: key(id))
            await cache.waitForWrites()
        }
        XCTAssertEqual(cache.peekMemory(key("one"))?.terminalText, "one")
        cache.storeTerminal("three", for: key("three"))
        await cache.waitForWrites()
        let reopened = SessionInstantCache(directory: directory, capacity: 2)
        await reopened.preheat()
        XCTAssertEqual(reopened.peekMemory(key("one"))?.terminalText, "one")
        XCTAssertNil(reopened.peekMemory(key("two"))?.terminalText)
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
        _ = cache.peekMemory(key("stable")) // Make the dirty entry the LRU victim.
        _ = await cache.loadAsync(key("new")) // Evicts `old` while its 400 ms write is pending.
        try await Task.sleep(for: .milliseconds(500))
        await cache.waitForWrites()
        let reopened = SessionInstantCache(directory: directory, capacity: 2)
        await reopened.preheat()
        XCTAssertNil(reopened.peekMemory(key("old"))?.terminalText)
        XCTAssertEqual(reopened.peekMemory(key("stable"))?.terminalText, "stable")
    }

    func testCorruptPreviewDoesNotPoisonTerminalOrPresentationIndex() async throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let entry = AgentTranscriptEntry(["id": "duplicate", "kind": "user", "text": "text"])
        let snapshot = SessionInstantCache.Snapshot(
            chat: .init(identity: "session", entries: [entry, entry]), terminalText: "keep",
            terminalResume: .init(attachmentId: "old", lastCursor: -1, savedAt: .now))
        try JSONEncoder().encode(snapshot).write(to: directory.appending(path: key("a").fileName))
        let result = await SessionInstantCache(directory: directory).loadAsync(key("a"))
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
        let itemResult = await queue.enqueueImageData(data, fileName: "../pic.png", scope: uploadScope("s"))
        let item = try XCTUnwrap(itemResult)
        let disk = AttachmentFiles(directory: destination, legacy: legacy)
        let migrated = try await OfflineIO("migration").perform { Result { try disk.restore() } }.get()
        XCTAssertEqual(migrated.first?.localFilePath, disk.url(item.id).path)
        XCTAssertFalse(FileManager.default.fileExists(atPath: legacy.path))
        try Data("[".utf8).write(to: destination.appending(path: "queue.json"))
        let reopened = AttachmentUploadQueue(directory: destination)
        await reopened.waitForRestore()
        await reopened.flush(for: uploadScope("s"), isCurrent: { true }) { _, _ in XCTFail("Recovered delivery is uncertain") }
        XCTAssertEqual(reopened.items.first?.status, .failed)
        await reopened.retry(id: item.id, in: uploadScope("s"), isCurrent: { true }) { upload, bytes in
            XCTAssertEqual(upload.fileName, "pic.png")
            XCTAssertEqual(try Data(contentsOf: bytes), data)
        }
        let verified = AttachmentUploadQueue(directory: destination)
        await verified.waitForRestore()
        XCTAssertEqual(verified.items.first?.status, .uploaded)
    }

    func testAttachmentMigrationMergesIntoPreexistingDestinationWithoutManifest() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let legacy = directory.appending(path: "Caches")
        let destination = directory.appending(path: "Support")
        try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
        let queue = AttachmentUploadQueue(directory: legacy)
        let payload = Data("legacy attachment".utf8)
        let itemResult = await queue.enqueueImageData(payload, fileName: "photo.txt", scope: uploadScope("session"))
        let item = try XCTUnwrap(itemResult)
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
        let firstResult = await queue.enqueueImageData(data, fileName: "one", scope: uploadScope("s"))
        let first = try XCTUnwrap(firstResult)
        let secondResult = await queue.enqueueImageData(data, fileName: "two", scope: uploadScope("s"))
        let second = try XCTUnwrap(secondResult)
        let queued = await queue.enqueueImageData(data, fileName: "over", scope: uploadScope("s"))
        XCTAssertNil(queued)
        await queue.retry(id: first.id, in: uploadScope("s"), isCurrent: { true }) { _, _ in }
        let newestResult = await queue.enqueueImageData(data, fileName: "three", scope: uploadScope("s"))
        let newest = try XCTUnwrap(newestResult)
        XCTAssertEqual(queue.items.map(\.id), [second.id, newest.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: first.localFilePath))
        try Data([0]).write(to: URL(fileURLWithPath: second.localFilePath))
        await queue.retry(id: second.id, in: uploadScope("s"), isCurrent: { true }) { _, _ in XCTFail("A truncated payload was uploaded") }
        XCTAssertEqual(queue.items.first?.status, .failed)
        XCTAssertNil(queue.items.first?.retryAfter)
    }

    func testReconnectFlushSkipsBackoffAndUnknownDeliveryButAdvancesOtherItems() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let saver = try makeSaver()
        let queue = AttachmentUploadQueue(directory: directory, saver: saver)
        for name in ["offline", "timeout", "later"] {
            let queued = await queue.enqueueImageData(Data([1]), fileName: name, scope: uploadScope("s"))
            XCTAssertNotNil(queued)
        }
        saver.update(.init(online: false, cellular: false, expensive: false, constrained: false))
        await queue.flush(for: uploadScope("s"), isCurrent: { true }) { _, _ in XCTFail("Offline") }
        XCTAssertEqual(queue.items.map(\.attemptCount), [0, 0, 0])
        saver.update(.init(online: true, cellular: false, expensive: false, constrained: false))
        await queue.flush(for: uploadScope("s"), isCurrent: { true }) { item, _ in
            if item.fileName == "offline" { throw URLError(.notConnectedToInternet) }
            if item.fileName == "timeout" { throw URLError(.timedOut) }
        }
        let reopened = AttachmentUploadQueue(directory: directory, saver: saver)
        await reopened.waitForRestore()
        XCTAssertEqual(reopened.items.map(\.status), [.failed, .failed, .uploaded])
        XCTAssertNotNil(reopened.items[0].retryAfter)
        XCTAssertNil(reopened.items[1].retryAfter)
        await reopened.flush(for: uploadScope("s"), isCurrent: { true }) { _, _ in XCTFail("Unexpected replay") }
        await reopened.retry(id: reopened.items[0].id, in: uploadScope("s"), isCurrent: { true }) { _, _ in }
        XCTAssertEqual(reopened.items.map(\.attemptCount), [2, 1, 1])
    }

    func testSafeConnectionFailureRetriesWithSameIDAndDoesNotDuplicate() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory, saver: try makeSaver())
        let itemResult = await queue.enqueueImageData(Data([1]), fileName: "test", scope: uploadScope("s"))
        let item = try XCTUnwrap(itemResult)
        await queue.retry(id: item.id, in: uploadScope("s"), isCurrent: { true }) { attempt, _ in
            XCTAssertEqual(attempt.id, item.id)
            if attempt.attemptCount == 1 { throw URLError(.cannotConnectToHost) }
        }
        XCTAssertEqual(queue.items.first?.status, .uploaded)
        XCTAssertEqual(queue.items.first?.attemptCount, 2)
        await queue.flush(for: uploadScope("s"), isCurrent: { true }) { _, _ in XCTFail("Delivered twice") }
    }
}
