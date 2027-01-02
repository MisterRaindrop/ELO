import Foundation
import MoshiCore
import Observation
import SwiftUI
import Synchronization
import XCTest
@testable import Moshi

@MainActor final class ChatPerformanceCacheTests: XCTestCase {
    func testCachesParserResultsAndKeepsCodeLanguagesSeparate() throws {
        let cache = ChatMarkdownCache()
        let source = "# Summary\n\nSee `src/Agent.swift:12-14`."
        let code = "let answer = 42\n// comment"

        let blocks = cache.document(for: source).blocks
        let citations = cache.citations(for: source)
        let swiftTokens = cache.codeTokens(for: code, language: "swift")
        let plainTokens = cache.codeTokens(for: code, language: "text")

        XCTAssertEqual(blocks, [.heading(1, "Summary"), .paragraph("See `src/Agent.swift:12-14`.")])
        XCTAssertEqual(citations, FileCitationParser.extract(from: source))
        XCTAssertEqual(try XCTUnwrap(citations.first).displayLabel, "Agent.swift:12-14")
        XCTAssertEqual(swiftTokens, CodeHighlighter.tokenize(code, language: "swift"))
        XCTAssertEqual(plainTokens, CodeHighlighter.tokenize(code, language: "text"))
        XCTAssertNotEqual(swiftTokens, plainTokens)

        XCTAssertTrue(sharesStorage(blocks, cache.document(for: source).blocks))
        XCTAssertTrue(sharesStorage(citations, cache.citations(for: source)))
        XCTAssertTrue(sharesStorage(swiftTokens, cache.codeTokens(for: code, language: "swift")))
        XCTAssertTrue(sharesStorage(plainTokens, cache.codeTokens(for: code, language: "text")))
    }

    func testMediaLinksPreserveOrderAndClassifyByURLPath() {
        let cache = ChatMarkdownCache()
        let source = """
        [Demo](https://example.com/demo.MP4), `http://example.com/show.mov?download=1`
        https://example.com/demo.MP4. https://example.com/clip.m4v#t=5
        <HTTPS://example.com/test%20report.PDF?token=abc#page=2>。
        https://example.com/download?file=ignore.pdf https://example.com/image.png
        file:///tmp/local.pdf https:///missing-host.pdf
        """
        let links = cache.mediaLinks(for: source)

        XCTAssertEqual(links.map { $0.url.absoluteString }, [
            "https://example.com/demo.MP4",
            "http://example.com/show.mov?download=1",
            "https://example.com/clip.m4v#t=5",
            "HTTPS://example.com/test%20report.PDF?token=abc#page=2",
        ])
        XCTAssertEqual(links.map(\.title), ["demo.MP4", "show.mov", "clip.m4v", "test report.PDF"])
        XCTAssertEqual(links.map(\.isVideo), [true, true, true, false])
        XCTAssertTrue(sharesStorage(links, cache.mediaLinks(for: source)))
        XCTAssertTrue(cache.mediaLinks(for: "No links here").isEmpty)
    }

    func testLinkifiedPreservesMarkdownAndAddsLinks() {
        let source = "**Read** https://example.com/report and `src/Agent.swift:12`."
        let result = ChatMarkdownCache().linkified(for: source)

        XCTAssertEqual(result, ChatLink.markdownText(source))
        XCTAssertEqual(String(result.characters), "Read https://example.com/report and src/Agent.swift:12.")
        XCTAssertEqual(result.runs.compactMap(\.link), [
            URL(string: "https://example.com/report")!,
            ChatLink.fileURL("src/Agent.swift:12")!,
        ])
    }

    func testLinkifiedCachePromotesHitsAndCountsPlainFallbacksTowardCapacity() {
        let renderCounts = Mutex<[String: Int]>([:])
        let cache = ChatMarkdownCache { source in
            renderCounts.withLock { $0[source, default: 0] += 1 }
            return AttributedString(source)
        }

        for index in 0..<2048 { _ = cache.linkified(for: "Message \(index)") }
        _ = cache.linkified(for: "Message 0")

        let plain = String(repeating: "x", count: 8_001)
        XCTAssertEqual(cache.linkified(for: plain), AttributedString(plain))
        XCTAssertNil(renderCounts.withLock { $0[plain] })
        _ = cache.linkified(for: "Message 0")
        _ = cache.linkified(for: "Message 1")
        XCTAssertEqual(renderCounts.withLock { $0["Message 0"] }, 1)
        XCTAssertEqual(renderCounts.withLock { $0["Message 1"] }, 2)

        cache.clear()
        _ = cache.linkified(for: "Message 0")
        XCTAssertEqual(renderCounts.withLock { $0["Message 0"] }, 2)
    }

    func testLongMarkdownRetainsStylesAndExplicitLinksButLimitsBarePathScanTo8000UTF8Bytes() {
        let cache = ChatMarkdownCache()
        // Foundation can autolink HTTPS even without our custom token scan.
        // A bare relative path exercises the scan's actual UTF-8 byte limit.
        let markdown = "**Read** src/Agent.swift"
        let atLimit = markdown + String(repeating: " ", count: 8_000 - markdown.utf8.count)
        let overLimit = atLimit + "x"
        let multibyte = markdown + " " + String(repeating: "界", count: 2_700)

        XCTAssertEqual(cache.linkified(for: atLimit).runs.compactMap(\.link), [ChatLink.fileURL("src/Agent.swift")!])
        for source in [overLimit, multibyte] {
            let rendered = cache.linkified(for: source)
            XCTAssertTrue(rendered.runs.compactMap(\.link).isEmpty)
            XCTAssertTrue(rendered.runs.first?.inlinePresentationIntent?.contains(.stronglyEmphasized) == true)
            XCTAssertEqual(String(rendered.characters), source.replacingOccurrences(of: "**Read**", with: "Read"))
            let explicit = cache.linkified(for: source + " [Manual](https://example.com/docs)")
            XCTAssertEqual(explicit.runs.compactMap(\.link), [URL(string: "https://example.com/docs")!])
        }
    }

    func testUserMessagePreviewKeepsTextAtBothThresholds() {
        let text = String(repeating: "line\n", count: 11) + String(repeating: "x", count: 595)

        XCTAssertEqual(userMessagePreview(for: text), .init(shouldCollapse: false, preview: text, totalLines: 12))
        XCTAssertEqual(userMessagePreview(for: ""), .init(shouldCollapse: false, preview: "", totalLines: 1))
    }

    func testUserMessagePreviewCountsAllLinesAndKeepsFirstTen() {
        let lines = (1...12).map { "Line \($0)" }
        let text = lines.joined(separator: "\r\n") + "\r\n"
        let preview = lines.prefix(10).joined(separator: "\r\n")

        XCTAssertEqual(userMessagePreview(for: text), .init(shouldCollapse: true, preview: preview, totalLines: 13))
    }

    func testUserMessagePreviewKeepsWholeCharactersAndHonorsCustomLimits() {
        let character = "👩🏽‍💻"
        let text = String(repeating: character, count: 651) + "\n\nend"

        XCTAssertEqual(userMessagePreview(for: text), .init(
            shouldCollapse: true, preview: String(repeating: character, count: 500), totalLines: 3
        ))
        XCTAssertEqual(userMessagePreview(for: "One\nTwo", maxLines: 1), .init(
            shouldCollapse: true, preview: "One", totalLines: 2
        ))
        XCTAssertEqual(userMessagePreview(for: "abc", maxChars: 2), .init(
            shouldCollapse: true, preview: "ab", totalLines: 1
        ))
    }

    func testUserPreviewCacheReusesThePreviewAndKeepsLimitsAndSourceBytesSeparate() {
        let cache = ChatMarkdownCache()
        let text = String(repeating: "é long line of a prompt\n", count: 200)
        var first = cache.userPreview(for: text).preview
        var second = cache.userPreview(for: text).preview
        first.withUTF8 { lhs in
            second.withUTF8 { rhs in XCTAssertEqual(lhs.baseAddress, rhs.baseAddress) }
        }
        XCTAssertEqual(cache.userPreview(for: text, maxLines: 2, maxChars: 8).preview, "é long l")
        let decomposed = text.decomposedStringWithCanonicalMapping
        XCTAssertEqual(text, decomposed)
        XCTAssertFalse(cache.userPreview(for: decomposed).preview.utf8.elementsEqual(first.utf8))
        cache.clear()
        XCTAssertEqual(cache.userPreview(for: text).preview, first)
    }

    func testParserCachesRetain450EntriesAndEvictTheLeastRecentlyUsed() {
        let cache = ChatMarkdownCache()
        assertLRURetention { cache.document(for: "# Section \($0)").blocks }
        assertLRURetention { cache.citations(for: "`src/File\($0).swift:12`") }
        assertLRURetention { cache.mediaLinks(for: "https://example.com/report\($0).pdf") }
        assertLRURetention { cache.codeTokens(for: "let answer = \($0)", language: "swift") }
    }

    func testRenderedDocumentsRetain1024SourceAndAppearancePairs() {
        let cache = ChatMarkdownCache(linkify: { AttributedString($0) })
        assertLRURetention(capacity: 1024) { index in
            cache.renderedDocument(for: "> Quoted reply \(index / 2)", dark: index.isMultiple(of: 2)).segments
        }
    }

    func testRenderedDocumentMergesProseAndPreservesInlineAttributesAndArtifacts() {
        let cache = ChatMarkdownCache()
        let source = """
        # Summary

        Read **this** [report](https://example.com/report.pdf).

        - Start
          1. See `src/Agent.swift:12`

        > First *line*
        > Second line

        ---

        ```swift
        let value = 1
        ```

        ## Results

        More text in `src/Report.swift:4-8`.

        Key | Value
        --- | ---
        A | B

        Done.
        """

        let rendered = cache.renderedDocument(for: source, dark: false)
        XCTAssertEqual(rendered.segments.count, 5)
        guard rendered.segments.count == 5,
              case .prose(let first) = rendered.segments[0],
              case .prose(let second) = rendered.segments[2],
              case .prose(let last) = rendered.segments[4] else {
            return XCTFail("Expected three prose segments around the code and table")
        }
        XCTAssertEqual(String(first.characters), """
        Summary

        Read this report.

        • Start
          1. See src/Agent.swift:12

        │ First line
        │ Second line

        ──────────
        """)
        XCTAssertEqual(first.runs.first?.swiftUI.font, .title3.bold())
        XCTAssertEqual(second.runs.first?.swiftUI.font, .headline.bold())
        XCTAssertTrue(first.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
        XCTAssertEqual(first.runs.compactMap(\.link), [
            URL(string: "https://example.com/report.pdf")!, ChatLink.fileURL("src/Agent.swift:12")!,
        ])
        let palette = Palette(dark: false)
        XCTAssertTrue(first.runs.contains { $0.swiftUI.foregroundColor == palette.secondary })
        XCTAssertEqual(first.runs.last?.swiftUI.foregroundColor, palette.secondary.opacity(0.65))
        XCTAssertEqual(rendered.segments[1], .code(language: "swift", value: "let value = 1"))
        XCTAssertEqual(String(second.characters), "Results\n\nMore text in src/Report.swift:4-8.")
        XCTAssertEqual(rendered.segments[3], .table(headers: ["Key", "Value"], rows: [["A", "B"]]))
        XCTAssertEqual(String(last.characters), "Done.")
        XCTAssertEqual(rendered.citations.map(\.displayLabel), ["Agent.swift:12", "Report.swift:4-8"])
        XCTAssertEqual(rendered.mediaLinks.map(\.title), ["report.pdf"])
        XCTAssertTrue(sharesStorage(rendered.segments, cache.renderedDocument(for: source, dark: false).segments))
        XCTAssertNotEqual(rendered, cache.renderedDocument(for: source, dark: true))
    }

    func testRenderedDocumentHasNoEmptyProseAroundConsecutiveCodeAndTable() {
        let cache = ChatMarkdownCache()
        XCTAssertEqual(cache.renderedDocument(for: " \n\n", dark: false).segments, [])
        XCTAssertEqual(cache.renderedDocument(for: "```text\n\n```\nA | B\n--- | ---", dark: false).segments, [
            .code(language: "text", value: ""),
            .table(headers: ["A", "B"], rows: []),
        ])
    }

    func testHighlightedCodeMatchesCardColorsAndSeparatesLanguageAndAppearance() {
        let cache = ChatMarkdownCache()
        let text = "let value = 42\n\n// comment"
        let light = cache.highlightedCode(for: text, language: "swift", dark: false)
        let dark = cache.highlightedCode(for: text, language: "swift", dark: true)
        let plain = cache.highlightedCode(for: text, language: "text", dark: false)
        XCTAssertEqual(String(light.characters), text)
        XCTAssertEqual(light.runs.first?.swiftUI.foregroundColor, Color(hex: 0xcf222e))
        XCTAssertEqual(dark.runs.first?.swiftUI.foregroundColor, Color(hex: 0xff7b72))
        XCTAssertEqual(light.runs.first?.swiftUI.font, .system(.footnote, design: .monospaced).weight(.semibold))
        XCTAssertEqual(light.runs.last?.swiftUI.foregroundColor, Palette(dark: false).secondary)
        XCTAssertEqual(plain.runs.first?.swiftUI.foregroundColor, Palette(dark: false).ink)
        XCTAssertNil(plain.runs.first?.swiftUI.font)
        XCTAssertEqual(cache.highlightedCode(for: "", language: "swift", dark: false), AttributedString(" "))

        let diff = cache.highlightedCode(for: "@@ -1 +1 @@\n-old\n+new", language: "diff", dark: true)
        let palette = Palette(dark: true)
        XCTAssertEqual(diff.runs.compactMap { $0.swiftUI.foregroundColor }, [palette.need, palette.bad, palette.ok])
    }

    func testHighlightedCodeCacheHitSkipsTokenLookup() {
        let cache = ChatMarkdownCache()
        let text = "let cached = 1"
        let highlighted = cache.highlightedCode(for: text, language: "swift", dark: false)
        let initialTokens = cache.codeTokens(for: text, language: "swift")
        for index in 1..<512 { _ = cache.codeTokens(for: "let value = \(index)", language: "swift") }

        XCTAssertEqual(cache.highlightedCode(for: text, language: "swift", dark: false), highlighted)
        _ = cache.codeTokens(for: "let extra = 0", language: "swift")
        // A token lookup on the highlighted cache hit would have promoted the original tokens.
        XCTAssertFalse(sharesStorage(initialTokens, cache.codeTokens(for: text, language: "swift")))
    }

    func testDecodedImagesReuseIdentitiesAndEvictAt64Entries() throws {
        let cache = ChatMarkdownCache()
        let white = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg=="
        let black = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="

        let fallback = try XCTUnwrap(cache.decodedImage(base64: white, cacheKey: ""))
        XCTAssertEqual(fallback.size.width, 1)
        XCTAssertTrue(cache.decodedImage(base64: white, cacheKey: "") === fallback)
        XCTAssertFalse(cache.decodedImage(base64: black, cacheKey: "") === fallback)
        XCTAssertNil(cache.decodedImage(base64: "bad Base64", cacheKey: "invalid"))
        XCTAssertNil(cache.decodedImage(base64: "YWJj", cacheKey: "not an image"))

        cache.clear()
        let first = try XCTUnwrap(cache.decodedImage(base64: white, cacheKey: "0"))
        let second = try XCTUnwrap(cache.decodedImage(base64: black, cacheKey: "1"))
        for index in 2..<64 { _ = cache.decodedImage(base64: white, cacheKey: String(index)) }
        XCTAssertTrue(cache.decodedImage(base64: white, cacheKey: "0") === first)
        _ = cache.decodedImage(base64: black, cacheKey: "64")
        XCTAssertTrue(cache.decodedImage(base64: white, cacheKey: "0") === first)
        let reloaded = try XCTUnwrap(cache.decodedImage(base64: black, cacheKey: "1"))
        XCTAssertFalse(reloaded === second)
        cache.clear()
        XCTAssertFalse(cache.decodedImage(base64: white, cacheKey: "0") === first)
    }

    func testPrewarmBuildsOffMainAndPublishesRenderedDocumentAndParserResults() async {
        let renders = Mutex<[Bool]>([])
        let cache = ChatMarkdownCache { source in
            renders.withLock { $0.append(Thread.isMainThread) }
            return ChatLink.markdownText(source)
        }
        let source = "Read `src/Agent.swift:12` and https://example.com/report.pdf."

        let warmup = cache.prewarm(sources: [source, source], dark: true)
        let duplicate = cache.prewarm(sources: [source], dark: true)
        await warmup.value
        await duplicate.value
        await cache.prewarm(sources: [source], dark: true).value

        let rendered = cache.renderedDocument(for: source, dark: true)
        XCTAssertEqual(renders.withLock { $0 }, [false])
        XCTAssertEqual(rendered, ChatMarkdownCache().renderedDocument(for: source, dark: true))
        XCTAssertTrue(sharesStorage(rendered.citations, cache.citations(for: source)))
        XCTAssertTrue(sharesStorage(rendered.mediaLinks, cache.mediaLinks(for: source)))
    }

    func testClearDiscardsInFlightPrewarmResults() async {
        let started = expectation(description: "Background linkification started")
        let resume = DispatchSemaphore(value: 0)
        let cache = ChatMarkdownCache { source in
            if Thread.isMainThread { return AttributedString("Fresh") }
            started.fulfill()
            _ = resume.wait(timeout: .now() + 3)
            return AttributedString(source)
        }

        let task = cache.prewarm(sources: ["Reply"], dark: false)
        await fulfillment(of: [started], timeout: 2)
        cache.clear()
        resume.signal()
        await task.value

        XCTAssertEqual(cache.renderedDocument(for: "Reply", dark: false).segments, [.prose(AttributedString("Fresh"))])
    }

    func testSessionHUDTracksVisibleAnchorsAndStepsFromTheSelectedAnchor() {
        let hud = ChatScrollHUDState()
        let anchors = ChatOutline.jumpAnchors(in: (0..<3).map { index in
            AgentTranscriptEntry(["id": .string("u\(index)"), "kind": "user", "text": "Question"])
        })
        hud.updateAtBottom(false)
        hud.updateVisibleBlockIDs(
            ["unknown", "answer", "u2", "u2"], anchorIndexByID: ["u2": 2],
            insertionByBlockID: ["answer": 1, "u2": 2]
        )
        XCTAssertEqual(hud.visibleAnchorIndices, [2])
        XCTAssertEqual(hud.topVisibleAnchorInsertionIndex, 1)
        XCTAssertEqual(hud.anchorState(anchorCount: anchors.count).currentIndex, 2)

        XCTAssertEqual(hud.step(direction: -1, anchors: anchors), .scrollToAnchor(index: 1, entryID: "u1"))
        XCTAssertEqual(hud.jumpAnchorIndex, 1)
        XCTAssertFalse(hud.following)
        XCTAssertEqual(hud.step(direction: -1, anchors: anchors), .scrollToAnchor(index: 0, entryID: "u0"))
        XCTAssertEqual(hud.step(direction: -1, anchors: anchors), .none)
        XCTAssertEqual(hud.step(direction: 1, anchors: anchors), .scrollToAnchor(index: 1, entryID: "u1"))
        XCTAssertEqual(hud.step(direction: 1, anchors: anchors), .scrollToAnchor(index: 2, entryID: "u2"))
        XCTAssertEqual(hud.step(direction: 1, anchors: anchors), .scrollToBottom)
        XCTAssertNil(hud.jumpAnchorIndex)
        XCTAssertTrue(hud.following)
        XCTAssertFalse(hud.atBottom)

        hud.updateVisibleBlockIDs(["answer"], anchorIndexByID: [:], insertionByBlockID: ["answer": 1])
        XCTAssertTrue(hud.visibleAnchorIndices.isEmpty)
        XCTAssertEqual(hud.step(direction: -1, anchors: anchors), .scrollToAnchor(index: 0, entryID: "u0"))
        hud.resetForScrollToBottom()
        XCTAssertNil(hud.jumpAnchorIndex)
        XCTAssertTrue(hud.following)
        hud.updateVisibleBlockIDs([], anchorIndexByID: [:], insertionByBlockID: [:])
        XCTAssertNil(hud.topVisibleAnchorInsertionIndex)
        XCTAssertEqual(hud.step(direction: 1, anchors: []), .none)
        XCTAssertFalse(hud.anchorState(anchorCount: 0).canStepDown)
    }

    func testSessionHUDIgnoresDuplicateMeasurementsAndObservesUserIntent() {
        let hud = ChatScrollHUDState()
        let changes = Mutex(0)
        withObservationTracking {
            _ = hud.anchorState(anchorCount: 3)
            _ = hud.following
            _ = hud.userScrolling
        } onChange: {
            changes.withLock { $0 += 1 }
        }
        hud.updateVisibleBlockIDs(["unknown"], anchorIndexByID: [:], insertionByBlockID: [:])
        hud.updateAtBottom(true)
        hud.updateScrollPhase(isScrolling: true)
        XCTAssertEqual(changes.withLock { $0 }, 0)

        hud.updateAtBottom(false)
        XCTAssertEqual(changes.withLock { $0 }, 1)
        XCTAssertFalse(hud.atBottom)
        XCTAssertFalse(hud.following)
        hud.updateScrollPhase(isScrolling: false)
        hud.jumpAnchorIndex = 1
        hud.updateScrollPhase(isScrolling: true)
        XCTAssertTrue(hud.userScrolling)
        XCTAssertNil(hud.jumpAnchorIndex)
        hud.updateAtBottom(true)
        XCTAssertTrue(hud.atBottom)
        XCTAssertTrue(hud.following)
    }

    func testDailyHUDPreservesFollowingDuringProgrammaticScrollAndHistoryPaging() {
        let hud = DailyChatScrollHUDState()
        let changes = Mutex(0)
        withObservationTracking {
            _ = hud.atBottom
            _ = hud.following
            _ = hud.userScrolling
        } onChange: {
            changes.withLock { $0 += 1 }
        }
        hud.updateAtBottom(true, paging: false)
        hud.userScrolling = true
        hud.userScrolling = false
        XCTAssertEqual(changes.withLock { $0 }, 0)

        hud.updateAtBottom(false, paging: false)
        XCTAssertEqual(changes.withLock { $0 }, 1)
        XCTAssertFalse(hud.atBottom)
        XCTAssertTrue(hud.following)
        hud.userScrolling = true
        hud.updateAtBottom(false, paging: true)
        XCTAssertTrue(hud.following)
        hud.updateAtBottom(false, paging: false)
        XCTAssertFalse(hud.following)

        hud.userScrolling = false
        hud.updateAtBottom(true, paging: true)
        XCTAssertTrue(hud.atBottom)
        XCTAssertFalse(hud.following)
        hud.updateAtBottom(true, paging: false)
        XCTAssertFalse(hud.following)
        hud.userScrolling = true
        hud.updateAtBottom(true, paging: false)
        XCTAssertTrue(hud.following)
    }

    func testDailyDisclosurePauseDoesNotOverrideManualRailJump() {
        let hud = DailyChatScrollHUDState()
        hud.didResizeDisclosure(atBottom: false)
        XCTAssertFalse(hud.following)
        hud.didResizeDisclosure(atBottom: true)
        XCTAssertTrue(hud.following)
        hud.didResizeDisclosure(atBottom: false)
        hud.jump(follow: false)
        hud.didResizeDisclosure(atBottom: true)
        XCTAssertFalse(hud.following)
        hud.jump(follow: true)
        XCTAssertTrue(hud.following)
    }

    func testClearDiscardsParserAndRenderedResultsAndAllowsRepopulation() {
        let cache = ChatMarkdownCache()
        let source = "`src/Agent.swift:12` https://example.com/report.pdf"
        let code = "let answer = 42"
        let blocks = cache.document(for: source).blocks
        let citations = cache.citations(for: source)
        let links = cache.mediaLinks(for: source)
        let tokens = cache.codeTokens(for: code, language: "swift")
        let rendered = cache.renderedDocument(for: source, dark: false)

        cache.clear()

        let reloadedBlocks = cache.document(for: source).blocks
        let reloadedCitations = cache.citations(for: source)
        let reloadedLinks = cache.mediaLinks(for: source)
        let reloadedTokens = cache.codeTokens(for: code, language: "swift")

        XCTAssertEqual(reloadedBlocks, blocks)
        XCTAssertEqual(reloadedCitations, citations)
        XCTAssertEqual(reloadedLinks, links)
        XCTAssertEqual(reloadedTokens, tokens)
        XCTAssertFalse(sharesStorage(reloadedBlocks, blocks))
        XCTAssertFalse(sharesStorage(reloadedCitations, citations))
        XCTAssertFalse(sharesStorage(reloadedLinks, links))
        XCTAssertFalse(sharesStorage(reloadedTokens, tokens))
        let reloadedRendered = cache.renderedDocument(for: source, dark: false)
        XCTAssertEqual(reloadedRendered, rendered)
        XCTAssertFalse(sharesStorage(reloadedRendered.segments, rendered.segments))
        XCTAssertTrue(sharesStorage(reloadedBlocks, cache.document(for: source).blocks))
        XCTAssertTrue(sharesStorage(reloadedCitations, cache.citations(for: source)))
        XCTAssertTrue(sharesStorage(reloadedLinks, cache.mediaLinks(for: source)))
        XCTAssertTrue(sharesStorage(reloadedTokens, cache.codeTokens(for: code, language: "swift")))
    }

    func testWakeInterruptsSleepWithoutCancellingThePoller() async {
        let model = AgentSessionModel()
        let waiting = expectation(description: "Polling delay started")
        let resumed = expectation(description: "Poller resumed")
        let poller = Task {
            waiting.fulfill()
            await model.sleepOrWake(for: .seconds(5))
            XCTAssertFalse(Task.isCancelled)
            resumed.fulfill()
        }
        defer { poller.cancel() }

        await fulfillment(of: [waiting], timeout: 1)
        model.wake()
        await fulfillment(of: [resumed], timeout: 0.4)
    }

    func testWakeBeforeSleepSurvivesAndIsConsumedOnce() async {
        let model = AgentSessionModel()
        let firstResumed = expectation(description: "Pending wake skipped the first delay")
        let secondResumed = expectation(description: "Second delay waited for its own wake")
        var didFinishSecondWait = false
        let poller = Task {
            await model.sleepOrWake(for: .seconds(5))
            firstResumed.fulfill()
            await model.sleepOrWake(for: .seconds(5))
            didFinishSecondWait = true
            secondResumed.fulfill()
        }
        defer { poller.cancel() }

        model.wake()
        await fulfillment(of: [firstResumed], timeout: 0.4)
        XCTAssertFalse(didFinishSecondWait)
        model.wake()
        await fulfillment(of: [secondResumed], timeout: 0.4)
    }

    func testCancellingThePollerEndsItsSleep() async {
        let model = AgentSessionModel()
        let waiting = expectation(description: "Polling delay started")
        let cancelled = expectation(description: "Cancelled poller exited its delay")
        let poller = Task {
            waiting.fulfill()
            await model.sleepOrWake(for: .seconds(5))
            XCTAssertTrue(Task.isCancelled)
            cancelled.fulfill()
        }

        await fulfillment(of: [waiting], timeout: 1)
        poller.cancel()
        await fulfillment(of: [cancelled], timeout: 0.4)
    }

    func testCachedBlocksAndAnchorsFollowAppendAndReset() throws {
        let model = AgentSessionModel()
        let first: JSONValue = ["id": "u1", "kind": "user", "text": "First\n question"]
        let reply: JSONValue = ["id": "a1", "kind": "assistant", "text": "Answer"]
        let second: JSONValue = ["id": "u2", "kind": "user", "text": "Next question"]

        XCTAssertTrue(model.cachedBlocks.isEmpty)
        XCTAssertTrue(model.cachedJumpAnchors.isEmpty)
        try model.transcript.apply(page(cursor: "1", events: [first, reply]))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["u1", "a1"])
        XCTAssertEqual(model.cachedJumpAnchors.map(\.preview), ["First question"])

        try model.transcript.apply(page(cursor: "2", events: [second]))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["u1", "a1", "u2"])
        XCTAssertEqual(model.cachedJumpAnchors.map(\.entryID), ["u1", "u2"])
        XCTAssertEqual(model.cachedJumpAnchors.map(\.index), [0, 2])

        try model.transcript.apply(page(identity: "replacement", cursor: "3", events: [second]))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["u2"])
        XCTAssertEqual(model.cachedJumpAnchors.map(\.index), [0])
        model.transcript = AgentTranscript()
        XCTAssertTrue(model.cachedBlocks.isEmpty)
        XCTAssertTrue(model.cachedJumpAnchors.isEmpty)
    }

    func testCachedProjectionsSkipUnchangedEntriesAndCaptureAnEarlierToolResult() throws {
        let model = AgentSessionModel()
        let user: JSONValue = ["id": "u1", "kind": "user", "text": "Run the check"]
        let tool: JSONValue = ["id": "t1", "kind": "tool", "name": "Read", "callID": "call1", "text": "input"]
        let reply: JSONValue = ["id": "a1", "kind": "assistant", "text": "Checking"]
        try model.transcript.apply(page(cursor: "1", events: [user, tool, reply]))
        let blocks = model.cachedBlocks
        let anchors = model.cachedJumpAnchors

        try model.transcript.apply(page(cursor: "2", state: "working", events: [reply]))
        XCTAssertEqual(model.transcript.cursor, "2")
        XCTAssertEqual(model.transcript.state, "working")
        XCTAssertTrue(sharesStorage(blocks, model.cachedBlocks))
        XCTAssertTrue(sharesStorage(anchors, model.cachedJumpAnchors))

        let result: JSONValue = ["id": "r1", "kind": "result", "callID": "call1", "text": "denied", "failed": true]
        try model.transcript.apply(page(cursor: "3", events: [result]))
        XCTAssertEqual(model.cachedBlocks.map(\.id), blocks.map(\.id))
        XCTAssertEqual(model.cachedJumpAnchors, anchors)
        guard case .process(let process)? = model.cachedBlocks.dropFirst().first,
              case .tool(let call)? = process.items.first else {
            return XCTFail("Expected a grouped tool call")
        }
        XCTAssertEqual(call.result?.text, "denied")
        XCTAssertTrue(ChatRowsEngine.isToolRowFailed(call))
    }

    func testToolRunProjectionUpdatesThePlanDockAndIndexesEveryTarget() async throws {
        let model = AgentSessionModel()
        let calls: [JSONValue] = (0..<58).map { index in
            ["id": .string("t\(index)"), "kind": "tool", "name": "Read", "callID": .string("c\(index)"),
             "text": .string(#"{"file_path":"/repo/file-\#(index % 11).swift"}"#)]
        }
        var events: [JSONValue] = [["id": "u", "kind": "user", "text": "Inspect"]]
        events.append(contentsOf: calls.prefix(55))
        events.append(["id": "plan", "kind": "tool", "name": "TodoWrite",
                       "text": #"{"todos":[{"content":"Inspect","status":"in_progress"}]}"#])
        events.append(contentsOf: calls.suffix(3))

        try await model.applyTranscriptPage(page(cursor: "1", state: "working", events: events))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["u", "process:u"])
        for key in ["t54", "t57", "plan", "process:u"] {
            XCTAssertEqual(model.cachedBlockIndexByID[key], 1)
        }
        XCTAssertNil(model.cachedBlockIndexByID["plan:plan"])
        XCTAssertEqual(model.planSteps, [.init(title: "Inspect", status: "in_progress")])
        XCTAssertEqual(model.cachedAnchorInsertionIndexByBlockID["process:u"], 1)
        let running = try XCTUnwrap(model.tailProcess(cwd: "/repo"))
        XCTAssertEqual(running.toolCount, 59)
        XCTAssertTrue(running.running)
        let revision = model.transcriptEntriesRevision
        try await model.applyTranscriptPage(page(cursor: "2", events: []))
        XCTAssertEqual(model.transcriptEntriesRevision, revision)
        XCTAssertEqual(model.tailProcess(cwd: "/repo")?.running, false)

        let result: JSONValue = ["id": "r", "kind": "result", "callID": "c56", "text": "missing", "failed": true]
        let next: JSONValue = ["id": "next", "kind": "user", "text": "Continue"]
        try await model.applyTranscriptPage(page(cursor: "3", state: "working", events: [result, next]))
        XCTAssertEqual(model.transcriptEntriesRevision, revision + 1)
        XCTAssertEqual(model.cachedAnchorIndexByID["next"], 1)
        guard case .process(let settled) = model.cachedBlocks[1] else { return XCTFail("lost group") }
        XCTAssertFalse(settled.running)
        XCTAssertEqual(settled.failedCount, 1)
        XCTAssertFalse(settled.lastToolFailed)
        XCTAssertEqual(model.tailProcess(cwd: nil)?.id, "process:next")
        try await model.applyTranscriptPage(page(identity: "new", cursor: "1", events: []))
        XCTAssertTrue(model.cachedBlockIndexByID.isEmpty)
        XCTAssertTrue(model.cachedAnchorIndexByID.isEmpty)
        XCTAssertNil(model.tailProcess(cwd: nil))
    }

    func testCachedChoicePromptFollowsTheLastTranscriptEntry() throws {
        let model = AgentSessionModel()
        let first: JSONValue = ["id": "a1", "kind": "assistant", "text": "Choose a mode:\n1. Inspect\n2. Apply"]
        let user: JSONValue = ["id": "u1", "kind": "user", "text": first["text"]]
        let second: JSONValue = ["id": "a2", "kind": "assistant", "text": "Pick a format:\n1. JSON\n2. Text"]
        let reply: JSONValue = ["id": "a3", "kind": "assistant", "text": "Done"]

        XCTAssertNil(model.cachedChoicePrompt)
        try model.transcript.apply(page(cursor: "1", events: [first]))
        let firstPrompt = try XCTUnwrap(model.cachedChoicePrompt)
        XCTAssertEqual(firstPrompt.title, "Choose a mode:")
        XCTAssertEqual(firstPrompt.options.map(\.label), ["Inspect", "Apply"])

        try model.transcript.apply(page(cursor: "2", state: "working", events: [first]))
        XCTAssertEqual(model.cachedChoicePrompt, firstPrompt)

        try model.transcript.apply(page(cursor: "3", events: [user]))
        XCTAssertNil(model.cachedChoicePrompt)
        try model.transcript.apply(page(cursor: "4", events: [second]))
        XCTAssertEqual(model.cachedChoicePrompt?.title, "Pick a format:")
        XCTAssertEqual(model.cachedChoicePrompt?.options.map(\.label), ["JSON", "Text"])

        try model.transcript.apply(page(cursor: "5", events: [reply]))
        XCTAssertNil(model.cachedChoicePrompt)
        try model.transcript.apply(page(identity: "replacement", cursor: "1", events: [first]))
        XCTAssertEqual(model.cachedChoicePrompt, firstPrompt)
        model.transcript = AgentTranscript()
        XCTAssertNil(model.cachedChoicePrompt)
    }

    private func assertLRURetention<Value>(
        capacity: Int = 512, file: StaticString = #filePath, line: UInt = #line, load: (Int) -> [Value]
    ) {
        let retained = (0..<450).map(load)
        for index in retained.indices.reversed() {
            XCTAssertTrue(sharesStorage(retained[index], load(index)), file: file, line: line)
        }
        for index in retained.count..<capacity { _ = load(index) }
        for index in retained.indices {
            XCTAssertTrue(sharesStorage(retained[index], load(index)), file: file, line: line)
        }
        // Refill recency for all entries, then touch the first entry before overflowing.
        for index in retained.count..<capacity { _ = load(index) }
        XCTAssertTrue(sharesStorage(retained[0], load(0)), file: file, line: line)
        _ = load(capacity)
        XCTAssertTrue(sharesStorage(retained[0], load(0)), file: file, line: line)
        XCTAssertFalse(sharesStorage(retained[1], load(1)), file: file, line: line)
    }

    /// A cached nonempty array returns the same copy-on-write storage to each caller.
    private func sharesStorage<Value>(_ first: [Value], _ second: [Value]) -> Bool {
        guard !first.isEmpty, !second.isEmpty else { return false }
        return first.withUnsafeBufferPointer { lhs in
            second.withUnsafeBufferPointer { rhs in lhs.baseAddress == rhs.baseAddress }
        }
    }

    private func page(identity: String = "agent", cursor: String, state: String = "idle", events: [JSONValue]) -> JSONValue {
        ["available": true, "identity": .string(identity), "cursor": .string(cursor), "state": .string(state), "events": .array(events)]
    }
}

extension ChatPerformanceCacheTests {
    func testByteCostEvictsOldestIndependentlyOfEntryLimitAndSkipsOversizedArtifacts() {
        let cache = ChatLRUCache<Int, String>(capacity: 5, byteLimit: 10) { _, value in value.utf8.count }
        cache.store("abcd", for: 1)
        cache.store("efgh", for: 2)
        XCTAssertEqual(cache.cachedValue(for: 1), "abcd")
        cache.store("中文", for: 3)
        XCTAssertNil(cache.cachedValue(for: 2))
        XCTAssertEqual(cache.totalBytes, 10)
        cache.store("oversized payload", for: 4)
        XCTAssertNil(cache.cachedValue(for: 4))
        XCTAssertEqual(cache.totalBytes, 10)
        cache.store("a", for: 1)
        XCTAssertEqual(cache.totalBytes, 7)
        cache.removeAll()
        XCTAssertEqual(cache.totalBytes, 0)
    }

    func testMemoryWarningEvictsMarkdownLayoutsHeightsAndImageCachesSynchronously() async throws {
        let cache = ChatMarkdownCache.shared
        let engine = ChatTextLayoutEngine.shared
        let text = "Long chat \(UUID().uuidString)"
        let height = ChatTextLayoutEngine.HeightKey(blockID: text, contentSignature: 1, widthBucket: 600,
                                                   dark: false, expanded: false)
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg=="
        let photo = try XCTUnwrap(cache.decodedImage(base64: png, cacheKey: text))
        let key = BotImageCache.Key(connection: UUID(), id: text)
        BotImageCache.shared.store(try XCTUnwrap(Data(base64Encoded: png)), for: key)
        let bot = await BotImageCache.shared.image(for: key, pixels: 16) { nil }
        XCTAssertNotNil(bot)
        _ = engine.proseLayout(for: text, width: 300, dark: false, category: .large)
        engine.storeMeasuredHeight(70, forKey: height)
        XCTAssertNotNil(cache.cachedDocument(for: text, dark: false))
        WarmSessionPool().handleMemoryWarning()
        XCTAssertNil(cache.cachedDocument(for: text, dark: false))
        XCTAssertNil(engine.cachedProseLayout(for: text, width: 300, dark: false, category: .large))
        XCTAssertNil(engine.measuredHeight(forKey: height))
        XCTAssertFalse(cache.decodedImage(base64: png, cacheKey: text) === photo)
        let evicted = await BotImageCache.shared.image(for: key, pixels: 16) { nil }
        XCTAssertNil(evicted)
    }

    func testLargeTableWarmsOnlyPreviewAndLaysOutVisibleTilesIncludingLastCell() async throws {
        let calls = Mutex<[String]>([])
        let cache = ChatMarkdownCache { value in
            calls.withLock { $0.append(value) }
            return AttributedString(value)
        }
        let headers = (0..<30).map { "h\($0)" }.joined(separator: "|")
        let separator = Array(repeating: "---", count: 30).joined(separator: "|")
        let rows = (0..<500).map { row in
            (0..<30).map { "r\(row)c\($0)" }.joined(separator: "|")
        }
        let source = ([headers, separator] + rows + ["", "x|y", "---|---", "more|cells"]).joined(separator: "\n")
        let document = await cache.prepareDocument(for: source, dark: false)
        guard case let .table(allHeaders, allRows)? = document?.segments.first else { return XCTFail("Missing table") }
        XCTAssertEqual(allHeaders.count, 30)
        XCTAssertEqual(allRows.last?.last, "r499c29")
        let warmed = calls.withLock { $0 }
        XCTAssertEqual(warmed.count, ChatRenderBudget.tableCells)
        XCTAssertTrue(warmed.contains("r11c7"))
        XCTAssertFalse(warmed.contains("r12c0"))
        XCTAssertFalse(warmed.contains("h8"))
        let layout = ChatTableLayout()
        layout.rows = 501
        layout.columns = 30
        let size = layout.collectionViewContentSize
        let lastRect = CGRect(x: size.width - 390, y: size.height - 500, width: 390, height: 500)
        let visible = try XCTUnwrap(layout.layoutAttributesForElements(in: lastRect))
        XCTAssertLessThan(visible.count, 30)
        XCTAssertEqual(visible.last?.indexPath, IndexPath(item: 29, section: 500))

        // Multiple cards in a prefetch window share a second, aggregate limit.
        let batch = (0..<8).map { index in
            let prefix = "card" + String(index)
            let lines = ([headers, separator] + rows.prefix(12)).enumerated().map { line, value in
                line == 1 ? value : prefix + value.replacingOccurrences(of: "|", with: "|" + prefix)
            }
            return lines.joined(separator: "\n")
        }
        calls.withLock { $0.removeAll() }
        await cache.prewarmWindow(sources: batch, dark: false, priority: .utility, mode: .markdownOnly).value
        XCTAssertEqual(calls.withLock { $0.count }, ChatRenderBudget.tableCellsPerWindow)
    }
}

extension ChatPerformanceCacheTests {
    func testIndependentMediaBudgetsKeepRemainingVideosAfterAPDF() {
        let links = ChatMarkdownCache().mediaLinks(for: """
        https://example.com/first.pdf https://example.com/second.pdf https://example.com/third.pdf
        https://example.com/one.mp4 https://example.com/two.mov https://example.com/three.m4v
        """)
        XCTAssertEqual(ChatRenderBudget.inlineMedia(links).map(\.title), ["first.pdf", "one.mp4", "two.mov"])
    }

    func testMemoryWarningWhilePrefetchingCannotRepopulateLayoutCache() async throws {
        let started = expectation(description: "layout started")
        let resume = DispatchSemaphore(value: 0)
        let cache = ChatMarkdownCache { source in
            started.fulfill()
            _ = resume.wait(timeout: .now() + 3)
            return AttributedString(source)
        }
        let engine = ChatTextLayoutEngine(markdown: cache)
        let job = try XCTUnwrap(engine.prefetch(items: [("id", "in flight")], width: 220, dark: false, category: .large))
        await fulfillment(of: [started], timeout: 2)
        engine.clear()
        cache.clear()
        resume.signal()
        await job.value
        XCTAssertNil(engine.cachedProseLayout(for: "in flight", width: 220, dark: false, category: .large))
        XCTAssertNil(cache.cachedDocument(for: "in flight", dark: false))
    }
}
