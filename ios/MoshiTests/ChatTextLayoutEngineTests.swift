import Foundation
import SwiftUI
import Synchronization
import UIKit
import XCTest
@testable import Moshi

@MainActor final class ChatTextLayoutEngineTests: XCTestCase {
    func testStreamingResizesProseAndReplacesCellWhenContentChangesKind() throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 480))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }

        func feed(_ text: String) -> ChatFeedCollectionView<Text> {
            makeFeed([.init(id: "reply", contentSignature: text.hashValue, proseText: text)]) { _ in Text(text) }
        }
        let initial = feed("A short reply.")
        let coordinator = initial.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        coordinator.attach(to: view)
        let reply = IndexPath(item: 0, section: 0)

        coordinator.apply(parent: initial, to: view)
        view.layoutIfNeeded()
        let initialCell = try XCTUnwrap(view.cellForItem(at: reply))
        let initialHeight = initialCell.frame.height
        XCTAssertTrue(initialCell.contentView.subviews.contains { $0 is UITextView })

        let longer = String(repeating: "The assistant is still streaming a reply. ", count: 28)
        coordinator.apply(parent: feed(longer), to: view)
        view.layoutIfNeeded()
        let grownCell = try XCTUnwrap(view.cellForItem(at: reply))
        XCTAssertTrue(grownCell === initialCell)
        XCTAssertGreaterThan(grownCell.frame.height, initialHeight + 100)

        for mixed in ["Before\n\n```swift\nlet answer = 42", "See `src/Agent.swift:12`."] {
            coordinator.apply(parent: feed(mixed), to: view)
            view.layoutIfNeeded()
            let hybrid = try XCTUnwrap(view.cellForItem(at: reply))
            XCTAssertFalse(hybrid.contentView.subviews.contains { $0 is UITextView })
            XCTAssertNotNil(hybrid.contentConfiguration)
            coordinator.apply(parent: initial, to: view)
            view.layoutIfNeeded()
            XCTAssertTrue(try XCTUnwrap(view.cellForItem(at: reply)).contentView.subviews.contains { $0 is UITextView })
        }
    }

    func testPrependPreservesVisibleRowOffsetAndBottomCommandPinsAfterHeightChange() async throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 480))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        let original = (0..<25).map { ChatFeedRowItem(id: String($0), contentSignature: $0) }
        let initial = makeFeed(original, startAtBottom: true, followsBottom: true) { _ in Color.clear.frame(height: 60) }
        let coordinator = initial.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        coordinator.attach(to: view)
        coordinator.apply(parent: initial, to: view)
        view.layoutIfNeeded()

        func distanceFromBottom() -> CGFloat {
            view.contentSize.height + view.adjustedContentInset.bottom - view.bounds.height - view.contentOffset.y
        }
        XCTAssertEqual(distanceFromBottom(), 0, accuracy: 1)

        let jump = makeFeed(original, startAtBottom: true, command: .item("10")) { _ in Color.clear.frame(height: 60) }
        coordinator.apply(parent: jump, to: view)
        view.contentOffset.y += 21
        view.layoutIfNeeded()
        let oldRow = try XCTUnwrap(view.layoutAttributesForItem(at: IndexPath(item: 10, section: 0)))
        let offset = oldRow.frame.minY - view.contentOffset.y
        let older = (-5..<0).map { ChatFeedRowItem(id: String($0), contentSignature: $0) }
        let prepended = makeFeed(older + original, startAtBottom: true, command: .preserve(previousID: "0", id: "0")) {
            _ in Color.clear.frame(height: 60)
        }
        coordinator.apply(parent: prepended, to: view)
        view.layoutIfNeeded()
        let newRow = try XCTUnwrap(view.layoutAttributesForItem(at: IndexPath(item: 15, section: 0)))
        XCTAssertEqual(newRow.frame.minY - view.contentOffset.y, offset, accuracy: 1)

        let follow = makeFeed(older + original, startAtBottom: true, command: .bottom(), followsBottom: true) {
            _ in Color.clear.frame(height: 60)
        }
        coordinator.apply(parent: follow, to: view)
        for height: CGFloat in [290, 480] {
            view.frame.size.height = height
            view.layoutIfNeeded()
            await withCheckedContinuation { continuation in DispatchQueue.main.async { continuation.resume() } }
            XCTAssertEqual(distanceFromBottom(), 0, accuracy: 1)
        }
    }

    func testShortEmptyFeedCentersAndLoadingFeedReturnsToTop() async throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 480))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        let empty = makeFeed([.init(id: "empty", contentSignature: 1)], centersShortContent: true) { _ in
            Text("New conversation").frame(height: 60)
        }
        let coordinator = empty.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        coordinator.attach(to: view)
        coordinator.apply(parent: empty, to: view)
        view.layoutIfNeeded()
        await withCheckedContinuation { continuation in DispatchQueue.main.async { continuation.resume() } }

        let index = IndexPath(item: 0, section: 0)
        let centered = try XCTUnwrap(view.cellForItem(at: index))
        let safeAreaTop = view.adjustedContentInset.top - view.contentInset.top
        let safeAreaBottom = view.bounds.height - view.adjustedContentInset.bottom
        XCTAssertEqual(centered.frame.midY - view.contentOffset.y, (safeAreaTop + safeAreaBottom) / 2, accuracy: 1)

        let loading = makeFeed([.init(id: "loading", contentSignature: 1)], startAtBottom: true) { _ in
            Text("Loading conversation").frame(height: 60)
        }
        coordinator.apply(parent: loading, to: view)
        view.layoutIfNeeded()
        XCTAssertEqual(view.contentInset.top, 0)
        let spinner = try XCTUnwrap(view.cellForItem(at: index))
        XCTAssertEqual(spinner.frame.minY - view.contentOffset.y, view.adjustedContentInset.top + 8, accuracy: 1)
    }

    private func makeFeed<Row: View>(
        _ items: [ChatFeedRowItem], startAtBottom: Bool = false, centersShortContent: Bool = false,
        command: ChatFeedScrollCommand? = nil,
        followsBottom: Bool = false, @ViewBuilder row: @escaping (String) -> Row
    ) -> ChatFeedCollectionView<Row> {
        ChatFeedCollectionView(
            items: items, dark: false, spacing: 8, horizontalInset: 12, verticalInset: 8,
            leadingMargin: 0, trailingMargin: 0, startAtBottom: startAtBottom, centersShortContent: centersShortContent,
            accessibilityID: "test.feed",
            scrollCommand: command, onVisibleIDsChanged: nil, onAtBottomChanged: nil, onUserScrollingChanged: nil,
            followsBottom: { followsBottom }, onTapBackground: nil, onOpenURL: nil, onOpenFile: nil,
            onCopyText: nil, onSpeakText: nil, makeRowView: row
        )
    }

    func testPureProsePreservesTypographyAndLinksAndMixedContentFallsBack() throws {
        let cache = ChatMarkdownCache()
        let engine = ChatTextLayoutEngine(markdown: cache)
        let source = "# Heading\n\nA **bold** *italic* `let` [link](https://example.com)."
        let prose = try XCTUnwrap(engine.proseLayout(for: source, width: 320, dark: false, category: .large))
        XCTAssertEqual(prose.attributed.string, "Heading\n\nA bold italic let link.")
        let string = prose.attributed.string as NSString

        func font(for text: String) throws -> UIFont {
            try XCTUnwrap(prose.attributed.attribute(.font, at: string.range(of: text).location, effectiveRange: nil) as? UIFont)
        }

        let heading = try font(for: "Heading")
        XCTAssertGreaterThan(heading.pointSize, try font(for: "A ").pointSize)
        XCTAssertTrue(heading.fontDescriptor.symbolicTraits.contains(.traitBold))
        XCTAssertTrue(try font(for: "bold").fontDescriptor.symbolicTraits.contains(.traitBold))
        XCTAssertTrue(try font(for: "italic").fontDescriptor.symbolicTraits.contains(.traitItalic))
        let codeFont = try font(for: "let")
        XCTAssertEqual(
            ("i" as NSString).size(withAttributes: [.font: codeFont]).width,
            ("W" as NSString).size(withAttributes: [.font: codeFont]).width,
            accuracy: 0.01
        )
        let link = prose.attributed.attribute(.link, at: string.range(of: "link").location, effectiveRange: nil) as? URL
        XCTAssertEqual(link, URL(string: "https://example.com"))

        for mixed in [
            "Before\n\n```swift\nlet answer = 42\n```",
            "Before\n\nA | B\n--- | ---\n1 | 2",
            "See `src/Agent.swift:12`.",
            "Open https://example.com/report.pdf.",
            " \n",
        ] {
            XCTAssertNil(engine.proseLayout(for: mixed, width: 320, dark: false, category: .large), mixed)
        }
    }

    func testCoreTextHeightFollowsWidthAndDynamicTypeForMixedScripts() throws {
        let engine = ChatTextLayoutEngine()
        let text = String(repeating: "你好世界 👩🏽‍💻 Hello world! ", count: 9)
        let narrow = try XCTUnwrap(engine.proseLayout(for: text, width: 103, dark: false, category: .large))
        let wide = try XCTUnwrap(engine.proseLayout(for: text, width: 280, dark: false, category: .large))
        let single = try XCTUnwrap(engine.proseLayout(for: "你好 👩🏽‍💻 Hello", width: 280, dark: false, category: .large))
        let accessible = try XCTUnwrap(engine.proseLayout(
            for: text, width: 280, dark: false, category: .accessibilityExtraExtraExtraLarge
        ))

        XCTAssertGreaterThan(narrow.height, wide.height)
        XCTAssertGreaterThan(wide.height, single.height)
        XCTAssertGreaterThan(accessible.height, wide.height)
        XCTAssertGreaterThan(single.height, 0)
        XCTAssertEqual(wide.height * 2, (wide.height * 2).rounded())
        XCTAssertEqual(wide.height, ChatTextLayoutEngine.measureHeight(for: wide.attributed, width: 280))
        XCTAssertTrue(engine.cachedProseLayout(for: text, width: 280.1, dark: false, category: .large)?.attributed === wide.attributed)
        XCTAssertNil(engine.cachedProseLayout(for: text, width: 280.3, dark: false, category: .large))
        XCTAssertNil(engine.cachedProseLayout(for: text, width: 280, dark: true, category: .large))
    }

    func testConcurrentPrefetchSharesWorkAndCacheHitsReuseAttributedStrings() async throws {
        let calls = Mutex<[String: [Bool]]>([:])
        let cache = ChatMarkdownCache { source in
            calls.withLock { $0[source, default: []].append(Thread.isMainThread) }
            return AttributedString(source)
        }
        let engine = ChatTextLayoutEngine(markdown: cache)
        let sources = (0..<24).map { "Prefetch row \($0)" }

        await withTaskGroup(of: Void.self) { group in
            for offset in 0..<8 {
                group.addTask {
                    let items = sources.enumerated().map { (id: "\(offset):\($0.offset)", text: $0.element) }
                    await engine.prefetch(items: items, width: 225, dark: true, category: .large)?.value
                }
            }
        }

        XCTAssertEqual(calls.withLock { $0.count }, sources.count)
        for source in sources {
            let hit = try XCTUnwrap(engine.cachedProseLayout(for: source, width: 225, dark: true, category: .large))
            XCTAssertTrue(engine.proseLayout(for: source, width: 225, dark: true, category: .large)?.attributed === hit.attributed)
            XCTAssertEqual(calls.withLock { $0[source] }, [false])
        }
    }

    func testCancelPrefetchDropsCanceledRowAndKeepsSharedLayout() async throws {
        let started = expectation(description: "Prefetch begins")
        let resume = DispatchSemaphore(value: 0)
        let cache = ChatMarkdownCache { source in
            if source == "Shared" {
                started.fulfill()
                _ = resume.wait(timeout: .now() + 3)
            }
            return AttributedString(source)
        }
        let engine = ChatTextLayoutEngine(markdown: cache)
        let job = try XCTUnwrap(engine.prefetch(items: [
            (id: "first", text: "Shared"), (id: "second", text: "Shared"), (id: "next", text: "Canceled"),
        ], width: 240, dark: false, category: .large))

        await fulfillment(of: [started], timeout: 2)
        engine.cancelPrefetch(ids: ["first", "next"])
        resume.signal()
        await job.value

        XCTAssertNotNil(engine.cachedProseLayout(for: "Shared", width: 240, dark: false, category: .large))
        XCTAssertNil(engine.cachedProseLayout(for: "Canceled", width: 240, dark: false, category: .large))
    }

    func testProseLayoutCacheEvictsTheLeastRecentlyUsedEntry() throws {
        let engine = ChatTextLayoutEngine(markdown: ChatMarkdownCache(linkify: { AttributedString($0) }))
        func load(_ index: Int) -> ChatTextLayoutEngine.ProseLayout? {
            engine.proseLayout(for: "Reply \(index)", width: 200, dark: false, category: .large)
        }
        let first = try XCTUnwrap(load(0))
        for index in 1..<1024 { _ = load(index) }
        XCTAssertTrue(engine.cachedProseLayout(for: "Reply 0", width: 200, dark: false, category: .large)?.attributed === first.attributed)
        _ = load(1024)
        XCTAssertNil(engine.cachedProseLayout(for: "Reply 1", width: 200, dark: false, category: .large))
        XCTAssertTrue(engine.cachedProseLayout(for: "Reply 0", width: 200, dark: false, category: .large)?.attributed === first.attributed)
    }

    func testWindowWarmsSixtyUniqueRowsAndEmbeddedCodeOffMain() async {
        let calls = Mutex<[String: [Bool]]>([:])
        let cache = ChatMarkdownCache { source in
            calls.withLock { $0[source, default: []].append(Thread.isMainThread) }
            return AttributedString(source)
        }
        let sources = (0..<60).map { "Window row \($0)" }
        let code = "let prewarmed = 42"
        let mixed = "Code follows\n\n```swift\n\(code)\n```"
        await cache.prewarmWindow(
            sources: [mixed, mixed] + sources, dark: false, priority: .userInitiated
        ).value

        let category = UIApplication.shared.preferredContentSizeCategory
        for source in sources.prefix(59) {
            XCTAssertNotNil(cache.proseAttributedString(for: source, dark: false, category: category))
        }
        XCTAssertEqual(calls.withLock { $0.count }, 60)
        XCTAssertEqual(calls.withLock { $0["Code follows"] }, [false])
        XCTAssertEqual(calls.withLock { $0[sources[58]] }, [false])
        XCTAssertNil(calls.withLock { $0[sources[59]] })

        // Fill the token cache, then check that a highlight hit does not promote its tokens.
        let warmed = cache.codeTokens(for: code, language: "swift")
        for index in 1..<512 { _ = cache.codeTokens(for: "let value = \(index)", language: "swift") }
        _ = cache.highlightedCode(for: code, language: "swift", dark: false)
        _ = cache.codeTokens(for: "let extra = 0", language: "swift")
        let tokensWereEvicted = warmed.withUnsafeBufferPointer { previous in
            cache.codeTokens(for: code, language: "swift").withUnsafeBufferPointer { previous.baseAddress != $0.baseAddress }
        }
        XCTAssertTrue(tokensWereEvicted)
    }

    func testHybridHeightCachePersistsAndSeparatesLayoutInputs() throws {
        let engine = ChatTextLayoutEngine()
        let width = try XCTUnwrap(ChatTextLayoutEngine.widthBucket(for: 220))
        func key(_ bucket: Int, expanded: Bool = false, dark: Bool = true, signature: Int = 42) -> ChatTextLayoutEngine.HeightKey {
            .init(blockID: "reply", contentSignature: signature, widthBucket: bucket, dark: dark, expanded: expanded)
        }

        engine.storeMeasuredHeight(59.5, forKey: key(width))
        XCTAssertEqual(engine.measuredHeight(forKey: key(width)), 59.5)
        XCTAssertNil(engine.measuredHeight(forKey: key(width + 1)))
        XCTAssertNil(engine.measuredHeight(forKey: key(width, expanded: true)))
        XCTAssertNil(engine.measuredHeight(forKey: key(width, dark: false)))
        XCTAssertNil(engine.measuredHeight(forKey: key(width, signature: 43)))
        engine.storeMeasuredHeight(110, forKey: key(width, expanded: true))
        engine.storeMeasuredHeight(60, forKey: key(width))
        XCTAssertEqual(engine.measuredHeight(forKey: key(width, expanded: true)), 110)
        XCTAssertEqual(engine.measuredHeight(forKey: key(width)), 60)
    }
}
