import MoshiCore
import SwiftUI
import XCTest
@testable import Moshi

@MainActor final class ChatRecoveryRegressionTests: XCTestCase {
    private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
    private let first = ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "s",
                                          transcriptIdentity: "old", agentSessionID: "one")
    private let next = ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "s",
                                         transcriptIdentity: "current", agentSessionID: "two")

    func testLostUploadReceiptRequiresManualRetryWithFreshRemoteName() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let queue = AttachmentUploadQueue(directory: root)
        let result = await queue.enqueueImageData(Data([1, 2]), fileName: "preview.png", scope: first)
        let item = try XCTUnwrap(result)
        var remote = Set<String>()
        await queue.retry(id: item.id, in: first, isCurrent: { true }) { upload, _ in
            remote.insert(upload.remoteFileName)
            throw URLError(.networkConnectionLost)
        }
        XCTAssertEqual(queue.items.first?.status, .failed)
        let reopened = AttachmentUploadQueue(directory: root)
        await reopened.flush(for: first, isCurrent: { true }) { _, _ in XCTFail("Cannot retry a lost receipt automatically") }
        await reopened.retry(id: item.id, in: first, isCurrent: { true }) { upload, file in
            XCTAssertTrue(remote.insert(upload.remoteFileName).inserted)
            XCTAssertTrue(upload.remoteFileName.hasSuffix("-preview.png"))
            XCTAssertEqual(file.lastPathComponent, item.id.uuidString)
            XCTAssertEqual(try Data(contentsOf: file), Data([1, 2]))
        }
        XCTAssertEqual(remote.count, 2)
        XCTAssertEqual(reopened.items.first?.status, .uploaded)
    }

    func testAdoptionRejectsIncompleteOrChangedTargetsAndRequiresManualUpload() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let queue = AttachmentUploadQueue(directory: root, byteLimit: 2)
        let result = await queue.enqueueImageData(Data([1, 2]), fileName: "test.png", scope: first)
        let item = try XCTUnwrap(result)
        for invalid in [
            first.session, next.persistenceScope, first,
            ConversationScope(pairingKey: "other", hostID: "host", sessionID: "s", transcriptIdentity: "new"),
            ConversationScope(pairingKey: "mac", hostID: "other", sessionID: "s", transcriptIdentity: "new"),
            ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "other", transcriptIdentity: "new")
        ] {
            let moved = await queue.adopt(item, into: invalid, isCurrent: { true })
            XCTAssertFalse(moved)
        }
        let stale = await queue.adopt(item, into: next, isCurrent: { false })
        XCTAssertFalse(stale)
        XCTAssertEqual(queue.items, [item])
        let moved = await queue.adopt(item, into: next, isCurrent: { true })
        XCTAssertTrue(moved)
        let again = await queue.adopt(item, into: next, isCurrent: { true })
        XCTAssertFalse(again)
        let reopened = AttachmentUploadQueue(directory: root, byteLimit: 2)
        await reopened.flush(for: next, isCurrent: { true }) { _, _ in XCTFail("Adoption must not upload") }
        XCTAssertEqual(reopened.items(for: next).first?.status, .failed)
        XCTAssertTrue(reopened.items(for: first).isEmpty)
        await reopened.remove(id: item.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: item.localFilePath))
        let replacement = await reopened.enqueueImageData(Data([3, 4]), fileName: "new.png", scope: first)
        XCTAssertNotNil(replacement)
    }

    func testLegacyCannotBeClaimedByAnUnconfirmedAgent() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let queue = AttachmentUploadQueue(directory: root)
        let result = await queue.enqueueImageData(Data([1]), fileName: "test.png", scope: first)
        var item = try XCTUnwrap(result)
        item.scope = nil
        try JSONEncoder().encode([item]).write(to: root.appending(path: "queue.json"))
        let reopened = AttachmentUploadQueue(directory: root)
        await reopened.adoptLegacy(id: item.id, into: first.session)
        XCTAssertNil(reopened.items.first?.scope)
        await reopened.adoptLegacy(id: item.id, into: first)
        XCTAssertEqual(reopened.items.first?.scope, first)
    }

    func testStashRecoveryIsExplicitScopedAndIdempotentAfterInterruptedMigration() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PromptStashStore(defaults: defaults)
        let key = "mac:s"
        let old = try XCTUnwrap(store.stash("old", for: key))
        let duplicate = try XCTUnwrap(store.stash("already moved", for: key))
        let prefix = "moshi.chat.prompt-stash.v1."
        defaults.set(try JSONEncoder().encode([duplicate]), forKey: prefix + next.storageKey)
        let existing = try XCTUnwrap(store.stash("current", for: next.storageKey))
        let scoped = ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "s", transcriptIdentity: "past")
        store.stash("older", for: scoped.storageKey)
        store.stash("unrelated", for: "other:s")
        store.stash("unrelated", for: "mac:elsewhere")
        let foreign = ConversationScope(pairingKey: "mac", hostID: "elsewhere", sessionID: "s", transcriptIdentity: "past")
        store.stash("unrelated", for: foreign.storageKey)
        XCTAssertTrue(store.recoveries(for: next.session).isEmpty)
        let candidates = store.recoveries(for: next)
        XCTAssertEqual(Set(candidates.map(\.id)), [key, scoped.storageKey])
        let legacy = try XCTUnwrap(candidates.first { $0.id == key })
        XCTAssertThrowsError(try store.recover(legacy, into: first))
        XCTAssertEqual(store.entries(for: key), [duplicate, old])
        try store.recover(legacy, into: next)
        XCTAssertNil(defaults.object(forKey: prefix + key))
        XCTAssertEqual(store.entries(for: next.storageKey), [existing, duplicate, old])
        XCTAssertThrowsError(try store.recover(legacy, into: next))
        XCTAssertEqual(store.recoveries(for: next).map(\.id), [scoped.storageKey])
        XCTAssertEqual(store.entries(for: foreign.storageKey).count, 1)
    }

    func testStashRecoveryKeepsOverflowAndProtectsUnreadableDestination() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PromptStashStore(defaults: defaults)
        let firstOld = try XCTUnwrap(store.stash("old 1", for: "mac:s"))
        let secondOld = try XCTUnwrap(store.stash("old 2", for: "mac:s"))
        let source = try XCTUnwrap(store.recoveries(for: next).first)
        let destination = "moshi.chat.prompt-stash.v1." + next.storageKey
        defaults.set(Data([0xff]), forKey: destination)
        XCTAssertThrowsError(try store.recover(source, into: next))
        XCTAssertEqual(store.entries(for: "mac:s"), [secondOld, firstOld])
        defaults.removeObject(forKey: destination)
        for index in 0..<9 { store.stash(String(index), for: next.storageKey) }
        try store.recover(source, into: next)
        XCTAssertEqual(store.entries(for: "mac:s"), [firstOld])
        XCTAssertEqual(store.entries(for: next.storageKey).last, secondOld)
        let remaining = try XCTUnwrap(store.recoveries(for: next).first)
        XCTAssertThrowsError(try store.recover(remaining, into: next))
        store.remove(id: secondOld.id, for: next.storageKey)
        try store.recover(remaining, into: next)
        XCTAssertTrue(store.entries(for: "mac:s").isEmpty)
        XCTAssertEqual(store.entries(for: next.storageKey).last, firstOld)
    }
}

extension ChatRecoveryRegressionTests {
    private func events(_ range: Range<Int>, singleRecord: Bool = false) -> [JSONValue] {
        range.map { i in
            ["id": .string(String(i)), "kind": "user", "text": .string("row \(i)"),
             "offset": .number(singleRecord ? 0 : Double(i))]
        }
    }

    func testHistoryFeedStaysStableDuringLiveAppendsAndLocallyContinuesOversizedRecord() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "live", "mode": "tail",
            "beforeOffset": 10000, "events": .array(events(10000..<10001))
        ])
        let found = try await model.locateMessage("2699") { offset in
            XCTAssertEqual(offset, 10_000)
            return ["available": true, "identity": "log", "mode": "older", "beforeOffset": 0,
                    "events": .array(self.events(0..<2700, singleRecord: true))]
        }
        XCTAssertTrue(found)
        XCTAssertNotNil(model.cachedBlockIndexByID["2699"])
        XCTAssertNil(model.cachedBlockIndexByID["0"])
        XCTAssertTrue(model.hasOlder)
        let historyRevision = model.visibleEntriesRevision
        let liveRevision = model.transcriptEntriesRevision
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "next", "mode": "forward",
            "events": .array(events(10001..<10002))
        ])
        XCTAssertEqual(model.visibleEntriesRevision, historyRevision)
        XCTAssertEqual(model.transcriptEntriesRevision, liveRevision + 1)
        XCTAssertNil(model.cachedBlockIndexByID["10001"])
        model.requestOlder()
        XCTAssertNil(model.transcriptRequest(hostID: "h", sessionID: "s")["beforeOffset"].number)
        let consumed = await model.loadEarlierInRecord()
        XCTAssertTrue(consumed)
        XCTAssertFalse(model.hasOlder)
        XCTAssertFalse(model.loadingOlder)
        XCTAssertNotNil(model.cachedBlockIndexByID["0"])
        XCTAssertEqual(model.visibleEntriesRevision, historyRevision + 1)
        model.closeHistoryWindow()
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["10000", "10001"])
        XCTAssertEqual(model.transcript.cursor, "next")
    }

    func testSlidingFeedKeeps1936DescriptorsAndAppliesOnlyBoundaryEdits() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "live", "mode": "tail",
            "beforeOffset": 1, "events": .array(events(1..<2001))
        ])
        let old = model.cachedBlocks.map(\.id)
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "next", "mode": "forward",
            "events": .array(events(2001..<2002))
        ])
        let new = model.cachedBlocks.map(\.id)
        let overlap = try XCTUnwrap(model.blockOverlap)
        XCTAssertEqual(overlap, .init(oldStart: 64, newStart: 0, count: 1936))
        var window = ChatFeedWindow()
        window.update(keeping: nil, count: old.count) { .init(id: old[$0], contentSignature: $0) }
        let snapshot = window
        var built: [Int] = []
        window.update(keeping: nil, count: new.count, overlap: overlap) { i in
            built.append(i)
            return .init(id: new[i], contentSignature: i)
        }
        XCTAssertEqual(built, [1936])
        XCTAssertEqual((0..<window.count).map { window[$0].id }, new)
        XCTAssertEqual(snapshot[0].id, "1")
        XCTAssertEqual(window[0].contentSignature, snapshot[64].contentSignature)
        let diff = ChatFeedIdentityDiff(from: old, to: new)
        XCTAssertEqual(diff.removed, Array(0..<64))
        XCTAssertEqual(diff.inserted, [1936])
        let framed = ChatFeedIdentityDiff(from: ["header"] + old + ["footer"], to: ["header"] + new + ["footer"])
        XCTAssertEqual(framed.removed, Array(1...64))
        XCTAssertEqual(framed.inserted, [1937])
        XCTAssertEqual(framed.indices["65"], 1)
        let reorder = ChatFeedIdentityDiff(from: ["head", "a", "b", "tail"], to: ["head", "b", "a", "tail"])
        XCTAssertEqual(reorder.removed, [1, 2])
        XCTAssertEqual(reorder.inserted, [1, 2])
    }

    func testSlidingFeedRetainsVisibleCellAndScreenPosition() throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 340, height: 520))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }

        func feed(_ range: Range<Int>, command: ChatFeedScrollCommand? = nil) -> ChatFeedCollectionView<AnyView> {
            let rows = range.map { ChatFeedRowItem(id: String($0), contentSignature: $0, stableHeight: true) }
            return ChatFeedCollectionView(
                items: rows, dark: false, spacing: 8, horizontalInset: 12, verticalInset: 8, bottomExtraInset: 36,
                leadingMargin: 0, trailingMargin: 0, startAtBottom: false, accessibilityID: "sliding.feed",
                scrollCommand: command, onVisibleIDsChanged: nil, onAtBottomChanged: nil, onUserScrollingChanged: nil,
                followsBottom: { false }, onApproachTop: nil, onTapBackground: nil,
                onOpenURL: nil, onOpenFile: nil, onCopyText: nil, onSpeakText: nil
            ) { _ in AnyView(Color.clear.frame(height: 54)) }
        }
        let original = feed(1..<2001, command: .item("201"))
        let coordinator = original.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        view.delegate = coordinator
        coordinator.attach(to: view)
        coordinator.apply(parent: original, to: view)
        view.layoutIfNeeded()
        let oldPath = IndexPath(item: 200, section: 0)
        let newPath = IndexPath(item: 136, section: 0)
        let visible = try XCTUnwrap(view.cellForItem(at: oldPath))
        let y = visible.frame.minY - view.contentOffset.y
        coordinator.apply(parent: feed(65..<2002), to: view)
        view.layoutIfNeeded()
        XCTAssertTrue(view.cellForItem(at: newPath) === visible)
        XCTAssertEqual(visible.frame.minY - view.contentOffset.y, y, accuracy: 1)
    }
}
