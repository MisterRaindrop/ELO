import Foundation
import MoshiCore
import XCTest
import UIKit
@testable import Moshi

@MainActor final class WaveOneSafetyTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    private let first = ConversationScope(pairingKey: "a", hostID: "local", sessionID: "s", transcriptIdentity: "first")
    private let other = ConversationScope(pairingKey: "b", hostID: "local", sessionID: "s", transcriptIdentity: "first")
    private let restarted = ConversationScope(pairingKey: "a", hostID: "local", sessionID: "s", transcriptIdentity: "next")

    func testUnresolvedLegacyUploadNeedsExplicitAdoption() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let queue = AttachmentUploadQueue(directory: root)
        let fileResult = await queue.enqueueImageData(Data([1]), fileName: "old.png", scope: first)
        var file = try XCTUnwrap(fileResult)
        file.scope = nil
        try JSONEncoder().encode([file]).write(to: root.appending(path: "queue.json"))
        let reopened = AttachmentUploadQueue(directory: root)
        await reopened.waitForRestore()
        XCTAssertTrue(reopened.items(for: first).isEmpty)
        await reopened.retry(id: file.id, in: first, isCurrent: { true }) { _, _ in XCTFail("legacy delivery") }
        await reopened.adoptLegacy(id: file.id, into: first)
        XCTAssertEqual(reopened.items(for: first).first?.status, .failed)
        await reopened.flush(for: first, isCurrent: { true }) { _, _ in XCTFail("adoption is not upload") }
        await reopened.retry(id: file.id, in: first, isCurrent: { true }) { _, data in XCTAssertEqual(try Data(contentsOf: data), Data([1])) }
        XCTAssertEqual(reopened.items.first?.status, .uploaded)
    }

    func testWrongTargetAndLateReceiptCannotDeliver() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let queue = AttachmentUploadQueue(directory: root)
        let fileResult = await queue.enqueueImageData(Data([1]), fileName: "preview.png", scope: first)
        let file = try XCTUnwrap(fileResult)
        for scope in [other, restarted, first.session] {
            XCTAssertTrue(queue.items(for: scope).isEmpty)
            await queue.retry(id: file.id, in: scope, isCurrent: { true }) { _, _ in XCTFail("wrong target") }
        }
        XCTAssertEqual(queue.items.first?.attemptCount, 0)
        var current = first
        await queue.retry(id: file.id, in: first, isCurrent: { current == self.first }) { _, _ in
            current = self.restarted
        }
        XCTAssertEqual(queue.items.first?.status, .failed)
        XCTAssertNil(queue.items.first?.retryAfter)
        XCTAssertFalse(SessionScratch.session(first) === SessionScratch.session(other))
        XCTAssertFalse(SessionScratch.session(first) === SessionScratch.session(restarted))
    }

    func testCompactRoutesAlwaysSelectTheVisibleStack() {
        let nav = NavigationCoordinator(compact: true)
        nav.openBotsList()
        nav.openFullSearch()
        nav.openTerminal("s")
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.workRootPage, .home)
        XCTAssertEqual(nav.selectedTab, .feed)
        XCTAssertEqual(nav.feedPath.last, .terminal(sessionID: "s", siblingIDs: ["s"]))
        XCTAssertFalse(nav.showFullSearch)
        nav.push(.dailyChat(chatID: "day"))
        XCTAssertEqual(nav.world, .chat)
        XCTAssertTrue(nav.chatPath.isEmpty)
        XCTAssertEqual(nav.activeDailyChatID, "day")
        nav.selectTab(.bot)
        nav.push(.chat(conversationID: "bot"))
        XCTAssertEqual(nav.workRootPage, .bots)
        XCTAssertEqual(nav.botPath.last, .chat(conversationID: "bot"))
        nav.systemPath = [.usage]
        nav.selectTab(.system)
        XCTAssertTrue(nav.showFullSettings)
        XCTAssertEqual(nav.fullSettingsPath, [.usage])
        nav.showServer("server")
        XCTAssertFalse(nav.showFullSettings)
        XCTAssertEqual(nav.workRootPage, .home)
        XCTAssertEqual(nav.feedPath, [.server(hostID: "server")])
    }

    func testLateDailyReceiptCannotClearAnotherPageOrImportedDraft() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let drafts = DraftPersistenceHelper(fileURL: root.appending(path: "drafts.json"))
        let key = DraftKey.scoped(.daily, first)
        drafts.save("one", for: key)
        let old = DailyChatSubmission(scope: first, revision: 1, payload: ["text": "one"], retry: nil)
        drafts.beginSubmission(old)
        drafts.save("two", for: key)
        XCTAssertFalse(drafts.clearSubmittedDraft(old))

        let second = DailyChatSubmission(scope: first, revision: 2, payload: ["text": "two"], retry: old)
        drafts.beginSubmission(second)
        try await drafts.importShare(id: "share", text: "three", images: [], for: key)
        XCTAssertFalse(drafts.clearSubmittedDraft(second))
        let merged = await drafts.load(for: key)
        XCTAssertEqual(merged, "two\n\nthree")

        let fresh = DailyChatSubmission(scope: first, revision: 3, payload: ["text": "two\n\nthree"], retry: second)
        drafts.beginSubmission(fresh)
        drafts.endSubmission(old)
        drafts.save("independent", for: .scoped(.daily, other))
        XCTAssertTrue(drafts.clearSubmittedDraft(fresh))
        await drafts.flushAndWait()
        let cleared = await drafts.load(for: key)
        XCTAssertNil(cleared)
    }

    func testShareImagesAndTextSurviveInboxCleanupAndReopen() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let inbox = MoshiShareInboxStore(containerURL: root)
        let id = UUID().uuidString
        let directory = inbox.sharedAttachmentsDirectory().appending(component: id)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appending(component: "note.txt")
        let photo = directory.appending(component: "pic.png")
        try Data("文件内容".utf8).write(to: file)
        let bytes = UIGraphicsImageRenderer(size: CGSize(width: 6, height: 6)).pngData { context in
            context.cgContext.fill(CGRect(x: 0, y: 0, width: 6, height: 6))
        }
        try bytes.write(to: photo)
        let item = MoshiSharedPayload(id: id, text: "说明", url: URL(string: "https://example.com/"),
                                      filePaths: [file.path, photo.path])
        try inbox.enqueue(item)
        let content = try await SharedChatContent.read(item, from: inbox)
        XCTAssertTrue(content.text.contains("说明\nhttps://example.com/"))
        XCTAssertTrue(content.text.contains("文件内容"))
        XCTAssertEqual(content.images.count, 1)
        XCTAssertEqual(inbox.pending(), [item])
        let url = root.appending(path: "drafts.json")
        let drafts = DraftPersistenceHelper(fileURL: url)
        let key = DraftKey.scoped(.daily, first)
        drafts.save("已有内容", for: key)
        try await drafts.importShare(id: id, text: content.text, images: content.images, for: key)
        try inbox.finishImport(item)
        XCTAssertTrue(inbox.pending().isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
        let reopened = try DraftStore(fileURL: url)
        let saved = await reopened.record(for: key)
        XCTAssertEqual(saved?.text, "已有内容\n\n" + content.text)
        XCTAssertEqual(saved?.images, content.images)
    }

    func testImportRejectsSymlinksAndOrphanSweepProtectsPendingAndFreshShares() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let inbox = MoshiShareInboxStore(containerURL: root)
        let base = inbox.sharedAttachmentsDirectory()
        let now = Date()
        func makeFolder(old: Bool) throws -> URL {
            let url = base.appending(component: UUID().uuidString)
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
            if old {
                try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-100_000)], ofItemAtPath: url.path)
            }
            return url
        }
        let pending = try makeFolder(old: true)
        let orphan = try makeFolder(old: true)
        let fresh = try makeFolder(old: false)
        let secret = root.appending(path: "outside")
        try Data("not shared".utf8).write(to: secret)
        let symlink = fresh.appending(component: "link")
        try FileManager.default.createSymbolicLink(at: symlink, withDestinationURL: secret)
        let malformed = MoshiSharedPayload(id: fresh.lastPathComponent, filePaths: [symlink.path])
        try inbox.enqueue(malformed)
        XCTAssertThrowsError(try inbox.validatedFiles(for: malformed))
        XCTAssertThrowsError(try inbox.finishImport(malformed))
        XCTAssertEqual(inbox.pending(), [malformed])
        try inbox.consume(id: malformed.id)
        try inbox.enqueue(MoshiSharedPayload(id: pending.lastPathComponent, text: "keep"))
        try inbox.collectOrphans(now: now)
        XCTAssertTrue(FileManager.default.fileExists(atPath: pending.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: fresh.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: secret.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path))
    }
}

extension WaveOneSafetyTests {
    func testExternalPromptRestoresWithoutChatMountAndSurvivesRelaunch() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appending(path: "drafts.json")
        let key = DraftKey.scoped(.chat, first)
        let saved = DraftPersistenceHelper(fileURL: url)
        saved.save("existing", for: key)
        await saved.flushAndWait()

        let drafts = DraftPersistenceHelper(fileURL: url)
        let pool = SessionScratch.Pool(drafts: drafts)
        let scratch = pool.session(first)
        XCTAssertFalse(scratch.chatReady)
        await scratch.restore()
        scratch.appendChat("workflow")
        await scratch.restoreChat()
        scratch.appendChat("screenshot", separator: "\n")
        await drafts.flushAndWait()
        let latest = await DraftPersistenceHelper(fileURL: url).load(for: key)
        XCTAssertEqual(latest, "existing\n\nworkflow\nscreenshot")
    }

    func testInFlightChatPinsScratchAndStaleReceiptCannotClearSameTextRevision() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appending(path: "drafts.json")
        let drafts = DraftPersistenceHelper(fileURL: url)
        let pool = SessionScratch.Pool(drafts: drafts)
        let scratch = pool.session(first)
        scratch.chatDraft = "same"
        let receipt = try XCTUnwrap(scratch.beginChatSend())
        await pool.trim(memoryWarning: true)?.value
        XCTAssertTrue(pool.session(first) === scratch)
        scratch.chatDraft = "edited"
        scratch.chatDraft = "same"
        scratch.finishChatSend(receipt, sent: true)
        XCTAssertEqual(scratch.chatDraft, "same")
        let earlier = try XCTUnwrap(scratch.beginChatSend())
        let replacement = SessionScratch.Pool(drafts: drafts)
        let fresh = replacement.session(first)
        fresh.chatDraft = "new page"
        scratch.finishChatSend(earlier, sent: true)
        await drafts.flushAndWait()
        let latest = await DraftPersistenceHelper(fileURL: url).load(for: .scoped(.chat, first))
        XCTAssertEqual(latest, "new page")
        let accepted = try XCTUnwrap(fresh.beginChatSend())
        fresh.finishChatSend(accepted, sent: true)
        await drafts.flushAndWait()
        let removed = await drafts.load(for: .scoped(.chat, first))
        XCTAssertNil(removed)
    }

    func testCachedPreviewCannotApproveAndLiveCursorRestoresEligibility() async throws {
        let agent = AgentSessionModel()
        let entry = AgentTranscriptEntry(["id": "preview", "kind": "assistant", "text": "hello"])
        agent.hydratePreview(.init(identity: "a", entries: [entry]))
        XCTAssertTrue(agent.showingCachedPreview)
        try await agent.applyTranscriptPage(["available": true, "identity": "a", "cursor": "live",
                                            "agentSessionID": "stable", "state": "idle", "events": []])
        XCTAssertFalse(agent.showingCachedPreview)
        XCTAssertEqual(agent.transcript.agentSessionID, "stable")
    }
}

extension WaveOneSafetyTests {
    func testChangedSamplingSharesTextButRejectsOldTerminalReceipt() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appending(path: "drafts.json")
        let pool = SessionScratch.Pool(drafts: DraftPersistenceHelper(fileURL: url))
        func scope(_ checksum: String) -> ConversationScope {
            ConversationScope(pairingKey: "pair", hostID: "host", sessionID: "s",
                              transcriptIdentity: checksum, agentSessionID: "stable")
        }
        let original = pool.session(scope("old"))
        original.presented = true
        original.text = "old"
        let submitted = original.version
        original.chatDraft = "draft"
        let editor = pool.chatEditor(for: scope("new"))
        XCTAssertTrue(editor === original)
        try await editor.importChat(id: "prompt", text: "incoming")
        XCTAssertEqual(original.chatDraft, "draft\n\nincoming")
        original.presented = false
        let next = pool.session(scope("new"))
        await next.restore()
        XCTAssertEqual(next.text, "old")
        XCTAssertEqual(next.chatDraft, "draft\n\nincoming")
        next.text = "keep"
        original.clearTerminalText(ifVersion: submitted)
        await original.restore()
        XCTAssertEqual(original.text, "keep")
        await pool.drafts.flushAndWait()
        let disk = await DraftPersistenceHelper(fileURL: url).load(for: .scoped(.terminal, scope("third")))
        XCTAssertEqual(disk, "keep")
    }
}
