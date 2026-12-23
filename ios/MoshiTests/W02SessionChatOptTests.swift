import MoshiCore
import SwiftUI
import XCTest
@testable import Moshi

@MainActor final class W02SessionChatOptTests: XCTestCase {
    private func page(_ ids: [String], mode: String = "tail", before: Int = 40,
                      identity: String = "log", cursor: String = "live") -> JSONValue {
        ["available": true, "identity": .string(identity), "cursor": .string(cursor),
         "mode": .string(mode), "beforeOffset": .number(Double(before)), "state": "idle",
         "events": .array(ids.map { ["id": .string($0), "text": .string($0), "kind": "user"] })]
    }

    func testColdRequestHistoryAndIncrementalCursorAreIndependent() async throws {
        let model = AgentSessionModel()
        func request() -> JSONValue { model.transcriptRequest(hostID: "mac", sessionID: "s") }
        XCTAssertEqual(request(), ["hostId": "mac", "sessionId": "s", "cursor": "", "tail": true])
        try await model.applyTranscriptPage(page(["new"]))
        XCTAssertTrue(model.hasOlder)
        XCTAssertEqual(request(), ["hostId": "mac", "sessionId": "s", "cursor": "live"])
        model.requestOlder()
        model.requestOlder()
        XCTAssertEqual(request(), ["hostId": "mac", "sessionId": "s", "identity": "log",
                                   "beforeOffset": 40, "cursor": "live"])
        try await model.applyTranscriptPage(page(["old"], mode: "older", before: 0, cursor: "older"))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["old", "new"])
        XCTAssertEqual(model.cachedAnchorIndexByID["new"], 1)
        XCTAssertEqual(request()["cursor"].string, "live")
        XCTAssertFalse(model.hasOlder)
        try await model.applyTranscriptPage(page(["after"], mode: "forward", cursor: "next"))
        XCTAssertEqual(model.cachedJumpAnchors.map(\.index), [0, 1, 2])
        XCTAssertEqual(model.cachedBlockSignatures.count, 3)
        XCTAssertEqual(model.cachedBlockIndexByID["after"], 2)
        XCTAssertEqual(request()["cursor"].string, "next")
    }

    func testLegacyCatchupPublishesOnlyTheLastPageAndWarmTailSupersedesPreview() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(["available": true, "identity": "log", "cursor": "one", "hasMore": true,
                                             "events": [["id": "old", "kind": "user"]]])
        XCTAssertTrue(model.cachedBlocks.isEmpty)
        XCTAssertEqual(model.transcriptRequest(hostID: "mac", sessionID: "s")["cursor"].string, "one")
        try await model.applyTranscriptPage(["available": true, "identity": "log", "cursor": "two",
                                             "events": [["id": "last", "kind": "assistant"]]])
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["old", "last"])
        XCTAssertEqual(model.transcriptEntriesRevision, 1)
        let warm = AgentSessionModel()
        warm.hydratePreview(.init(identity: "log", entries: model.transcript.entries))
        XCTAssertTrue(warm.transcriptRequest(hostID: "mac", sessionID: "s")["tail"].bool)
        try await warm.applyTranscriptPage(page(["fresh"]))
        XCTAssertEqual(warm.cachedBlocks.map(\.id), ["fresh"])
        XCTAssertFalse(warm.showingCachedPreview)
    }

    func testSwitchABARejectsFirstAAndRotationDiscardsHistory() async throws {
        let model = AgentSessionModel()
        let first = model.beginPolling(pairingKey: "mac", sessionID: "a")
        try await model.applyTranscriptPage(page(["old"]))
        model.requestOlder()
        model.beginPolling(pairingKey: "mac", sessionID: "b")
        XCTAssertTrue(model.cachedBlocks.isEmpty)
        XCTAssertFalse(model.loadingOlder)
        let current = model.beginPolling(pairingKey: "mac", sessionID: "a")
        try await model.applyTranscriptPage(page(["latest"])) { model.isPolling(current) }
        do {
            try await model.applyTranscriptPage(page(["late"])) { model.isPolling(first) }
            XCTFail("accepted the stale A")
        } catch is CancellationError {}
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["latest"])
        model.requestOlder()
        try await model.applyTranscriptPage(page(["new-session"], identity: "rotated"))
        try await model.applyTranscriptPage(page(["stale"], mode: "older", before: 0))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["new-session"])
        XCTAssertFalse(model.loadingOlder)
    }

    func testGeometryCannotReenableFollowingWhileReadingHistory() {
        let hud = ChatScrollHUDState()
        hud.updateScrollPhase(isScrolling: true)
        hud.updateAtBottom(false)
        hud.updateScrollPhase(isScrolling: false)
        hud.updateAtBottom(true)
        XCTAssertFalse(hud.following)
        hud.updateAtBottom(false)
        hud.updateScrollPhase(isScrolling: true)
        hud.updateAtBottom(true)
        XCTAssertTrue(hud.following)
    }

    func testViewportWarmsExactLayoutAndSeparatesDynamicType() async throws {
        let model = AgentSessionModel()
        let source = "A **mixed** language 段落 \(UUID().uuidString)"
        model.viewport = .init(width: 298, dark: true, category: .extraLarge)
        try await model.applyTranscriptPage([
            "available": true, "mode": "tail", "identity": "a", "cursor": "live", "beforeOffset": 0,
            "events": [["id": "u", "kind": "user", "text": "  question  "],
                       ["id": "a", "kind": "assistant", "text": .string(source)]]
        ])
        let engine = ChatTextLayoutEngine.shared
        let layout = try XCTUnwrap(engine.cachedProseLayout(for: source, width: 298, dark: true, category: .extraLarge))
        XCTAssertGreaterThan(layout.height, 0)
        XCTAssertNil(engine.cachedProseLayout(for: source, width: 298, dark: true, category: .medium))
        var key = ChatTextLayoutEngine.HeightKey(blockID: source, contentSignature: 1, widthBucket: 596, dark: true,
                                                 expanded: false, category: .extraLarge)
        engine.storeMeasuredHeight(55, forKey: key)
        XCTAssertEqual(engine.measuredHeight(forKey: key), 55)
        key.category = .large
        XCTAssertNil(engine.measuredHeight(forKey: key))
        let cache = ChatMarkdownCache.shared
        let code = String(repeating: "let longName = 0\n", count: 48)
        let sourceCode = "```swift\n\(code)```"
        await engine.prefetch(items: [("code", sourceCode)], width: 298, dark: true, category: .extraLarge)?.value
        XCTAssertNil(engine.prefetch(items: [("code", sourceCode)], width: 298, dark: true, category: .extraLarge))
        XCTAssertTrue(cache.codePreview(for: code).shouldCollapse)
        XCTAssertEqual(cache.userMessage(for: "  question  ").cleanText, "question")
    }

    func testLongFeedStartsAtBottomAndHoldsTheReaderAcrossAutomaticPrependAndStreaming() async throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 340, height: 520))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        var follow = true
        var approachCount = 0
        func items(_ range: Range<Int>) -> [ChatFeedRowItem] {
            range.map { .init(id: String($0), contentSignature: $0, stableHeight: true) }
        }
        func feed(_ rows: [ChatFeedRowItem], _ command: ChatFeedScrollCommand? = nil) -> ChatFeedCollectionView<AnyView> {
            ChatFeedCollectionView(
                items: rows, dark: false, spacing: 8, horizontalInset: 12, verticalInset: 8, bottomExtraInset: 36,
                leadingMargin: 0, trailingMargin: 0, startAtBottom: true, accessibilityID: "w02.feed",
                scrollCommand: command, onVisibleIDsChanged: nil, onAtBottomChanged: nil, onUserScrollingChanged: nil,
                followsBottom: { follow }, onApproachTop: { approachCount += 1 }, onTapBackground: nil,
                onOpenURL: nil, onOpenFile: nil, onCopyText: nil, onSpeakText: nil
            ) { id in
                AnyView(Color.clear.frame(height: CGFloat(40 + abs(Int(id) ?? 0) % 5 * 25)))
            }
        }
        let original = items(0..<1200)
        let initial = feed(original)
        let coordinator = initial.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        view.delegate = coordinator
        coordinator.attach(to: view)
        coordinator.apply(parent: initial, to: view)
        view.layoutIfNeeded()
        func bottomDistance() -> CGFloat {
            view.contentSize.height + view.adjustedContentInset.bottom - view.bounds.height - view.contentOffset.y
        }
        XCTAssertEqual(bottomDistance(), 0, accuracy: 1)
        follow = false
        coordinator.apply(parent: feed(original, .item("1")), to: view)
        view.contentOffset.y += 14
        view.layoutIfNeeded()
        coordinator.scrollViewWillBeginDragging(view)
        coordinator.scrollViewDidScroll(view)
        coordinator.scrollViewDidEndDragging(view, willDecelerate: false)
        XCTAssertEqual(approachCount, 1)
        func y(_ index: Int) throws -> CGFloat {
            let frame = try XCTUnwrap(view.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).frame
            return frame.minY - view.contentOffset.y
        }
        let oldY = try y(1)
        var rows = items(-180..<0) + original
        coordinator.apply(parent: feed(rows), to: view)
        view.layoutIfNeeded()
        XCTAssertEqual(try y(181), oldY, accuracy: 1)
        let visible = try XCTUnwrap(view.cellForItem(at: .init(item: 181, section: 0)))
        for tick in 1...8 {
            rows[rows.count - 1] = .init(id: "1199", contentSignature: tick,
                                        proseText: String(repeating: "streamed reply ", count: tick * 4))
            coordinator.apply(parent: feed(rows), to: view)
            view.layoutIfNeeded()
        }
        rows.append(.init(id: "1200", contentSignature: 1200))
        coordinator.apply(parent: feed(rows), to: view)
        view.layoutIfNeeded()
        await withCheckedContinuation { continuation in DispatchQueue.main.async { continuation.resume() } }
        XCTAssertEqual(try y(181), oldY, accuracy: 1)
        XCTAssertTrue(view.cellForItem(at: .init(item: 181, section: 0)) === visible)
        XCTAssertGreaterThan(bottomDistance(), 1000)
    }
}
