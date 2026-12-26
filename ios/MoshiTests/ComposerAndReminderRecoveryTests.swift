import Foundation
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class ComposerAndReminderRecoveryTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)

    func testVoiceCommitsRevisionBeforeSendAndDuplicateBindingKeepsRetryAndReceipt() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let persistence = DraftPersistenceHelper(fileURL: root.appending(path: "drafts.json"))
        let scope = WorkspaceStore().dailyScope(nil)
        let draft = DailyComposerDraft(persistence: persistence)
        draft.bind(scope, record: DraftRecord(text: "run"))
        let before = draft.revision
        let revision = try XCTUnwrap(draft.appendVoice("tests", to: scope))
        XCTAssertEqual(revision, before + 1)
        XCTAssertEqual(draft.text, "run tests")
        let submission = DailyChatSubmission(scope: scope, revision: revision, payload: ["text": .string(draft.text)], retry: nil)
        persistence.beginSubmission(submission)
        draft.text = "run tests"
        await persistence.flushAndWait()
        let saved = await persistence.load(for: .scoped(.daily, scope))
        XCTAssertEqual(saved, "run tests")
        let retry = DailyChatSubmission(scope: scope, revision: draft.revision, payload: submission.payload, retry: submission)
        XCTAssertEqual(retry.messageID, submission.messageID)
        XCTAssertEqual(retry.draftID, submission.draftID)
        XCTAssertNotNil(retry.draftID)
        XCTAssertTrue(persistence.clearSubmittedDraft(submission))
        await persistence.flushAndWait()
    }

    func testVoiceReceiptCannotClearEditedDraftEvenIfTextIsRestored() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let persistence = DraftPersistenceHelper(fileURL: root.appending(path: "drafts.json"))
        let store = WorkspaceStore()
        let scope = store.dailyScope("chat")
        let draft = DailyComposerDraft(persistence: persistence)
        draft.bind(scope, record: nil)
        XCTAssertNil(draft.appendVoice("wrong", to: store.dailyScope(nil)))
        let revision = try XCTUnwrap(draft.appendVoice("send", to: scope))
        let submission = DailyChatSubmission(scope: scope, revision: revision, payload: ["text": "send", "chatId": "chat"], retry: nil)
        persistence.beginSubmission(submission)
        draft.text = "edited"
        draft.text = "send"
        draft.images.append(DailyChatImage(name: "image.jpg", mimeType: "image/jpeg", data: "AA=="))
        XCTAssertEqual(draft.revision, revision + 3)
        XCTAssertFalse(persistence.clearSubmittedDraft(submission))
        await persistence.flushAndWait()
        let saved = await persistence.loadRecord(for: .scoped(.daily, scope))
        XCTAssertEqual(saved?.text, "send")
        XCTAssertEqual(saved?.images, draft.images)
    }

    func testCreatedPadChatReplacesOnlyItsOwnRouteAndNextVoiceTargetsBlankPage() {
        let store = WorkspaceStore()
        let nav = NavigationCoordinator(compact: false)
        nav.openComposer(nil, intent: nil, store: store)
        let old = nav.chatPathID
        nav.chatPath = []
        nav.openComposer(nil, intent: nil, store: store)
        nav.createdDailyChat("stale", replacing: old)
        XCTAssertEqual(nav.chatPath, [.dailyChat(chatID: nil)])
        nav.createdDailyChat("created", replacing: nav.chatPathID)
        XCTAssertEqual(nav.activeDailyChatID, "created")
        nav.openComposer(nil, intent: .beginVoice, store: store)
        XCTAssertEqual(nav.chatPath, [.dailyChat(chatID: "created"), .dailyChat(chatID: nil)])
        XCTAssertNil(nav.takeComposerIntent(for: store.dailyScope("created"), store: store))
        XCTAssertEqual(nav.takeComposerIntent(for: store.dailyScope(nil), store: store), .beginVoice)
        nav.openComposer(nil, intent: .text("next"), store: store)
        XCTAssertEqual(nav.chatPath.count, 2)
        XCTAssertEqual(nav.takeComposerIntent(for: store.dailyScope(nil), store: store), .text("next"))
    }

    func testDiscardSkipsChangedRecordAndUnsafeFilesYetRemovesRemainingShares() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let inbox = MoshiShareInboxStore(containerURL: root)
        let directory = inbox.sharedAttachmentsDirectory()
        let outside = root.appending(path: "private.txt")
        let shared = directory.appending(path: "shared.txt")
        let owned = directory.appending(path: "owned.txt")
        let link = directory.appending(path: "link")
        for file in [outside, shared, owned] { try Data([1]).write(to: file) }
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
        let changed = MoshiSharedPayload(text: "old")
        let replacement = MoshiSharedPayload(id: changed.id, text: "new", filePaths: [shared.path])
        let broken = MoshiSharedPayload(filePaths: [directory.appending(path: "missing").path, outside.path,
                                                     link.path, shared.path, owned.path])
        let overLimit = MoshiSharedPayload(filePaths: Array(repeating: shared.path, count: 11))
        let last = MoshiSharedPayload(text: "last")
        for item in [changed, replacement, broken, overLimit, last] { try inbox.enqueue(item) }
        XCTAssertThrowsError(try inbox.finishImport(broken))
        XCTAssertThrowsError(try inbox.finishImport(overLimit))
        XCTAssertEqual(inbox.discard([changed, broken, overLimit, last]), 1)
        XCTAssertEqual(inbox.pending(), [replacement])
        XCTAssertTrue(FileManager.default.fileExists(atPath: shared.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: outside.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: link.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: owned.path))
    }

    func testPromptLinkRefreshesMissingSessionAndRetriesDurablyWithoutDuplicatingDraft() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let bridge = W09AppBridge()
        let store = try await bridge.connectedStore()
        var snapshot = store.snapshot
        snapshot.sessions = []
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: snapshot, name: "Fixture", version: "test", protocol: 1, capabilities: ["mobile:session-chat"])
        })
        XCTAssertNil(store.session("mac-core"))
        let nav = NavigationCoordinator(compact: true)
        let inbox = PromptLinkInbox()
        let drafts = DraftPersistenceHelper(fileURL: root.appending(path: "drafts.json"))
        let pool = SessionScratch.Pool(drafts: drafts)
        let url = try XCTUnwrap(URL(string: "elo://threads/mac/mac-core?prompt=review"))
        XCTAssertTrue(inbox.handle(url))
        inbox.requestThread(in: store)
        await inbox.resolveThread(in: store, coordinator: nav, allowed: { true }, refresh: {
            await bridge.refresh($0, state: "idle")
        }, save: { id, text, target in
            XCTAssertEqual(target.hostID, "mac")
            XCTAssertEqual(target.transcriptIdentity, "a")
            let scratch = pool.session(target)
            scratch.chatDraft = "existing"
            try await scratch.importChat(id: id, text: text)
            throw MacError.disconnected
        })
        XCTAssertEqual(inbox.pendingDraft?.prefillPromptText, "review")
        XCTAssertNotNil(inbox.openError)
        XCTAssertTrue(nav.feedPath.isEmpty)
        inbox.requestThread(in: store)
        await inbox.resolveThread(in: store, coordinator: nav, allowed: { true }, save: { id, text, target in
            try await pool.session(target).importChat(id: id, text: text)
        })
        let target = try XCTUnwrap(store.conversationScope("mac-core", transcriptIdentity: "a"))
        let reopened = DraftPersistenceHelper(fileURL: root.appending(path: "drafts.json"))
        let saved = await reopened.load(for: .scoped(.chat, target))
        XCTAssertEqual(saved, "existing\n\nreview")
        XCTAssertNil(inbox.pendingDraft)
        XCTAssertEqual(nav.feedPath.last, .terminal(sessionID: "mac-core", siblingIDs: ["mac-core"], openChat: true))
    }

    func testPromptLinkRetainsSourceAcrossPairingChangeAndDoesNotDismissNewLink() async throws {
        let store = try await W09AppBridge().connectedStore()
        let inbox = PromptLinkInbox()
        let nav = NavigationCoordinator(compact: true)
        let link = try XCTUnwrap(URL(string: "elo://threads/mac/missing?prompt=keep"))
        let other = try XCTUnwrap(URL(string: "elo://new?prompt=other"))
        XCTAssertTrue(inbox.handle(link))
        inbox.requestThread(in: store)
        await inbox.resolveThread(in: store, coordinator: nav, allowed: { true }, refresh: { _ in
            XCTAssertTrue(inbox.handle(other))
        })
        XCTAssertEqual(inbox.pendingDraft?.prefillPromptText, "other")
        XCTAssertNil(inbox.openError)
        XCTAssertTrue(inbox.handle(link))
        inbox.requestThread(in: store)
        await inbox.resolveThread(in: store, coordinator: nav, allowed: { true }, refresh: { $0.detach() })
        XCTAssertEqual(inbox.pendingDraft?.prefillPromptText, "keep")
        XCTAssertNotNil(inbox.openError)
        XCTAssertTrue(nav.feedPath.isEmpty)
    }

    func testBackgroundHandoffAssumesNoSurvivingEventsUntilConfirmed() {
        XCTAssertTrue(BotMonitor.backgroundNeeded(notifications: true, liveActivity: false, hasRunning: true))
        XCTAssertTrue(BotMonitor.backgroundNeeded(notifications: false, liveActivity: true, hasRunning: true))
        XCTAssertFalse(BotMonitor.backgroundNeeded(notifications: false, liveActivity: false, hasRunning: true))
        XCTAssertFalse(BotMonitor.backgroundNeeded(notifications: true, liveActivity: true, hasRunning: false))
        XCTAssertFalse(BotMonitor.backgroundNeeded(events: true, notifications: true, liveActivity: true, hasRunning: true))
    }

    func testRemovalSurvivesRestartAndOnlyUsesOriginalPairingWithoutLiveRevisionChange() async throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = try await W09AppBridge().connectedStore()
        store.preferences.liveActivityEnabled = false
        let revision = WorkspaceProjectionPublisher.Revision(store)
        let client = try XCTUnwrap(store.macClient)
        let other = MacClient(credentials: PairedMac(baseURL: client.credentials.baseURL, fingerprint: client.credentials.fingerprint,
                                                    token: "unused", name: "other", deviceID: "other"))
        let failed = SessionNotificationRevocations(defaults: defaults, delays: []) { _ in throw MacError.disconnected }
        let activity = SessionActivity(system: .init(cards: { [] }), revocations: failed)
        await activity.disable(client: client)
        XCTAssertEqual(failed.pending, [client.pairingCacheKey])
        var attempts = [String]()
        let restored = SessionNotificationRevocations(defaults: defaults) { attempts.append($0.pairingCacheKey) }
        await restored.retry(using: other)
        XCTAssertTrue(attempts.isEmpty)
        XCTAssertEqual(restored.pending, [client.pairingCacheKey])
        await restored.retry(using: client)
        await restored.retry(using: client)
        XCTAssertEqual(attempts, [client.pairingCacheKey])
        XCTAssertTrue(SessionNotificationRevocations(defaults: defaults).pending.isEmpty)
        XCTAssertEqual(WorkspaceProjectionPublisher.Revision(store), revision)
    }

    func testRemovalRetriesTransientFailureWithBoundedBackoff() async throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = try await W09AppBridge().connectedStore()
        let client = try XCTUnwrap(store.macClient)
        var attempts = 0
        let queue = SessionNotificationRevocations(defaults: defaults, delays: [.zero, .zero]) { _ in
            attempts += 1
            if attempts < 3 { throw MacError.disconnected }
        }
        queue.enqueue(client)
        await queue.retry(using: nil)
        for _ in 0..<100 where !queue.pending.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(queue.pending.isEmpty)
        XCTAssertEqual(attempts, 3)
    }
}
