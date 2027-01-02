import Foundation
import MoshiCore
import SwiftUI
import UIKit

struct CachedMediaLink: Hashable, Sendable {
    let url: URL
    let title: String
    let isVideo: Bool
}

enum ChatRenderedSegment: Equatable, Sendable {
    case prose(AttributedString)
    case code(language: String, value: String)
    case table(headers: [String], rows: [[String]])
}

struct ChatRenderedListItem: Equatable, Sendable {
    let marker: String
    let depth: Int
    let text: AttributedString
}

enum ChatRenderedProseBlock: Equatable, Sendable {
    case paragraph(AttributedString)
    case heading(level: Int, text: AttributedString)
    case list([ChatRenderedListItem])
    case quote([AttributedString])
    case rule

    var typography: ChatTypography {
        switch self {
        case .paragraph: .body
        case .heading(let level, _): .heading(level)
        case .list: .listItem
        case .quote: .quote
        case .rule: .rule
        }
    }

    fileprivate var estimatedBytes: Int {
        switch self {
        case .paragraph(let text), .heading(_, let text): 128 + text.runs.count * 112
        case .list(let items): items.reduce(64) { $0 + 160 + $1.text.runs.count * 112 }
        case .quote(let lines): lines.reduce(64) { $0 + 128 + $1.runs.count * 112 }
        case .rule: 64
        }
    }
}

enum ChatRenderedBlock: Equatable, Sendable {
    case prose([ChatRenderedProseBlock])
    case code(language: String, value: String)
    case table(headers: [String], rows: [[String]])
}

struct ChatRenderedDocument: Equatable, Sendable {
    let segments: [ChatRenderedSegment]
    let blocks: [ChatRenderedBlock]
    let citations: [FileCitation]
    let mediaLinks: [CachedMediaLink]
}

struct CollapsedUserPreview: Equatable {
    let shouldCollapse: Bool
    let preview: String
    let totalLines: Int
}

@MainActor func userMessagePreview(for text: String, maxLines: Int = 12, maxChars: Int = 650) -> CollapsedUserPreview {
    ChatMarkdownCache.shared.userPreview(for: text, maxLines: maxLines, maxChars: maxChars)
}

private func makeUserMessagePreview(for text: String, maxLines: Int, maxChars: Int) -> CollapsedUserPreview {
    let previewLineLimit = min(maxLines, 10)
    let previewCharLimit = min(maxChars, 500)
    var totalLines = 1
    var totalChars = 0
    var previewChars = 0

    for character in text {
        totalChars += 1
        if character.isNewline { totalLines += 1 }
        if totalLines <= previewLineLimit, totalChars <= previewCharLimit {
            previewChars = totalChars
        }
    }

    let shouldCollapse = totalLines > maxLines || totalChars > maxChars
    return CollapsedUserPreview(
        shouldCollapse: shouldCollapse,
        preview: shouldCollapse ? String(text.prefix(previewChars)) : text,
        totalLines: totalLines
    )
}

final class ChatMarkdownCache: @unchecked Sendable {
    static let shared = ChatMarkdownCache()

    nonisolated private static let mediaURLRegex = try! NSRegularExpression(
        pattern: #"https?://(?:\[[^\s\]]+\])?[^\s()<>\[\]{}"'`，。；！？]+"#,
        options: .caseInsensitive
    )
    nonisolated private static let trailingMediaURLPunctuation = CharacterSet(charactersIn: ".,;!?*")
    private static let inlineMarkdownMarkers = CharacterSet(charactersIn: "*_~`[<&\\\n\r")

    private struct CodeKey: Hashable {
        let code: String
        let language: String
    }

    private struct RenderKey: Hashable, Sendable {
        let source: String
        let dark: Bool
    }

    private struct HighlightKey: Hashable {
        let code: CodeKey
        let dark: Bool
    }

    private struct ProseKey: Hashable {
        let render: RenderKey
        let category: UIContentSizeCategory
    }

    private enum ImageKey: Hashable {
        case provided(String)
        case base64(String)
    }

    private struct UserPreviewKey: Hashable {
        let text: String
        let maxLines: Int
        let maxChars: Int

        static func == (lhs: Self, rhs: Self) -> Bool {
            guard lhs.maxLines == rhs.maxLines, lhs.maxChars == rhs.maxChars else { return false }
            var lhsText = lhs.text
            var rhsText = rhs.text
            return lhsText.withUTF8 { lhsBytes in
                rhsText.withUTF8 { rhsBytes in
                    lhsBytes.count == rhsBytes.count &&
                        (lhsBytes.baseAddress == rhsBytes.baseAddress || lhsBytes.elementsEqual(rhsBytes))
                }
            }
        }

        func hash(into hasher: inout Hasher) {
            hasher.combine(maxLines)
            hasher.combine(maxChars)
            // Keep canonically equivalent prompts with different source bytes separate.
            var source = text
            source.withUTF8 { hasher.combine(bytes: UnsafeRawBufferPointer($0)) }
        }
    }

    // All cache and prewarm bookkeeping access is locked. Rendering and decoding
    // run outside the lock, so a worker cannot block a visible row's cache hit.
    private let lock = NSLock()
    // Charge retained source keys as well as the payload. Text estimates include
    // backing storage and run metadata; shared String buffers may be counted twice.
    private let documents = ChatLRUCache<String, ChatMarkdownDocument>(capacity: 512, byteLimit: 3 << 20) { key, doc in
        key.utf8.count * 2 + doc.blocks.reduce(128) { sum, block in
            switch block {
            case .table(let headers, let rows): sum + 96 + headers.count * 24 + rows.reduce(0) { $0 + 32 + $1.count * 24 }
            case .list(let items): sum + 96 + items.count * 64
            default: sum + 96
            }
        }
    }
    private let fileCitations = ChatLRUCache<String, [FileCitation]>(capacity: 512, byteLimit: 1 << 20) {
        128 + $0.utf8.count * 2 + $1.count * 160
    }
    private let media = ChatLRUCache<String, [CachedMediaLink]>(capacity: 512, byteLimit: 1 << 20) {
        128 + $0.utf8.count * 2 + $1.count * 256
    }
    private let tokens = ChatLRUCache<CodeKey, [[CodeToken]]>(capacity: 512, byteLimit: 2 << 20) { key, lines in
        128 + key.language.utf8.count + key.code.utf8.count * 2 + lines.reduce(0) { $0 + 32 + $1.count * 48 }
    }
    private let linkifiedText = ChatLRUCache<String, AttributedString>(capacity: 2048, byteLimit: 4 << 20) {
        256 + $0.utf8.count * 3 + $1.runs.count * 112
    }
    private let parsedUsers = ChatLRUCache<String, ParsedUserMessage>(capacity: 512, byteLimit: 1 << 20) {
        128 + $0.utf8.count * 2 + $1.attachments.count * 96
    }
    private let userPreviews = ChatLRUCache<UserPreviewKey, CollapsedUserPreview>(capacity: 512, byteLimit: 1 << 20) {
        128 + $0.text.utf8.count + $1.preview.utf8.count
    }
    private let renderedDocuments = ChatLRUCache<RenderKey, ChatRenderedDocument>(capacity: 1024, byteLimit: 6 << 20) { key, doc in
        // Both representations retain prose runs. Code and table payloads share storage.
        let structured = doc.blocks.reduce(0) { sum, block in
            guard case .prose(let blocks) = block else { return sum + 64 }
            return blocks.reduce(sum + 64) { $0 + $1.estimatedBytes }
        }
        return key.source.utf8.count * 4 + structured + doc.segments.reduce(256) { sum, segment in
            switch segment {
            case .prose(let prose): sum + 128 + prose.runs.count * 112
            case .table(let headers, let rows): sum + 96 + headers.count * 24 + rows.reduce(0) { $0 + 32 + $1.count * 24 }
            case .code: sum + 96
            }
        }
    }
    private let highlightedCode = ChatLRUCache<HighlightKey, AttributedString>(capacity: 512, byteLimit: 2 << 20) {
        256 + $0.code.code.utf8.count * 3 + $0.code.language.utf8.count + $1.runs.count * 112
    }
    private let prose = ChatLRUCache<ProseKey, NSAttributedString?>(capacity: 1024, byteLimit: 4 << 20) {
        256 + $0.render.source.utf8.count + ($1?.length ?? 0) * 8
    }
    private let decodedImages = ChatLRUCache<ImageKey, UIImage?>(capacity: 64, byteLimit: 16 << 20) { key, image in
        switch key {
        case .base64(let text), .provided(let text):
            return 128 + text.utf8.count + (image?.cgImage.map { $0.bytesPerRow * $0.height } ?? 0)
        }
    }
    private let linkify: @Sendable (String) -> AttributedString
    private var prewarming: Set<ProseKey> = []
    private var prewarmGeneration = 0

    init(linkify: @escaping @Sendable (String) -> AttributedString = ChatLink.markdownText) {
        self.linkify = linkify
    }

    func document(for source: String) -> ChatMarkdownDocument {
        value(in: documents, for: source) { ChatMarkdownDocument(source) }
    }

    func citations(for source: String) -> [FileCitation] {
        value(in: fileCitations, for: source) { FileCitationParser.extract(from: source) }
    }

    func linkified(for source: String) -> AttributedString {
        linkified(for: source, generation: nil)
    }

    func mediaLinks(for source: String) -> [CachedMediaLink] {
        value(in: media, for: source) { Self.extractMediaLinks(from: source) }
    }

    func codeTokens(for code: String, language: String) -> [[CodeToken]] {
        codeTokens(for: CodeKey(code: code, language: language), generation: nil)
    }

    func userMessage(for text: String) -> ParsedUserMessage {
        value(in: parsedUsers, for: text) { SessionAttachmentParser.parse(text) }
    }

    func codePreview(for code: String) -> CollapsedUserPreview {
        userPreview(for: code, maxLines: 24, maxChars: 1_800)
    }

    func userPreview(for text: String, maxLines: Int = 12, maxChars: Int = 650) -> CollapsedUserPreview {
        let key = UserPreviewKey(text: text, maxLines: maxLines, maxChars: maxChars)
        return value(in: userPreviews, for: key) {
            makeUserMessagePreview(for: text, maxLines: maxLines, maxChars: maxChars)
        }
    }

    func cachedDocument(for source: String, dark: Bool) -> ChatRenderedDocument? {
        lock.withLock { renderedDocuments.cachedValue(for: RenderKey(source: source, dark: dark)) }
    }

    @concurrent func prepareDocument(for source: String, dark: Bool) async -> ChatRenderedDocument? {
        var cells = ChatRenderBudget.tableCells
        return prewarmMarkdown(for: source, dark: dark, cells: &cells)
    }

    func prewarmMarkdown(for source: String, dark: Bool, cells: inout Int) -> ChatRenderedDocument? {
        guard !Task.isCancelled else { return nil }
        let key = RenderKey(source: source, dark: dark)
        let generation = lock.withLock { prewarmGeneration }
        let document = renderedDocument(for: key, generation: generation)
        // A memory warning may invalidate warming, but the visible card still
        // needs this result. Its SwiftUI task will only restart if the key changes.
        _ = prepareSegments(document, dark: dark, generation: generation, cells: &cells)
        return Task.isCancelled ? nil : document
    }

    func renderedDocument(for source: String, dark: Bool) -> ChatRenderedDocument {
        renderedDocument(for: RenderKey(source: source, dark: dark), generation: nil)
    }

    func highlightedCode(for text: String, language: String, dark: Bool) -> AttributedString {
        highlightedCode(for: HighlightKey(code: CodeKey(code: text, language: language), dark: dark), generation: nil)
    }

    func proseAttributedString(
        for source: String, dark: Bool, category: UIContentSizeCategory
    ) -> NSAttributedString? {
        let key = ProseKey(render: RenderKey(source: source, dark: dark), category: category)
        return proseAttributedString(for: key, generation: nil)
    }

    /// Supply a key that identifies the image contents, or an empty key to use the Base64 payload.
    func decodedImage(base64: String, cacheKey: String) -> UIImage? {
        let key: ImageKey = cacheKey.isEmpty ? .base64(base64) : .provided(cacheKey)
        return value(in: decodedImages, for: key) {
            guard let data = Data(base64Encoded: base64) else { return nil }
            return UIImage(data: data)
        }
    }

    @MainActor @discardableResult
    func prewarm(sources: [String], dark: Bool) -> Task<Void, Never> {
        prewarmWindow(sources: sources, dark: dark, priority: .userInitiated)
    }

    enum PrewarmMode: Sendable { case markdownOnly, nativeProseLayout }

    /// Supply the nearest rows first. The returned task can cancel this window.
    @MainActor @discardableResult
    func prewarmWindow(sources: [String], dark: Bool, priority: TaskPriority,
                       mode: PrewarmMode = .nativeProseLayout) -> Task<Void, Never> {
        let category = UIApplication.shared.preferredContentSizeCategory
        let (generation, pending) = lock.withLock {
            var pending: [ProseKey] = []
            for source in sources {
                let key = ProseKey(render: RenderKey(source: source, dark: dark), category: category)
                if mode == .markdownOnly {
                    guard renderedDocuments.cachedValue(for: key.render) == nil else { continue }
                } else if prose.cachedValue(for: key) != nil { continue }
                if prewarming.insert(key).inserted { pending.append(key) }
                if pending.count == 60 { break }
            }
            return (prewarmGeneration, pending)
        }

        return Task.detached(priority: priority) { [weak self] in
            guard let self else { return }
            defer {
                self.lock.withLock {
                    if self.prewarmGeneration == generation { self.prewarming.subtract(pending) }
                }
            }
            var cells = ChatRenderBudget.tableCellsPerWindow
            for key in pending {
                guard !Task.isCancelled,
                      self.lock.withLock({ self.prewarmGeneration == generation }) else { return }
                if mode == .markdownOnly {
                    let rendered = self.renderedDocument(for: key.render, generation: generation)
                    _ = self.prepareSegments(rendered, dark: key.render.dark, generation: generation, cells: &cells)
                } else {
                    _ = self.prewarmSource(for: key, generation: generation, cells: &cells)
                }
            }
        }
    }

    /// Width-independent work shared by the chat window and the layout prefetcher.
    func prewarmSource(for source: String, dark: Bool, category: UIContentSizeCategory, cells: inout Int) -> NSAttributedString? {
        let key = ProseKey(render: RenderKey(source: source, dark: dark), category: category)
        let generation = lock.withLock { prewarmGeneration }
        return prewarmSource(for: key, generation: generation, cells: &cells)
    }

    func clear() {
        lock.withLock {
            prewarmGeneration += 1
            prewarming.removeAll()
            documents.removeAll()
            fileCitations.removeAll()
            media.removeAll()
            tokens.removeAll()
            linkifiedText.removeAll()
            parsedUsers.removeAll()
            userPreviews.removeAll()
            renderedDocuments.removeAll()
            highlightedCode.removeAll()
            prose.removeAll()
            decodedImages.removeAll()
        }
    }

    private func value<Key: Hashable, Value>(
        in cache: ChatLRUCache<Key, Value>, for key: Key, generation: Int? = nil, makeValue: () -> Value
    ) -> Value {
        let (current, cached) = lock.withLock { (prewarmGeneration, cache.cachedValue(for: key)) }
        if let cached { return cached }
        let built = makeValue()
        let bytes = cache.estimate(key, built)
        return lock.withLock {
            guard prewarmGeneration == (generation ?? current), !Task.isCancelled else { return built }
            if let existing = cache.cachedValue(for: key) { return existing }
            cache.store(built, for: key, bytes: bytes)
            return built
        }
    }

    private func renderedDocument(for key: RenderKey, generation: Int?) -> ChatRenderedDocument {
        value(in: renderedDocuments, for: key, generation: generation) {
            let document = value(in: documents, for: key.source, generation: generation) {
                ChatMarkdownDocument(key.source)
            }
            let content = Self.renderContent(from: document, dark: key.dark) {
                linkified(for: $0, generation: generation)
            }
            return ChatRenderedDocument(
                segments: content.segments,
                blocks: content.blocks,
                citations: value(in: fileCitations, for: key.source, generation: generation) {
                    FileCitationParser.extract(from: key.source)
                },
                mediaLinks: value(in: media, for: key.source, generation: generation) {
                    Self.extractMediaLinks(from: key.source)
                }
            )
        }
    }

    private func linkified(for source: String, generation: Int?) -> AttributedString {
        value(in: linkifiedText, for: source, generation: generation) {
            // Skip parsing long plain text. ChatLink bounds its bare-path scan
            // separately so explicit links and formatting survive in long replies.
            if source.utf8.count > 8_000, source.rangeOfCharacter(from: Self.inlineMarkdownMarkers) == nil {
                return AttributedString(source)
            }
            return linkify(source)
        }
    }

    private func codeTokens(for key: CodeKey, generation: Int?) -> [[CodeToken]] {
        value(in: tokens, for: key, generation: generation) {
            CodeHighlighter.tokenize(key.code, language: key.language)
        }
    }

    private func highlightedCode(for key: HighlightKey, generation: Int?) -> AttributedString {
        value(in: highlightedCode, for: key, generation: generation) {
            guard !key.code.code.isEmpty else { return AttributedString(" ") }

            let palette = Palette(dark: key.dark)
            var result = AttributedString()
            for (lineIndex, tokens) in codeTokens(for: key.code, generation: generation).enumerated() {
                if lineIndex > 0 { result.append(AttributedString("\n")) }
                for token in tokens {
                    var part = AttributedString(token.text)
                    part.swiftUI.foregroundColor = Self.tokenColor(token.kind, palette: palette)
                    if token.kind == .keyword || token.kind == .diffHeader {
                        part.swiftUI.font = .system(.footnote, design: .monospaced).weight(.semibold)
                    }
                    result.append(part)
                }
            }
            return result
        }
    }

    private func proseAttributedString(
        for key: ProseKey, generation: Int?, rendered: ChatRenderedDocument? = nil
    ) -> NSAttributedString? {
        value(in: prose, for: key, generation: generation) {
            let rendered = rendered ?? renderedDocument(for: key.render, generation: generation)
            return ChatTextLayoutEngine.makeProseAttributedString(
                from: rendered, dark: key.render.dark,
                traitCollection: UITraitCollection(preferredContentSizeCategory: key.category)
            )
        }
    }

    private func prewarmSource(for key: ProseKey, generation: Int, cells: inout Int) -> NSAttributedString? {
        let rendered = renderedDocument(for: key.render, generation: generation)
        guard prepareSegments(rendered, dark: key.render.dark, generation: generation, cells: &cells) else { return nil }
        return proseAttributedString(for: key, generation: generation, rendered: rendered)
    }

    private func prepareSegments(_ rendered: ChatRenderedDocument, dark: Bool, generation: Int, cells: inout Int) -> Bool {
        guard lock.withLock({ prewarmGeneration == generation }) else { return false }
        let allocation = min(cells, ChatRenderBudget.tableCells)
        var remainingCells = allocation
        defer { cells -= allocation - remainingCells }
        for segment in rendered.segments {
            guard !Task.isCancelled else { return false }
            switch segment {
            case .code(let language, let code):
                // Warm the same collapsed source that HighlightedCodeCard paints.
                let preview = codePreview(for: code)
                let highlight = HighlightKey(code: CodeKey(code: preview.preview, language: language), dark: dark)
                _ = highlightedCode(for: highlight, generation: generation)
            case .table(let headers, let rows):
                guard remainingCells > 0 else { continue }
                for row in [headers] + rows.prefix(ChatRenderBudget.tableRows) {
                    guard !Task.isCancelled, lock.withLock({ prewarmGeneration == generation }) else { return false }
                    for cell in row.prefix(min(ChatRenderBudget.tableColumns, remainingCells)) {
                        _ = linkified(for: cell, generation: generation)
                        remainingCells -= 1
                    }
                    if remainingCells == 0 { break }
                }
            case .prose:
                break
            }
        }
        guard !Task.isCancelled else { return false }
        return true
    }

    nonisolated private static func extractMediaLinks(from source: String) -> [CachedMediaLink] {
        let matches = mediaURLRegex.matches(in: source, range: NSRange(source.startIndex..., in: source))
        var seen = Set<URL>()
        return matches.compactMap { match in
            guard let range = Range(match.range, in: source) else { return nil }
            let raw = source[range].trimmingCharacters(in: trailingMediaURLPunctuation)
            guard let url = URL(string: raw), let host = url.host(), !host.isEmpty,
                  let kind = RichMediaKind.detect(pathOrURL: url.path(percentEncoded: true)),
                  seen.insert(url).inserted else { return nil }
            return CachedMediaLink(url: url, title: url.lastPathComponent, isVideo: kind == .video)
        }
    }

    nonisolated private static func renderContent(
        from document: ChatMarkdownDocument, dark: Bool, linkify: (String) -> AttributedString
    ) -> (segments: [ChatRenderedSegment], blocks: [ChatRenderedBlock]) {
        var segments: [ChatRenderedSegment] = []
        var blocks: [ChatRenderedBlock] = []
        var proseBlocks: [ChatRenderedProseBlock] = []
        var prose = AttributedString()
        let secondary = Palette(dark: dark).secondary

        func appendProse(_ block: ChatRenderedProseBlock, flattened value: AttributedString) {
            proseBlocks.append(block)
            if !prose.characters.isEmpty { prose.append(AttributedString("\n\n")) }
            prose.append(value)
        }

        func flushProse() {
            if !prose.characters.isEmpty {
                segments.append(.prose(prose))
                blocks.append(.prose(proseBlocks))
            }
            proseBlocks = []
            prose = AttributedString()
        }

        for block in document.blocks {
            switch block {
            case .paragraph(let value):
                let text = linkify(value)
                appendProse(.paragraph(text), flattened: text)
            case .heading(let level, let value):
                let text = linkify(value)
                var heading = text
                heading.swiftUI.font = level == 1 ? .title3.bold() : .headline.bold()
                appendProse(.heading(level: level, text: text), flattened: heading)
            case .list(let items):
                var list = AttributedString()
                var renderedItems: [ChatRenderedListItem] = []
                renderedItems.reserveCapacity(items.count)
                for (index, item) in items.enumerated() {
                    let text = linkify(item.text)
                    renderedItems.append(.init(marker: item.marker, depth: item.depth, text: text))
                    if index > 0 { list.append(AttributedString("\n")) }
                    let indentation = String(repeating: "  ", count: item.depth)
                    list.append(AttributedString(indentation + item.marker + " "))
                    list.append(text)
                }
                appendProse(.list(renderedItems), flattened: list)
            case .quote(let value):
                let content = linkify(value)
                var quote = AttributedString("│ ")
                let lines = content.characters.split(separator: "\n", omittingEmptySubsequences: false).map {
                    AttributedString(content[$0.startIndex..<$0.endIndex])
                }
                for (index, line) in lines.enumerated() {
                    if index > 0 { quote.append(AttributedString("\n│ ")) }
                    quote.append(line)
                }
                quote.swiftUI.foregroundColor = secondary
                appendProse(.quote(lines), flattened: quote)
            case .rule:
                var rule = AttributedString("──────────")
                rule.swiftUI.foregroundColor = secondary.opacity(0.65)
                appendProse(.rule, flattened: rule)
            case .code(let language, let value):
                flushProse()
                segments.append(.code(language: language, value: value))
                blocks.append(.code(language: language, value: value))
            case .table(let headers, let rows):
                flushProse()
                segments.append(.table(headers: headers, rows: rows))
                blocks.append(.table(headers: headers, rows: rows))
            }
        }
        flushProse()
        return (segments, blocks)
    }

    private static func tokenColor(_ kind: CodeTokenKind, palette: Palette) -> Color {
        switch kind {
        case .plain: palette.ink
        case .keyword: Color(hex: palette.dark ? 0xff7b72 : 0xcf222e)
        case .string: Color(hex: palette.dark ? 0xa5d6ff : 0x0a3069)
        case .comment: palette.secondary
        case .number: Color(hex: palette.dark ? 0x79c0ff : 0x0550ae)
        case .type: Color(hex: palette.dark ? 0xffa657 : 0x953800)
        case .function: Color(hex: palette.dark ? 0xd2a8ff : 0x8250df)
        case .property: Color(hex: palette.dark ? 0x7ee787 : 0x116329)
        case .diffAdded: palette.ok
        case .diffRemoved: palette.bad
        case .diffHeader: palette.need
        }
    }
}

// Callers serialize access. Hits and eviction update the linked list in O(1).
final class ChatLRUCache<Key: Hashable, Value> {
    private final class Entry {
        let key: Key
        let value: Value
        let bytes: Int
        weak var previous: Entry?
        var next: Entry?

        init(key: Key, value: Value, bytes: Int) {
            self.bytes = bytes
            self.key = key
            self.value = value
        }
    }

    private let capacity: Int
    private let byteLimit: Int
    let estimate: @Sendable (Key, Value) -> Int
    private(set) var totalBytes = 0
    private var entries: [Key: Entry] = [:]
    private var leastRecent: Entry?
    private var mostRecent: Entry?

    init(capacity: Int, byteLimit: Int, estimate: @escaping @Sendable (Key, Value) -> Int) {
        self.capacity = capacity
        self.byteLimit = byteLimit
        self.estimate = estimate
    }

    func cachedValue(for key: Key) -> Value? {
        guard let entry = entries[key] else { return nil }
        if entry !== mostRecent {
            unlink(entry)
            append(entry)
        }
        return entry.value
    }

    func value(for key: Key, makeValue: () -> Value) -> Value {
        if let cached = cachedValue(for: key) { return cached }
        let value = makeValue()
        store(value, for: key)
        return value
    }

    func store(_ value: Value, for key: Key, bytes: Int? = nil) {
        let cost = max(0, bytes ?? estimate(key, value))
        if let entry = entries.removeValue(forKey: key) {
            unlink(entry)
            totalBytes -= entry.bytes
        }
        // A single oversized artifact may render once without evicting every hot row.
        guard capacity > 0, cost <= byteLimit else { return }
        while entries.count >= capacity || totalBytes > byteLimit - cost, let oldest = leastRecent {
            unlink(oldest)
            entries.removeValue(forKey: oldest.key)
            totalBytes -= oldest.bytes
        }
        let entry = Entry(key: key, value: value, bytes: cost)
        entries[key] = entry
        totalBytes += cost
        append(entry)
    }

    func removeAll() {
        totalBytes = 0
        leastRecent = nil
        mostRecent = nil
        entries.removeAll()
    }

    private func unlink(_ entry: Entry) {
        if let previous = entry.previous {
            previous.next = entry.next
        } else {
            leastRecent = entry.next
        }
        if let next = entry.next {
            next.previous = entry.previous
        } else {
            mostRecent = entry.previous
        }
    }

    private func append(_ entry: Entry) {
        entry.previous = mostRecent
        entry.next = nil
        if let mostRecent {
            mostRecent.next = entry
        } else {
            leastRecent = entry
        }
        mostRecent = entry
    }
}


@MainActor enum ChatMemoryPressure {
    static func clearCaches() {
        ChatTextLayoutEngine.shared.clear()
        ChatMarkdownCache.shared.clear()
        ChatImageDecoder.shared.clearThumbnails()
        BotImageCache.shared.clearOriginals()
    }
}
