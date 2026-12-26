import CoreSpotlight
import Foundation
import XCTest
@testable import Moshi
@testable import MoshiCore

final class Wave3ControllersTests: XCTestCase {
    private func uploadScope(_ id: String) -> ConversationScope {
        ConversationScope(pairingKey: "pair", hostID: "host", sessionID: id)
    }
    @MainActor
    func testForegroundBannerIsSuppressedOnlyForTheViewedSession() {
        let ledger = NotificationDismissalLedger()
        let id = "mac/agent + 1"
        ledger.activeSessionID = id

        for key in ["sessionId", "sessionID", "session_id"] {
            XCTAssertFalse(ledger.shouldPresentBanner(userInfo: [key: id]))
            XCTAssertTrue(ledger.shouldPresentBanner(userInfo: [key: "\(id)-other"]))
            XCTAssertTrue(ledger.shouldPresentBanner(userInfo: [key: 42]))
        }
        XCTAssertFalse(ledger.shouldPresentBanner(userInfo: ["needsYou": ["sessionId": id]]))
        XCTAssertFalse(ledger.shouldPresentBanner(userInfo: ["sessionId": "", "sessionID": id]))
        XCTAssertTrue(ledger.shouldPresentBanner(userInfo: ["botConversationID": id]))
        XCTAssertTrue(ledger.shouldPresentBanner(userInfo: [:]))
        ledger.activeSessionID = nil
        XCTAssertTrue(ledger.shouldPresentBanner(userInfo: ["sessionID": id]))
    }

    func testStaleNotificationsKeepWaitingSessionsAndUnrelatedNotifications() {
        let delivered: [(identifier: String, sessionID: String?)] = [
            ("read", "viewing"), ("pending-1", "waiting"), ("resolved", "working"),
            ("bot-only", nil), ("old", "deleted"), ("pending-2", "waiting")
        ]
        XCTAssertEqual(NotificationDismissalLedger.staleNotificationIdentifiers(
            delivered: delivered, waitingApprovalSessionIDs: ["viewing", "waiting"], activeSessionID: "viewing"
        ), ["read", "resolved", "old"])
        XCTAssertEqual(NotificationDismissalLedger.staleNotificationIdentifiers(
            delivered: delivered, waitingApprovalSessionIDs: [], activeSessionID: nil
        ), ["read", "pending-1", "resolved", "old", "pending-2"])
        XCTAssertEqual(NotificationDismissalLedger.staleNotificationIdentifiers(
            delivered: [], waitingApprovalSessionIDs: ["waiting"], activeSessionID: nil
        ), [])
    }

    @MainActor
    func testAttachmentQueuePersistsMetadataAndStoresBytesUnderItsOwnDirectory() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory)
        let data = Self.png
        let itemResult = await queue.enqueueImageData(data, fileName: "../../capture.png", scope: uploadScope("one"))
        let item = try XCTUnwrap(itemResult)
        let secondResult = await queue.enqueueImageData(data, fileName: "C:\\images\\capture.png", scope: uploadScope("two"))
        let second = try XCTUnwrap(secondResult)

        XCTAssertEqual(item.fileName, "capture.png")
        XCTAssertEqual(second.fileName, item.fileName)
        XCTAssertNotEqual(second.localFilePath, item.localFilePath)
        XCTAssertEqual(item.mimeType, "image/png")
        XCTAssertEqual(item.byteCount, data.count)
        XCTAssertEqual(item.status, .queued)
        XCTAssertEqual(item.attemptCount, 0)
        XCTAssertNil(item.lastError)
        let file = URL(fileURLWithPath: item.localFilePath)
        XCTAssertEqual(file.deletingLastPathComponent().path, directory.path)
        XCTAssertEqual(try Data(contentsOf: file), data)
        let queued = await queue.enqueueImageData(Data(), fileName: "empty.png", scope: uploadScope("one"))
        XCTAssertNil(queued)
        XCTAssertEqual(queue.items(for: uploadScope("one")), [item])

        let reopened = AttachmentUploadQueue(directory: directory)
        await reopened.waitForRestore()
        XCTAssertEqual(reopened.items, [item, second])
        await reopened.remove(id: item.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: item.localFilePath))
        let verified = AttachmentUploadQueue(directory: directory)
        await verified.waitForRestore()
        XCTAssertEqual(verified.items, [second])
    }

    @MainActor
    func testAttachmentRetryPersistsFailureAndThenSuccess() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory)
        let itemResult = await queue.enqueueImageData(Self.png, fileName: "retry.png", scope: uploadScope("one"))
        let item = try XCTUnwrap(itemResult)

        await queue.retry(id: item.id, in: uploadScope("one"), isCurrent: { true }) { upload, data in
            XCTAssertEqual(upload.id, item.id)
            XCTAssertEqual(upload.status, .uploading)
            XCTAssertEqual(upload.attemptCount, 1)
            XCTAssertEqual(try Data(contentsOf: data), Self.png)
            throw UploadError.rejected
        }
        let reopened = AttachmentUploadQueue(directory: directory)
        await reopened.waitForRestore()
        let failed = try XCTUnwrap(reopened.items.first)
        XCTAssertEqual(failed.status, .failed)
        XCTAssertEqual(failed.attemptCount, 1)
        XCTAssertEqual(failed.lastError, "Upload rejected")

        await reopened.retry(id: item.id, in: uploadScope("one"), isCurrent: { true }) { upload, data in
            XCTAssertEqual(upload.status, .uploading)
            XCTAssertEqual(upload.attemptCount, 2)
            XCTAssertNil(upload.lastError)
            XCTAssertEqual(try Data(contentsOf: data), Self.png)
        }
        await reopened.retry(id: item.id, in: uploadScope("one"), isCurrent: { true }) { _, _ in XCTFail("An uploaded attachment was sent again") }
        let verified = AttachmentUploadQueue(directory: directory)
        await verified.waitForRestore()
        let uploaded = try XCTUnwrap(verified.items.first)
        XCTAssertEqual(uploaded.status, .uploaded)
        XCTAssertEqual(uploaded.attemptCount, 2)
        XCTAssertNil(uploaded.lastError)
    }

    @MainActor
    func testAttachmentFlushAndClearUploadedRespectSessionAndStatus() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory)
        let firstResult = await queue.enqueueImageData(Self.png, fileName: "first.png", scope: uploadScope("one"))
        let first = try XCTUnwrap(firstResult)
        let secondResult = await queue.enqueueImageData(Self.png, fileName: "second.png", scope: uploadScope("one"))
        let second = try XCTUnwrap(secondResult)
        let thirdResult = await queue.enqueueImageData(Self.png, fileName: "third.png", scope: uploadScope("two"))
        let third = try XCTUnwrap(thirdResult)

        await queue.flush(for: uploadScope("one"), isCurrent: { true }) { item, _ in
            XCTAssertEqual(item.sessionID, "one")
            if item.id == second.id { throw UploadError.rejected }
        }
        XCTAssertEqual(queue.items.map(\.status), [.uploaded, .failed, .queued])
        await queue.flush(for: uploadScope("two"), isCurrent: { true }) { item, _ in XCTAssertEqual(item.id, third.id) }
        XCTAssertEqual(queue.items.map(\.status), [.uploaded, .failed, .uploaded])

        await queue.clearUploaded(for: uploadScope("one"))
        XCTAssertEqual(queue.items.map(\.id), [second.id, third.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: first.localFilePath))
        XCTAssertTrue(FileManager.default.fileExists(atPath: second.localFilePath))
        XCTAssertTrue(FileManager.default.fileExists(atPath: third.localFilePath))
        let verified = AttachmentUploadQueue(directory: directory)
        await verified.waitForRestore()
        XCTAssertEqual(verified.items, queue.items)
    }

    @MainActor
    func testOverlappingRetryDoesNotResendAndCompletionAfterRemovalIsIgnored() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory)
        let itemResult = await queue.enqueueImageData(Self.png, fileName: "test.png", scope: uploadScope("one"))
        let item = try XCTUnwrap(itemResult)
        let gate = UploadGate()
        let uploading = Task {
            await queue.retry(id: item.id, in: uploadScope("one"), isCurrent: { true }) { _, _ in await gate.suspendUpload() }
        }
        await gate.waitUntilUploadStarts()
        XCTAssertEqual(queue.items.first?.status, .uploading)
        await queue.retry(id: item.id, in: uploadScope("one"), isCurrent: { true }) { _, _ in XCTFail("An in-flight attachment was sent again") }

        await queue.remove(id: item.id)
        await gate.finishUpload()
        await uploading.value
        XCTAssertTrue(queue.items.isEmpty)
        let verified = AttachmentUploadQueue(directory: directory)
        await verified.waitForRestore()
        XCTAssertTrue(verified.items.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: item.localFilePath))
    }

    @MainActor
    func testQueueRecoversAStoredUploadingItemAfterRestart() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = AttachmentUploadQueue(directory: directory)
        let itemResult = await queue.enqueueImageData(Self.png, fileName: "interrupted.png", scope: uploadScope("one"))
        var item = try XCTUnwrap(itemResult)
        item.status = .uploading
        item.attemptCount = 1
        try JSONEncoder().encode([item]).write(to: directory.appendingPathComponent("queue.json"))

        let reopened = AttachmentUploadQueue(directory: directory)
        await reopened.waitForRestore()
        XCTAssertEqual(reopened.items.first?.status, .failed)
        XCTAssertNotNil(reopened.items.first?.lastError)
        await reopened.retry(id: item.id, in: uploadScope("one"), isCurrent: { true }) { upload, data in
            XCTAssertEqual(upload.attemptCount, 2)
            XCTAssertEqual(try Data(contentsOf: data), Self.png)
        }
        XCTAssertEqual(reopened.items.first?.status, .uploaded)
    }

    func testVoiceSummaryStripsMarkdownAndKeepsLinkLabelsAndInlineCode() {
        let markdown = """
        # Build report

        **Passed**    with `swift test`. See [build logs](https://example.com/logs).

        > _Ready_ to ship.
        """
        XCTAssertEqual(VoiceSummaryFormatter.summarize(markdown), "Build report Passed with swift test. See build logs. Ready to ship.")
        XCTAssertEqual(VoiceSummaryFormatter.summarize(" \n\t  "), "")
    }

    func testVoiceSummaryReplacesFencedCodeAndOmitsUnclosedFenceContents() {
        let markdown = """
        已完成。
        ```swift
        privateToken()
        ```
        请检查。
        ~~~shell
        anotherSecret()
        ~~~
        """
        XCTAssertEqual(VoiceSummaryFormatter.summarize(markdown), "已完成。 已附代码片段 请检查。")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("```swift\nprivateToken()"), "已附代码片段")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("After this\n```\n```"), "After this")
    }

    func testVoiceSummaryTruncatesAtSentenceBoundariesOrFallsBackToWords() {
        XCTAssertEqual(VoiceSummaryFormatter.summarize("Use version 1.2 here. Next sentence is long.", maxCharacters: 29),
                       "Use version 1.2 here.")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("第一句。第二句！还有内容。", maxCharacters: 10), "第一句。第二句！")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("Update remote worktree now", maxCharacters: 12), "Update…")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("👨‍👩‍👧‍👦👩‍🔧👩‍🚀", maxCharacters: 2), "👨‍👩‍👧‍👦…")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("Exact fit.", maxCharacters: 10), "Exact fit.")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("No space", maxCharacters: 0), "")
        XCTAssertEqual(VoiceSummaryFormatter.summarize("No space", maxCharacters: -1), "")
        XCTAssertLessThanOrEqual(VoiceSummaryFormatter.summarize(String(repeating: "中", count: 300)).count, 220)
    }

    func testSpotlightBuildsStableItemsWithTheClosestWorkspaceOnTheSameHost() throws {
        let linked = TerminalSession(id: "agent/测试 + 1", hostID: "mac", name: "Review", kind: .tmux,
                                     directory: "/repo/ios/src", agentType: "codex")
        let unlinked = TerminalSession(id: "other", hostID: "mac", name: "Another", kind: .shell,
                                       directory: "/repository")
        let remote = workspace(host: "remote", name: "Other host", path: "/repo/ios/src")
        let parent = workspace(host: "mac", name: "Root", path: "/repo")
        let child = workspace(host: "mac", name: "Mobile", path: "/repo/ios/")
        let items = MoshiSpotlightIndexer.searchableItems(for: [linked, unlinked, linked], workspaces: [remote, parent, child])

        XCTAssertEqual(items.map(\.uniqueIdentifier), ["moshi-session:agent/测试 + 1", "moshi-session:other"])
        XCTAssertTrue(items.allSatisfy { $0.domainIdentifier == "com.misterraindrop.moshi.sessions" })
        let first = try XCTUnwrap(items.first)
        XCTAssertEqual(first.attributeSet.title, "Review")
        XCTAssertEqual(first.attributeSet.contentDescription, "Moshi / Mobile")
        XCTAssertEqual(Set(first.attributeSet.keywords ?? []), ["Moshi", "Mobile", "main", "codex"])
        XCTAssertNil(items.last?.attributeSet.contentDescription)
        XCTAssertTrue(MoshiSpotlightIndexer.searchableItems(for: [], workspaces: [child]).isEmpty)
    }

    func testSpotlightActivityReadsOnlyMoshiSessionIdentifiers() {
        let id = "agent/测试 + 1"
        let item = CSSearchableItemActivityIdentifier
        let activity = NSUserActivity(activityType: CSSearchableItemActionType)
        activity.userInfo = [item: "moshi-session:\(id)"]
        XCTAssertEqual(MoshiSpotlightIndexer.sessionID(from: activity), id)
        for invalid in ["moshi-session:", "other:\(id)", id] {
            activity.userInfo = [item: invalid]
            XCTAssertNil(MoshiSpotlightIndexer.sessionID(from: activity))
        }
        activity.userInfo = [item: 42]
        XCTAssertNil(MoshiSpotlightIndexer.sessionID(from: activity))
        activity.userInfo = nil
        XCTAssertNil(MoshiSpotlightIndexer.sessionID(from: activity))

        let unrelated = NSUserActivity(activityType: "com.example.activity")
        unrelated.userInfo = [item: "moshi-session:\(id)"]
        XCTAssertNil(MoshiSpotlightIndexer.sessionID(from: unrelated))
    }

    @MainActor
    func testHapticsDefaultToOnAndPersistChangesInUserDefaults() {
        let defaults = UserDefaults.standard
        let key = MoshiHaptics.defaultsKey
        let original = defaults.object(forKey: key)
        defer {
            if let original { defaults.set(original, forKey: key) }
            else { defaults.removeObject(forKey: key) }
        }
        XCTAssertEqual(key, "moshi.haptics.enabled")
        defaults.removeObject(forKey: key)
        XCTAssertTrue(MoshiHaptics.isEnabled)
        MoshiHaptics.isEnabled = false
        XCTAssertFalse(MoshiHaptics.isEnabled)
        XCTAssertEqual(defaults.object(forKey: key) as? Bool, false)
        MoshiHaptics.isEnabled = true
        XCTAssertEqual(defaults.object(forKey: key) as? Bool, true)
        defaults.set(false, forKey: key)
        XCTAssertFalse(MoshiHaptics.isEnabled)
    }

    private static let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/qaQAAAAASUVORK5CYII=")!

    private func temporaryDirectory() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    }

    private func workspace(host: String, name: String, path: String) -> Workspace {
        Workspace(id: path, hostID: host, projectID: "moshi", projectName: "Moshi", name: name, branch: "main", path: path)
    }

    private enum UploadError: LocalizedError {
        case rejected
        var errorDescription: String? { "Upload rejected" }
    }
}

private actor UploadGate {
    private var start: CheckedContinuation<Void, Never>?
    private var finish: CheckedContinuation<Void, Never>?

    func suspendUpload() async {
        await withCheckedContinuation { continuation in
            finish = continuation
            start?.resume()
            start = nil
        }
    }

    func waitUntilUploadStarts() async {
        guard finish == nil else { return }
        await withCheckedContinuation { start = $0 }
    }

    func finishUpload() {
        finish?.resume()
        finish = nil
    }
}
