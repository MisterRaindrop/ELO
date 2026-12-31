import MoshiCore
import SwiftUI
import Observation
import XCTest
@testable import Moshi

@MainActor final class W03DailyBotOptTests: XCTestCase {
    func testLegacyMessagesReceiveDeterministicStableIDs() {
        let first: JSONValue = ["text": "legacy", "sender": "bot", "meta": ["kind": "reply"]]
        let second: JSONValue = ["meta": ["kind": "reply"], "sender": "bot", "text": "legacy"]
        XCTAssertEqual(first.botMessageID, second.botMessageID)
        XCTAssertTrue(first.botMessageID.hasPrefix("legacy-"))
        var edited = first
        edited = ["text": "edited", "sender": "bot", "meta": ["kind": "reply"]]
        XCTAssertNotEqual(first.botMessageID, edited.botMessageID)
    }

    func testPrependAndRollingWindowKeepMessageIDsAndCurrentContent() {
        func message(_ id: String, _ text: String = "reply") -> JSONValue {
            ["id": .string(id), "text": .string(text), "sender": "bot"]
        }
        let timeline = BotMessageTimeline(pageSize: 3)
        let page = [message("c"), message("d"), message("e")]
        XCTAssertTrue(timeline.update(page))
        XCTAssertFalse(timeline.update(page))
        XCTAssertTrue(timeline.canLoadEarlier)
        XCTAssertTrue(timeline.prepend([message("a"), message("b"), message("c", "old")], before: "c"))
        XCTAssertFalse(timeline.prepend([message("stale")], before: "c"))
        XCTAssertEqual(timeline.messages.suffix(3), page[...])
        XCTAssertTrue(timeline.update([message("d"), message("e", "edited"), message("f")]))
        XCTAssertEqual(timeline.messages.map(\.botMessageID), ["a", "b", "c", "d", "e", "f"])
        XCTAssertEqual(timeline.messages[4]["text"], "edited")
        XCTAssertFalse(timeline.prepend([message("a")], before: "a"))
        XCTAssertFalse(timeline.canLoadEarlier)
        timeline.update([message("u"), message("v"), message("w")])
        XCTAssertEqual(timeline.messages.map(\.botMessageID), ["u", "v", "w"])
        XCTAssertEqual(timeline.firstID, "u")
        XCTAssertTrue(timeline.canLoadEarlier)
        XCTAssertFalse(timeline.prepend([message("stale")], before: "a"))
        XCTAssertTrue(timeline.prepend([message("r"), message("s"), message("t")], before: "u"))
        XCTAssertEqual(timeline.firstID, "r")
    }

    func testShortBotWindowReplacesMetadataAndClearsDeletedOffers() {
        let timeline = BotMessageTimeline()
        timeline.update([["id": "1", "meta": ["state": "offered"]], ["id": "2"]])
        timeline.update([["id": "1", "meta": ["state": "started"]]])
        XCTAssertEqual(timeline.messages, [["id": "1", "meta": ["state": "started"]]])
        XCTAssertFalse(timeline.canLoadEarlier)
        timeline.update([])
        XCTAssertNil(timeline.firstID)
    }

    func testRefreshBurstDuringPagingRunsOnlyLatestAndDrainsNewEvents() async {
        let queue = ChatRefreshQueue()
        var requests = [String]()
        await queue.run {
            requests.append("page")
            for index in 0..<100 {
                await queue.run {
                    requests.append("event-\(index)")
                    await queue.run { requests.append("receipt") }
                }
            }
            XCTAssertEqual(requests, ["page"])
        }
        XCTAssertEqual(requests, ["page", "event-99", "receipt"])
    }

    func testShortPageUpdateRefreshesExistingMessageContentInPlace() {
        let timeline = BotMessageTimeline(pageSize: 100)
        XCTAssertTrue(timeline.update([
            ["id": "m1", "text": "waiting", "meta": ["approvalId": "ap-1"]],
            ["id": "m2", "text": "second"],
        ]))
        XCTAssertTrue(timeline.update([
            ["id": "m1", "text": "approved", "meta": ["approvalId": "ap-1"]],
            ["id": "m2", "text": "second"],
            ["id": "m3", "text": "third"],
        ]))
        XCTAssertEqual(timeline.messages.map(\.botMessageID), ["m1", "m2", "m3"])
        XCTAssertEqual(timeline.messages[0]["text"], "approved")
    }

    func testBotCardContextSignatureIgnoresUnrelatedBotUpdates() {
        let messages: [JSONValue] = [
            ["id": "m1", "meta": ["executionId": "ex-1", "approvalId": "ap-1"]]
        ]
        let snap1: JSONValue = [
            "executions": [["id": "ex-1", "state": "running"], ["id": "ex-other", "state": "running"]],
            "pendingApprovals": [["id": "ap-1"], ["id": "ap-other"]],
        ]
        let snap2: JSONValue = [
            "executions": [["id": "ex-1", "state": "running"], ["id": "ex-other", "state": "done"]],
            "pendingApprovals": [["id": "ap-1"]],
        ]
        let snap3: JSONValue = [
            "executions": [["id": "ex-1", "state": "waiting_approval"], ["id": "ex-other", "state": "done"]],
            "pendingApprovals": [["id": "ap-1"]],
        ]
        let c1 = BotCardContext(snapshot: snap1, messages: messages, capabilities: [])
        let c2 = BotCardContext(snapshot: snap2, messages: messages, capabilities: [])
        let c3 = BotCardContext(snapshot: snap3, messages: messages, capabilities: [])
        XCTAssertEqual(c1.signature, c2.signature)
        XCTAssertNotEqual(c2.signature, c3.signature)
    }

    func testLegacyRowsDoNotBecomeServerPaginationCursors() {
        let legacy: [JSONValue] = (0..<3).map { index in
            ["text": .string("legacy \(index)"), "sender": .string("bot")]
        }
        let timeline = BotMessageTimeline(pageSize: 3)
        XCTAssertTrue(timeline.update(legacy))
        XCTAssertNil(timeline.firstID)
        XCTAssertFalse(timeline.canLoadEarlier)

        let mixed: [JSONValue] = [legacy[0], ["id": "server-1", "text": "one"], ["id": "server-2", "text": "two"]]
        XCTAssertTrue(timeline.update(mixed))
        XCTAssertEqual(timeline.firstID, "server-1")
        XCTAssertTrue(timeline.canLoadEarlier)
        XCTAssertTrue(timeline.prepend([["text": "older legacy"]], before: "server-1"))
        XCTAssertFalse(timeline.canLoadEarlier)
    }

    func testNewMessagesOnlyPinWhileFollowing() {
        let scroll = BotScrollState()
        XCTAssertTrue(scroll.tailChanged(from: nil, to: "a"))
        scroll.phaseChanged(.animating, nearBottom: false)
        XCTAssertTrue(scroll.tailChanged(from: "a", to: "b"))
        scroll.phaseChanged(.interacting, nearBottom: true)
        scroll.phaseChanged(.interacting, nearBottom: false)
        scroll.phaseChanged(.decelerating, nearBottom: false)
        XCTAssertFalse(scroll.tailChanged(from: "b", to: "c"))
        scroll.phaseChanged(.idle, nearBottom: false)
        XCTAssertTrue(scroll.unread)
        XCTAssertFalse(scroll.following)
        XCTAssertFalse(scroll.tailChanged(from: "c", to: "d"))
        scroll.phaseChanged(.interacting, nearBottom: false)
        scroll.phaseChanged(.idle, nearBottom: true)
        XCTAssertTrue(scroll.following)
        XCTAssertFalse(scroll.unread)
        XCTAssertTrue(scroll.tailChanged(from: "d", to: "e"))
    }
}

extension W03DailyBotOptTests {
    @MainActor private final class DraftProbe {
        let draft = ChatComposerDraft()
        var parentPasses = 0
        var renderedText = ""
    }

    private struct DraftHost: View {
        let probe: DraftProbe
        var body: some View {
            let _ = probe.parentPasses += 1
            ChatDraftEditor(draft: probe.draft) { binding in
                let _ = probe.renderedText = binding.wrappedValue
                Text(binding.wrappedValue)
            }
        }
    }

    func testNoUnreadForPrependOrEditAndNoLayoutDrivenDetach() {
        let state = BotScrollState()
        state.phaseChanged(.animating, nearBottom: false)
        XCTAssertTrue(state.following)
        state.phaseChanged(.interacting, nearBottom: false)
        state.phaseChanged(.idle, nearBottom: false)
        XCTAssertFalse(state.tailChanged(from: "b", to: "b"))
        XCTAssertFalse(state.unread)
        XCTAssertFalse(state.tailChanged(from: "b", to: "c"))
        state.follow(true)
        XCTAssertFalse(state.unread)
        XCTAssertFalse(state.tailChanged(from: "c", to: nil))
        XCTAssertTrue(state.tailChanged(from: nil, to: "first"))
    }

    func testCardIndexesAndStatusPrecedence() {
        let snapshot: JSONValue = [
            "executions": [
                ["id": "running", "conversationId": "a", "state": "running"],
                ["id": "waiting", "conversationId": "a", "state": "waiting_user", "waitingFor": "question"],
                ["id": "also", "conversationId": "a", "state": "waiting_approval"],
                ["id": "paused", "conversationId": "b", "state": "waiting_user", "waitingFor": "paused"],
                ["id": "e", "conversationId": "c", "state": "verifying"]
            ],
            "pendingApprovals": [["id": "p"]],
            "replying": [["conversationId": "b"], ["conversationId": "c"]],
            "threads": [["parentId": "b", "status": "waiting"], ["parentId": "d", "status": "running"],
                        ["parentId": "d", "status": "waiting"]]
        ]
        let messages: [JSONValue] = [
            ["id": "1", "meta": ["executionId": "waiting"]],
            ["id": "2", "meta": ["executionId": "waiting"]]
        ]
        let context = BotCardContext(snapshot: snapshot, messages: messages, capabilities: ["mobile:bot-answer-question"])
        XCTAssertTrue(context.canAnswer)
        XCTAssertTrue(context.hasApproval("p"))
        XCTAssertFalse(context.hasApproval("gone"))
        XCTAssertTrue(context.waiting("waiting", for: "question"))
        XCTAssertFalse(context.isLatest(messages[0]))
        XCTAssertTrue(context.isLatest(messages[1]))
        let statuses = BotMonitor.statuses(in: snapshot)
        XCTAssertEqual(statuses, ["a": .needsYou("等你回答"), "b": .running("回复中"),
                                  "c": .running("验证中"), "d": .needsYou("任务等你决定")])
        XCTAssertEqual(BotMonitor.status(snapshot, "a"), statuses["a"])
        XCTAssertEqual(BotMonitor.status(snapshot, "unknown"), .idle)
    }

    func testIncrementalSplicesMatchFullGroupingAtWorkBoundaries() throws {
        let work = try event("work", kind: "tool")
        let thought = try event("thought", kind: "thinking")
        let result = try event("result", kind: "result")
        let user = try event("u", kind: "user")
        let reply = try event("r")
        let edited = try event("r", text: "edited")
        let notice = try event("n", kind: "notice")
        let cache = DailyChatPresentationCache()
        let pages: [[DailyChatEvent]] = [
            [work], [work, result], [thought, work, result],
            [user, thought, work, reply, result], [user, thought, work, edited, result],
            [user, thought, work, result], [user, thought, work, result, reply, notice],
            [user, thought, notice, work, result, reply], [notice, reply], []
        ]
        for events in pages {
            cache.update(events: events, running: true)
            let input = events.map { ChatRowEvent($0) }
            let expected = ChatRowsEngine.projectChatRows(events: input, status: "working")
            XCTAssertEqual(cache.blocks, ChatRowsEngine.projectChatRows(events: input))
            XCTAssertEqual(cache.rows.map(\.id), expected.map(\.id))
            XCTAssertEqual(cache.rows.compactMap { cache.block(for: $0.id) }, expected)
            if case .process(let row)? = expected.last { XCTAssertEqual(cache.activeBlockID, row.id) }
            else { XCTAssertNil(cache.activeBlockID) }
        }
        XCTAssertNil(cache.block(for: "process:thought"))
        XCTAssertNil(cache.block(for: "r"))
    }

    func testOnlyChangedImageModelOrActiveWorkInvalidatesItsRow() throws {
        let events = [try event("u", kind: "user"), try event("r"), try event("t", kind: "tool")]
        let cache = DailyChatPresentationCache()
        func update(_ data: String, _ model: String = "m", running: Bool = false) -> [Int] {
            let image = DailyChatImage(name: "photo", mimeType: "image/png", data: data)
            cache.update(events: events, running: running, images: ["u": [image]], modelFallback: model)
            return cache.rows.map(\.contentSignature)
        }
        let initial = update("QUFB")
        let replacement = update("QUFC")
        XCTAssertNotEqual(initial[0], replacement[0])
        XCTAssertEqual(initial[1...], replacement[1...])
        let updated = update("QUFC", "other", running: true)
        XCTAssertEqual(updated[0], replacement[0])
        XCTAssertNotEqual(updated[1], replacement[1])
        XCTAssertNotEqual(updated[2], replacement[2])
        cache.updateMetadata(running: false, modelFallback: "other")
        XCTAssertEqual(cache.rows.last?.contentSignature, replacement[2])
        XCTAssertEqual(cache.eventsRevision, 1)
    }

    func testLongFeedReusesDescriptorsAndWarmsOnlyNewContent() throws {
        let cache = DailyChatPresentationCache()
        var events = try (0..<1000).map { try event(String($0), text: "reply \($0)") }
        cache.update(events: events, running: false)
        let initial = cache.rows
        XCTAssertEqual(cache.prewarmSources(dark: false).count, 60)
        cache.update(events: events, running: true)
        XCTAssertEqual(cache.eventsRevision, 1)
        XCTAssertTrue(cache.prewarmSources(dark: false).isEmpty)
        // Starting a turn removes only the previously settled tail's actions.
        XCTAssertEqual(cache.rows.dropLast().map(\.contentSignature), initial.dropLast().map(\.contentSignature))
        XCTAssertNotNil(initial.last?.accessory)
        XCTAssertNil(cache.rows.last?.accessory)
        let streaming = cache.rows
        cache.update(events: events, running: true)
        XCTAssertTrue(streaming.withUnsafeBufferPointer { a in
            cache.rows.withUnsafeBufferPointer { b in a.baseAddress == b.baseAddress }
        })
        events.append(try event("tail", text: "new reply"))
        cache.update(events: events, running: false)
        XCTAssertEqual(cache.prewarmSources(dark: false), ["new reply"])
        XCTAssertEqual(cache.rows.dropLast().map(\.contentSignature), streaming.map(\.contentSignature))
        XCTAssertEqual(cache.prewarmSources(dark: true).count, 60)
        XCTAssertTrue(cache.prewarmSources(dark: false).isEmpty)
        cache.update(events: Array(events.prefix(60)), running: false)
        XCTAssertEqual(cache.prewarmSources(dark: false).count, 60)
        cache.update(events: Array(events[80..<140]), running: false)
        XCTAssertEqual(cache.prewarmSources(dark: false).count, 60)
        cache.update(events: events, running: false)
        XCTAssertEqual(cache.prewarmSources(dark: true).count, 60)
    }

    private func event(_ id: String, kind: String = "assistant", text: String = "body") throws -> DailyChatEvent {
        let value: JSONValue = ["id": .string(id), "kind": .string(kind), "text": .string(text)]
        return try JSONDecoder().decode(DailyChatEvent.self, from: JSONEncoder().encode(value))
    }
}

extension W03DailyBotOptTests {
    func testLargePhotoDownsamplesAndKeepsPreviewSeparate() async throws {
        let data = photo()
        let decoder = ChatImageDecoder()
        let source = data.base64EncodedString()
        let first = await decoder.dailyImage(source, pixels: 320)
        let again = await decoder.dailyImage(source, pixels: 320)
        let thumbnail = try XCTUnwrap(first?.cgImage)
        XCTAssertTrue(first === again)
        XCTAssertEqual(thumbnail.width, 320)
        XCTAssertEqual(thumbnail.height, 160)
        let large = await decoder.dailyImage(source, pixels: nil)
        XCTAssertEqual(large?.cgImage?.width, 2048)
        XCTAssertEqual(large?.cgImage?.height, 1024)
        let avatar: JSONValue = ["name": "Daily Bot", "avatar": .string("data:image/jpeg;base64,\(source)")]
        let small = await decoder.avatar(avatar)
        XCTAssertEqual(small?.cgImage?.width, 160)
        XCTAssertEqual(BotAvatar.activityFace(avatar).text, "DB")
        let invalid = await decoder.dailyImage("bm90IGFuIGltYWdl", pixels: 300)
        XCTAssertNil(invalid)
    }

    func testBotImageDeduplicatesConcurrentRequestsAndScopesOfflineDataToMac() async throws {
        let cache = BotImageCache()
        let url = "data:image/jpeg;base64,\(photo().base64EncodedString())"
        let key = BotImageCache.Key(connection: UUID(), id: "shared")
        var requests = 0
        let fetch: @MainActor () async -> String? = {
            requests += 1
            await Task.yield()
            return url
        }
        let first = Task { await cache.image(for: key, pixels: 96, load: fetch) }
        let second = Task { await cache.image(for: key, pixels: 96, load: fetch) }
        let image = await first.value
        let other = await second.value
        XCTAssertEqual(image?.cgImage?.width, 96)
        XCTAssertTrue(image === other)
        XCTAssertEqual(requests, 1)
        let preview = await cache.image(for: key, pixels: nil) { XCTFail("Cached original should work offline"); return nil }
        XCTAssertEqual(preview?.cgImage?.width, 2048)
        let anotherMac = BotImageCache.Key(connection: UUID(), id: "shared")
        let missing = await cache.image(for: anotherMac, pixels: 96) { nil }
        XCTAssertNil(missing)
        cache.store(photo(), for: anotherMac)
        let upload = await cache.image(for: anotherMac, pixels: 162) { XCTFail("Unexpected download"); return nil }
        XCTAssertEqual(upload?.cgImage?.width, 162)
    }

    private func photo() -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let bounds = CGRect(x: 0, y: 0, width: 3200, height: 1600)
        return UIGraphicsImageRenderer(bounds: bounds, format: format).jpegData(withCompressionQuality: 0.75) { context in
            UIColor.systemBlue.setFill()
            context.fill(bounds)
        }
    }
}

extension W03DailyBotOptTests {
    func testDraftWritesUpdateOnlyTheHostedEditor() async throws {
        let probe = DraftProbe()
        let host = UIHostingController(rootView: DraftHost(probe: probe))
        let window = UIWindow(frame: .init(x: 0, y: 0, width: 390, height: 500))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(100))
        let before = probe.parentPasses
        XCTAssertGreaterThan(before, 0)
        probe.draft.text = "   \n"
        XCTAssertFalse(probe.draft.hasContent)
        for _ in 0..<100 { probe.draft.text.append("x") }
        XCTAssertTrue(probe.draft.hasContent)
        for _ in 0..<30 where probe.renderedText != probe.draft.text {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(probe.renderedText, probe.draft.text)
        XCTAssertEqual(probe.parentPasses, before)
    }
}

extension W03DailyBotOptTests {
    func testPrewarmMatchesDailyAndBotContent() throws {
        let daily = DailyChatPresentationCache()
        daily.update(events: [try event("answer"), try event("short", kind: "user"),
                              try event("long", kind: "user", text: String(repeating: "x", count: 500))], running: false)
        XCTAssertEqual(daily.rows.first?.proseText, "body")
        XCTAssertNil(daily.rows[1].proseText)
        XCTAssertEqual(daily.rows[1].prefetchText, "body")
        XCTAssertNil(daily.rows[2].prefetchText)
        XCTAssertEqual(daily.prewarmSources(dark: false, hybridOnly: true), ["body"])
        let reply: JSONValue = ["id": "b", "sender": "bot", "text": "reply", "meta": ["kind": "reply"]]
        let approval: JSONValue = ["id": "a", "sender": "bot", "text": "review", "meta": ["kind": "approval"]]
        let answered: JSONValue = ["id": "c", "sender": "bot", "text": "review",
                                   "meta": ["kind": "approval", "decision": "approved"]]
        func row(_ message: JSONValue) -> ChatFeedRowItem {
            .botMessage(message, sender: "Bot", context: 0, busy: false)
        }
        XCTAssertEqual(row(reply).proseText, "reply")
        XCTAssertEqual(row(reply).accessory, .sender("Bot"))
        XCTAssertNil(row(approval).proseText)
        XCTAssertEqual(row(approval).prefetchText, "review")
        XCTAssertNil(row(answered).prefetchText)
    }

    func testHostedBotImageReceivesWorkspaceStoreAndLaysOutThumbnail() async throws {
        let store = WorkspaceStore()
        let key = BotImageCache.Key(connection: store.connectionGeneration, id: UUID().uuidString)
        BotImageCache.shared.store(photo(), for: key)
        let message: JSONValue = ["id": "photo", "sender": "bot", "text": "",
                                  "meta": ["kind": "attachments", "items": [["kind": "image", "id": .string(key.id)]]]]
        let root = BotMessageCollectionView(
            messages: [message], context: BotCardContext(), senderNames: [:], actions: BotCardActions(),
            busy: false, isReplying: false, canLoadEarlier: false, loadingEarlier: false, state: BotScrollState(),
            contextSignature: 0, onLoadEarlier: {}, scrollCommand: nil, onScrollCommandConsumed: {}
        ).environment(store)
        let host = UIHostingController(rootView: root)
        let window = UIWindow(frame: .init(x: 0, y: 0, width: 390, height: 600))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        func feed(in view: UIView) -> ChatFeedView? {
            if let feed = view as? ChatFeedView { return feed }
            for child in view.subviews {
                if let feed = feed(in: child) { return feed }
            }
            return nil
        }
        for _ in 0..<50 {
            host.view.layoutIfNeeded()
            if let cell = feed(in: host.view)?.cellForItem(at: IndexPath(item: 0, section: 0)),
               cell.contentConfiguration != nil, cell.bounds.height >= 160 { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("The UIKit-hosted Bot image row did not contain the 160pt thumbnail")
    }
}

extension W03DailyBotOptTests {
    func testBackgroundPollingRequiresActiveWorkAndConsumerAndDisconnectedStream() {
        for events in [true, false] {
            for notifications in [true, false] {
                for live in [true, false] {
                    for active in [true, false] {
                        let needed = BotMonitor.backgroundNeeded(events: events, notifications: notifications,
                                                                liveActivity: live, hasRunning: active)
                        XCTAssertEqual(needed, active && !events && (live || notifications))
                    }
                }
            }
        }
    }
}

extension W03DailyBotOptTests {
    func testLargeDecodedPhotoCanDisplayWithoutBeingRetainedByTheCache() throws {
        let cache = ChatMarkdownCache()
        let data = photo().base64EncodedString()
        let image = try XCTUnwrap(cache.decodedImage(base64: data, cacheKey: "large"))
        let cg = try XCTUnwrap(image.cgImage)
        XCTAssertGreaterThan(cg.bytesPerRow * cg.height, 16 << 20)
        XCTAssertFalse(cache.decodedImage(base64: data, cacheKey: "large") === image)
    }
}

extension W03DailyBotOptTests {
    func testPendingMessageFreezesPreviewAndAcceptsOnlyItsOwnReceipt() {
        let connection = UUID()
        let scope = ConversationScope(pairingKey: "mac", hostID: "daily", sessionID: "chat/a")
        let image = DailyChatImage(name: "photo.jpg", mimeType: "image/jpeg", data: "AQID")
        var input: [String: JSONValue] = [
            "chatId": "a", "text": .string(String(repeating: "图", count: 150)), "images": .array([image.payload])
        ]
        let submission = DailyChatSubmission(scope: scope, revision: 4, payload: input, retry: nil)
        let pending = DailyPendingMessage(submission, connection: connection, instance: "first")
        input["text"] = "new draft"
        input["images"] = []
        let edit = DailyChatSubmission(scope: scope, revision: 5, payload: input, retry: submission)
        XCTAssertEqual(pending.text, String(repeating: "图", count: 120))
        XCTAssertEqual(pending.thumbnail, image)
        XCTAssertEqual(pending.imageCount, 1)
        XCTAssertTrue(pending.accepts(chatID: "a", echo: submission.messageID))
        XCTAssertTrue(pending.accepts(chatID: "a", echo: nil))
        XCTAssertFalse(pending.accepts(chatID: "b", echo: nil))
        XCTAssertFalse(pending.accepts(chatID: "a", echo: edit.messageID))
        XCTAssertFalse(pending.matches(scope: scope, connection: UUID(), instance: "first"))
        XCTAssertFalse(pending.matches(scope: scope, connection: connection, instance: "second"))
        let other = ConversationScope(pairingKey: "other", hostID: "daily", sessionID: "chat/a")
        XCTAssertFalse(pending.matches(scope: other, connection: connection, instance: "first"))
        let create = DailyChatSubmission(scope: scope, revision: 6, payload: ["text": "new"], retry: nil)
        let fresh = DailyPendingMessage(create, connection: connection, instance: nil)
        XCTAssertTrue(fresh.matches(scope: scope, connection: connection, instance: "first"))
        XCTAssertTrue(fresh.accepts(chatID: "created", echo: create.messageID))
        XCTAssertFalse(fresh.accepts(chatID: "", echo: create.messageID))
    }

    func testSendingFeedbackDistinguishesRejectionFromMissingReceipt() {
        let local = DailyPendingMessage.failureMessage(MacError.server("图片过大"), dispatched: false)
        XCTAssertTrue(local.hasPrefix("发送失败"))
        XCTAssertTrue(local.contains("图片过大"))
        let rejection = MacError.http(statusCode: 413, code: nil, message: "too large")
        XCTAssertTrue(DailyPendingMessage.failureMessage(rejection, dispatched: true).hasPrefix("发送失败"))
        let errors: [Error] = [URLError(.timedOut), MacError.disconnected, MacError.invalidResponse,
                               MacError.http(statusCode: 503, code: nil, message: "unavailable")]
        for error in errors {
            let text = DailyPendingMessage.failureMessage(error, dispatched: true)
            XCTAssertTrue(text.hasPrefix("发送结果未知"))
            XCTAssertTrue(text.contains("核对"))
        }
    }
}
