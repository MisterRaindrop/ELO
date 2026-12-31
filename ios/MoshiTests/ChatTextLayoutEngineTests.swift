import CoreText
import Foundation
import SwiftUI
import Synchronization
import UIKit
import XCTest
@testable import Moshi

@MainActor final class ChatTextLayoutEngineTests: XCTestCase {
    private func settle(_ view: UICollectionView, until condition: () -> Bool,
                        file: StaticString = #filePath, line: UInt = #line) async throws {
        let limit = ContinuousClock.now + .seconds(3)
        while ContinuousClock.now < limit {
            view.layoutIfNeeded()
            if condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("Timed out waiting for a prepared row", file: file, line: line)
        throw CancellationError()
    }

    func testStreamingResizesProseAndReplacesCellWhenContentChangesKind() async throws {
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
        try await settle(view) {
            view.cellForItem(at: reply)?.contentView.subviews.contains { ($0 as? UITextView)?.text == "A short reply." } == true
        }
        let initialCell = try XCTUnwrap(view.cellForItem(at: reply))
        let initialHeight = initialCell.frame.height
        XCTAssertTrue(initialCell.contentView.subviews.contains { $0 is UITextView })

        // Settling a turn adds only the native cell's metadata footer.
        let settled = makeFeed([.init(id: "reply", contentSignature: "A short reply.".hashValue,
                                      proseText: "A short reply.",
                                      accessory: .turnEnd(id: "reply", at: nil, language: .zhHans),
                                      copyText: "A short reply.")]) { _ in Text("A short reply.") }
        coordinator.apply(parent: settled, to: view)
        try await settle(view) { initialCell.frame.height >= initialHeight + 32 }
        XCTAssertTrue(view.cellForItem(at: reply) === initialCell)
        coordinator.apply(parent: initial, to: view)
        try await settle(view) { abs(initialCell.frame.height - initialHeight) < 1 }

        let longer = String(repeating: "The assistant is still streaming a reply. ", count: 28)
        coordinator.apply(parent: feed(longer), to: view)
        view.layoutIfNeeded()
        try await settle(view) { (view.cellForItem(at: reply)?.frame.height ?? 0) > initialHeight + 100 }
        let grownCell = try XCTUnwrap(view.cellForItem(at: reply))
        XCTAssertTrue(grownCell === initialCell)
        XCTAssertGreaterThan(grownCell.frame.height, initialHeight + 100)

        for mixed in ["Before\n\n```swift\nlet answer = 42", "See `src/Agent.swift:12`."] {
            coordinator.apply(parent: feed(mixed), to: view)
            view.layoutIfNeeded()
            try await settle(view) { view.cellForItem(at: reply)?.contentConfiguration != nil }
            let hybrid = try XCTUnwrap(view.cellForItem(at: reply))
            XCTAssertFalse(hybrid.contentView.subviews.contains { $0 is UITextView })
            XCTAssertNotNil(hybrid.contentConfiguration)
            coordinator.apply(parent: initial, to: view)
            view.layoutIfNeeded()
            XCTAssertTrue(try XCTUnwrap(view.cellForItem(at: reply)).contentView.subviews.contains { $0 is UITextView })
        }
    }

    func testWindowBuildsOnlyEditedGroupAndTailInEightThousandRows() {
        var window = ChatFeedWindow()
        window.update(keeping: nil, count: 8_001) { i in
            .init(id: i == 8_000 ? "working" : String(i), contentSignature: i)
        }
        let previous = window
        var touched: [Int] = []
        window.update(keeping: 8_000, edits: [5], count: 8_002) { i in
            touched.append(i)
            return .init(id: i == 8_001 ? "working" : String(i), contentSignature: i + 1)
        }
        XCTAssertEqual(touched, [5, 8_000, 8_001])
        XCTAssertEqual(window.base, previous.version)
        XCTAssertEqual(previous[5].contentSignature, 5)
        XCTAssertEqual(window[5].contentSignature, 6)
        XCTAssertEqual(previous[8_000].id, "working")
        XCTAssertEqual(window[8_000].id, "8000")
        XCTAssertEqual(window[8_001].id, "working")
        window.update(keeping: 8_001, count: 8_001) { _ in XCTFail("rebuilt prefix"); return .init(id: "unexpected", contentSignature: 0) }
        XCTAssertEqual(window.count, 8_001)
        XCTAssertEqual(window[8_000].id, "8000")
    }

    func testWindowKeepsExistingCellsWhenAppendingBeforeWorkingFooterAndRecoversSkippedVersion() throws {
        var rows = ChatFeedWindow()
        func update(_ n: Int, keeping: Int?) -> ChatFeedCollectionView<Text> {
            rows.update(keeping: keeping, count: n + 1) { i in
                .init(id: i < n ? String(i) : "working", contentSignature: i)
            }
            var feed = makeFeed([]) { Text($0) }
            feed.window = rows
            return feed
        }
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 480))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        let initial = update(3, keeping: nil)
        let coordinator = initial.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        coordinator.attach(to: view)
        coordinator.apply(parent: initial, to: view)
        view.layoutIfNeeded()
        let index = IndexPath(item: 0, section: 0)
        let first = try XCTUnwrap(view.cellForItem(at: index))
        coordinator.apply(parent: update(4, keeping: 3), to: view)
        view.layoutIfNeeded()
        XCTAssertEqual(view.numberOfItems(inSection: 0), 5)
        XCTAssertTrue(first === view.cellForItem(at: index))
        _ = update(5, keeping: 4)
        coordinator.apply(parent: update(6, keeping: 5), to: view)
        view.layoutIfNeeded()
        XCTAssertEqual(view.numberOfItems(inSection: 0), 7)
    }

    func testColdProseAndHybridPreparationRunOffMainAndKeepNegativeCache() async throws {
        let calls = Mutex<[Bool]>([])
        let cache = ChatMarkdownCache { source in
            calls.withLock { $0.append(Thread.isMainThread) }
            return AttributedString(source)
        }
        let engine = ChatTextLayoutEngine(markdown: cache)
        let mixed = "Body\n\n```swift\nlet value = 1\n```"
        XCTAssertNil(cache.cachedDocument(for: mixed, dark: false))
        XCTAssertFalse(engine.requiresHybridCell(for: mixed, width: 320, dark: false, category: .large))
        await engine.prepareForDisplay(for: mixed, width: 320, dark: false, category: .large)
        XCTAssertTrue(engine.requiresHybridCell(for: mixed, width: 320, dark: false, category: .large))
        XCTAssertNotNil(cache.cachedDocument(for: mixed, dark: false))
        await engine.prepareForDisplay(for: "Normal", width: 320, dark: false, category: .large)
        XCTAssertNotNil(engine.cachedProseLayout(for: "Normal", width: 320, dark: false, category: .large))
        let rendered = await cache.prepareDocument(for: "Card body", dark: true)
        XCTAssertNotNil(rendered)
        XCTAssertEqual(calls.withLock { $0 }, [false, false, false])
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

    func testLatestTurnInsetConsumesReplyGrowthAndTracksKeyboardOnlyWhenEnabled() async throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 520))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        let history = (0..<20).map { ChatFeedRowItem(id: String($0), contentSignature: $0) }
        var feed = makeFeed(history, startAtBottom: true, followsBottom: true) { _ in Color.clear.frame(height: 60) }
        let coordinator = feed.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        view.contentInsetAdjustmentBehavior = .never
        host.view.addSubview(view)
        coordinator.attach(to: view)
        coordinator.apply(parent: feed, to: view)
        view.layoutIfNeeded()
        XCTAssertEqual(view.contentInset.bottom, 0)

        feed.latestTurnAnchorID = "19"
        feed.enableLatestTurnReserve = true
        coordinator.apply(parent: feed, to: view)
        try await settle(view) { view.contentInset.bottom > 0 }
        let path = IndexPath(item: 19, section: 0)
        func userY() -> CGFloat {
            (view.layoutAttributesForItem(at: path)?.frame.minY ?? -1) - view.contentOffset.y
        }
        let position = userY()
        XCTAssertGreaterThan(position, 0)
        XCTAssertLessThan(position, view.bounds.height / 2)
        let originalInset = view.contentInset.bottom
        feed.items.append(.init(id: "reply", contentSignature: 1))
        coordinator.apply(parent: feed, to: view)
        try await settle(view) { view.contentInset.bottom < originalInset && abs(userY() - position) < 1 }
        view.frame.size.height = 220
        try await settle(view) { view.contentInset.bottom == 0 }
        XCTAssertGreaterThanOrEqual(userY(), 0)
        XCTAssertLessThan(userY(), view.bounds.height)

        view.frame.size.height = 520
        try await settle(view) { view.contentInset.bottom > 0 }
        feed.enableLatestTurnReserve = false
        coordinator.apply(parent: feed, to: view)
        try await settle(view) { view.contentInset.bottom == 0 }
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
        XCTAssertEqual(prose.attributed.string, "Heading\nA bold italic let link.")
        let string = prose.attributed.string as NSString

        func font(for text: String) throws -> UIFont {
            try XCTUnwrap(prose.attributed.attribute(.font, at: string.range(of: text).location, effectiveRange: nil) as? UIFont)
        }

        let heading = try font(for: "Heading")
        XCTAssertGreaterThan(heading.pointSize, try font(for: "A ").pointSize)
        // MiSans Semibold does not advertise traitBold and its italic is synthetic.
        for strong in [heading, try font(for: "bold")] {
            let expected = UIFont(name: "MiSans-Semibold", size: strong.pointSize)
                ?? UIFont.systemFont(ofSize: strong.pointSize, weight: .semibold)
            XCTAssertEqual(strong, expected)
        }
        let italic = try font(for: "italic")
        let shear = CTFontGetMatrix(italic as CTFont).c
        XCTContext.runActivity(named: "Italic shear (CoreText \(shear), UIKit descriptor \(italic.fontDescriptor.matrix.c))") { _ in
            XCTAssertEqual(shear, 0.16, accuracy: 0.001)
        }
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

    func testStructuredBlocksShareTheInlineParseWithLegacySegments() throws {
        let calls = Mutex<[String]>([])
        let cache = ChatMarkdownCache { source in
            calls.withLock { $0.append(source) }
            return AttributedString(source)
        }
        let source = "# Heading\n\nBody\n\n- Item\n  1. Child\n\n> Quote\n> More\n\n---\n\n```sql\nSELECT 1\n```\n\nEnd"
        let rendered = cache.renderedDocument(for: source, dark: false)
        XCTAssertEqual(calls.withLock { $0 }, ["Heading", "Body", "Item", "Child", "Quote\nMore", "End"])
        XCTAssertEqual(rendered.blocks, [
            .prose([
                .heading(level: 1, text: AttributedString("Heading")),
                .paragraph(AttributedString("Body")),
                .list([.init(marker: "•", depth: 0, text: AttributedString("Item")),
                       .init(marker: "1.", depth: 1, text: AttributedString("Child"))]),
                .quote([AttributedString("Quote"), AttributedString("More")]),
                .rule
            ]),
            .code(language: "sql", value: "SELECT 1"),
            .prose([.paragraph(AttributedString("End"))])
        ])
        guard case .prose(let flat) = rendered.segments.first else { return XCTFail("Missing flattened prose") }
        XCTAssertEqual(String(flat.characters), "Heading\n\nBody\n\n• Item\n  1. Child\n\n│ Quote\n│ More\n\n──────────")
    }

    func testStructuredProseUsesReadingStylesHangingIndentsAndInlineCode() throws {
        let source = """
        # 第一章

        段落 **重点** 和 `let`、[链接](https://example.com)。

        ## 次标题

        - 项目
          10. 编号

        > 引用
        > 下一行

        ---

        #### 小标题
        """
        let traits = UITraitCollection(preferredContentSizeCategory: .large)
        let rendered = ChatMarkdownCache().renderedDocument(for: source, dark: false)
        let text = try XCTUnwrap(ChatTextLayoutEngine.makeProseAttributedString(
            from: rendered, dark: false, traitCollection: traits
        ))
        XCTAssertFalse(text.string.contains("\n\n"))
        XCTAssertTrue(text.string.contains("•\t项目\n10.\t编号"))
        func attribute<T>(_ key: NSAttributedString.Key, _ token: String, as type: T.Type) throws -> T {
            let range = try XCTUnwrap(text.string.range(of: token))
            let index = NSRange(range, in: text.string).location
            return try XCTUnwrap(text.attribute(key, at: index, effectiveRange: nil) as? T)
        }
        func paragraph(_ token: String) throws -> NSParagraphStyle {
            try attribute(.paragraphStyle, token, as: NSParagraphStyle.self)
        }
        func font(_ token: String) throws -> UIFont {
            try attribute(.font, token, as: UIFont.self)
        }
        let body = try font("段落")
        if ChatTypography.registerBundledFontsIfNeeded() {
            XCTAssertEqual(body.fontName, "MiSans-Regular")
            XCTAssertEqual(try font("重点").fontName, "MiSans-Semibold")
            XCTAssertEqual(try font("第一章").fontName, "MiSans-Semibold")
        } else {
            XCTAssertNil(Bundle.main.url(forResource: "MiSans-Regular", withExtension: "otf"),
                         "The app bundle contains MiSans but registration did not succeed")
            XCTAssertEqual(body, UIFont.systemFont(ofSize: body.pointSize))
        }
        XCTAssertEqual(body.pointSize, 15.5, accuracy: 0.01)
        XCTAssertEqual(try paragraph("段落").lineSpacing, 5)
        XCTAssertEqual(try paragraph("段落").paragraphSpacing, 10)
        XCTAssertEqual(try attribute(.kern, "段落", as: NSNumber.self).doubleValue, 0.2, accuracy: 0.001)
        for (label, size, before, after, kern) in [
            ("第一章", 19.5, 0.0, 6.0, -0.25), ("次标题", 17.0, 15.0, 5.0, -0.2), ("小标题", 15.5, 12.0, 4.0, -0.1)
        ] {
            XCTAssertEqual(try font(label).pointSize, CGFloat(size), accuracy: 0.01)
            XCTAssertEqual(try paragraph(label).paragraphSpacingBefore, CGFloat(before))
            XCTAssertEqual(try paragraph(label).paragraphSpacing, CGFloat(after))
            XCTAssertEqual(try attribute(.kern, label, as: NSNumber.self).doubleValue, kern, accuracy: 0.001)
        }

        let bullet = try paragraph("项目")
        let numbered = try paragraph("编号")
        XCTAssertEqual(bullet.firstLineHeadIndent, 0)
        XCTAssertEqual(bullet.headIndent, 15)
        XCTAssertEqual(bullet.lineSpacing, 4)
        XCTAssertEqual(bullet.paragraphSpacing, 5.5)
        XCTAssertEqual(numbered.firstLineHeadIndent, 16)
        XCTAssertGreaterThanOrEqual(numbered.headIndent, numbered.firstLineHeadIndent + 22)
        XCTAssertEqual(numbered.paragraphSpacing, 10)
        for (marker, item) in [("•", bullet), ("10.", numbered)] {
            XCTAssertEqual(item.tabStops.first?.location, item.headIndent)
            XCTAssertEqual(item.tabStops.first?.alignment, .left)
            let advance = (marker as NSString).size(withAttributes: [.font: try font(marker)]).width
            XCTAssertLessThan(advance, item.headIndent - item.firstLineHeadIndent,
                              "A marker wider than its tab stop can occupy its own line in TextKit")
        }

        let quote = try paragraph("引用")
        XCTAssertEqual(quote.firstLineHeadIndent, 12)
        XCTAssertEqual(quote.headIndent, 12)
        XCTAssertEqual(quote.lineSpacing, 4.5)
        XCTAssertEqual(quote.paragraphSpacingBefore, 10)
        XCTAssertEqual(quote.paragraphSpacing, 0)
        XCTAssertEqual(try paragraph("下一行").paragraphSpacing, 10)
        XCTAssertEqual(try paragraph("\u{200B}").paragraphSpacingBefore, 6)
        XCTAssertEqual(try paragraph("\u{200B}").paragraphSpacing, 10)
        XCTAssertEqual(try font("let").pointSize, body.pointSize * 0.87, accuracy: 0.01)
        XCTAssertEqual(try attribute(.backgroundColor, "let", as: UIColor.self), UIColor(Palette(dark: false).fill))
        XCTAssertEqual(try attribute(.underlineStyle, "链接", as: NSNumber.self).intValue, NSUnderlineStyle.single.rawValue)
        XCTAssertEqual(try attribute(.underlineColor, "链接", as: UIColor.self), UIColor(Palette(dark: false).ink.opacity(0.32)))
    }

    func testMultiParagraphHeightMatchesTheNativeTextViewAcrossWidthsAndDynamicType() throws {
        let source = """
        ## 阅读布局 Layout

        这是中英混合的第一段，包含 **重点** 和 `SELECT`。The paragraph should wrap naturally.

        另一个段落。A new paragraph with an explicit line break
        and one more line.

        - 第一项在较窄的屏幕上会换行，续行应该与正文左侧对齐。
          10. Mixed English and 中文列表内容，验证编号后的制表位和换行。
        - 最后一项，最后一行也必须完整显示。
        """
        let rendered = ChatMarkdownCache().renderedDocument(for: source, dark: false)
        let view = UITextView(usingTextLayoutManager: true)
        view.isEditable = false
        view.isScrollEnabled = false
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.linkTextAttributes = [:]
        for category: UIContentSizeCategory in [.large, .extraExtraLarge, .accessibilityMedium] {
            let traits = UITraitCollection(preferredContentSizeCategory: category)
            let text = try XCTUnwrap(ChatTextLayoutEngine.makeProseAttributedString(
                from: rendered, dark: false, traitCollection: traits
            ))
            view.attributedText = text
            for width: CGFloat in [238, 338] {
                let measured = ChatTextLayoutEngine.measureHeight(for: text, width: width)
                let fitted = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
                let context = "\(category.rawValue) at \(width)pt"
                XCTAssertGreaterThan(fitted, 100, context)
                XCTAssertEqual(measured, fitted, accuracy: 1, context)
                // The native cell reserves one final point for display pixel rounding.
                XCTAssertGreaterThanOrEqual(measured + 1, fitted, context)
            }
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

extension ChatTextLayoutEngineTests {
    func testNativeMetadataResizesWithAccessibilityCategoryAndLongModelName() async throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 800))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        let text = "Chat · 中文消息"
        let model = "Development Agent · 长模型名称 · Mac Studio /数据库项目"
        let feed = makeFeed([.init(id: "reply", contentSignature: text.hashValue, proseText: text,
                                   accessory: .turnEnd(id: "reply", at: nil, language: .zhHans, model: model), copyText: text)]) { _ in Text(text) }
        let coordinator = feed.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        view.traitOverrides.preferredContentSizeCategory = .large
        coordinator.attach(to: view)
        coordinator.apply(parent: feed, to: view)
        let path = IndexPath(item: 0, section: 0)
        func textView() -> UITextView? {
            view.cellForItem(at: path)?.contentView.subviews.compactMap { $0 as? UITextView }.first
        }
        try await settle(view) { textView()?.text == text }
        let initial = try XCTUnwrap(view.cellForItem(at: path)?.frame.height)
        view.traitOverrides.preferredContentSizeCategory = .accessibilityExtraExtraLarge
        coordinator.apply(parent: feed, to: view)
        try await settle(view) {
            textView()?.text == text && (view.cellForItem(at: path)?.frame.height ?? 0) > initial + 24
        }
        let cell = try XCTUnwrap(view.cellForItem(at: path))
        let body = try XCTUnwrap(textView())
        let footer = try XCTUnwrap(cell.contentView.subviews.first { $0 !== body })
        XCTAssertGreaterThanOrEqual(footer.frame.minY, body.frame.maxY)
        XCTAssertGreaterThan(footer.bounds.height, 44)
        XCTAssertLessThanOrEqual(footer.frame.maxY, cell.bounds.maxY + 1)
    }
}
