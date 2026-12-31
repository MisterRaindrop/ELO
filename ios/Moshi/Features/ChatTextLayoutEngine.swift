import CoreText
import Foundation
import MoshiCore
import SwiftUI
import UIKit

final class ChatTextLayoutEngine: @unchecked Sendable {
    static let shared = ChatTextLayoutEngine()

    // A native row must always fit its layout cache, otherwise refreshing its
    // placeholder would immediately enqueue the same oversized measurement.
    static let maxNativeBytes = 128 * 1024

    enum Style: Hashable {
        case prose
    }

    struct ProseLayout: @unchecked Sendable {
        // The builder publishes an immutable copy, with immutable attributes.
        let attributed: NSAttributedString
        let height: CGFloat
    }

    struct HeightKey: Hashable {
        let blockID: String
        let contentSignature: Int
        let widthBucket: Int
        let dark: Bool
        let expanded: Bool
        var category: UIContentSizeCategory = .large
    }

    struct Viewport: Sendable {
        let width: CGFloat
        let dark: Bool
        let category: UIContentSizeCategory
        var mode: ChatMarkdownCache.PrewarmMode = .nativeProseLayout

        /// Run alongside the transcript projection, before UIKit asks for its
        /// first cells. Keep initial work bounded to the near edge of the page.
        func prepareVisibleRows(_ candidates: ArraySlice<AgentTranscriptEntry>) {
            var budget = 16_384
            var cells = ChatRenderBudget.tableCellsPerWindow
            for entry in candidates.suffix(8).reversed() {
                guard !Task.isCancelled, budget > 0 else { break }
                guard entry.kind == "assistant" || entry.kind == "user" else { continue }
                guard entry.text.utf8.count <= budget else { continue }
                budget -= entry.text.utf8.count
                if entry.kind == "user" {
                    let cache = ChatMarkdownCache.shared
                    let user = cache.userMessage(for: entry.text)
                    let prefix = mode == .markdownOnly ? "> " : ""
                    _ = cache.linkified(for: prefix + cache.userPreview(for: user.cleanText).preview)
                } else if mode == .markdownOnly {
                    _ = ChatMarkdownCache.shared.prewarmMarkdown(for: entry.text, dark: dark, cells: &cells)
                } else {
                    let engine = ChatTextLayoutEngine.shared
                    if engine.cachedProseLayout(for: entry.text, width: width, dark: dark, category: category) == nil {
                        _ = engine.markdown.prewarmSource(for: entry.text, dark: dark, category: category, cells: &cells)
                        _ = engine.proseLayout(for: entry.text, width: width, dark: dark, category: category)
                    }
                }
            }
        }
    }

    private struct LayoutKey: Hashable {
        let source: String
        let widthBucketPx: Int
        let dark: Bool
        let category: UIContentSizeCategory
        let style: Style

        var width: CGFloat { CGFloat(widthBucketPx) / 2 }

        init?(source: String, width: CGFloat, dark: Bool, category: UIContentSizeCategory, style: Style) {
            guard let bucket = ChatTextLayoutEngine.widthBucket(for: width) else { return nil }
            self.source = source
            self.widthBucketPx = bucket
            self.dark = dark
            self.category = category
            self.style = style
        }
    }

    private struct PrefetchJob {
        let key: LayoutKey
        let ticket: UInt64
    }

    private struct Pending {
        let ticket: UInt64
        var ids: Set<String>
    }

    private let markdown: ChatMarkdownCache
    private let lock = NSLock()
    private let layouts = ChatLRUCache<LayoutKey, ProseLayout?>(capacity: 1024, byteLimit: 6 << 20) {
        320 + $0.source.utf8.count + ($1?.attributed.length ?? 0) * 8
    }
    private let measuredHeights = ChatLRUCache<HeightKey, CGFloat>(capacity: 4096, byteLimit: 1 << 20) { key, _ in
        192 + key.blockID.utf8.count
    }
    private var generation = 0
    func clear() {
        lock.withLock {
            generation &+= 1
            layouts.removeAll()
            measuredHeights.removeAll()
            pendingByID.removeAll()
            pendingByKey.removeAll()
        }
    }
    private var pendingByKey: [LayoutKey: Pending] = [:]
    private var pendingByID: [String: LayoutKey] = [:]
    private var nextTicket: UInt64 = 0

    init(markdown: ChatMarkdownCache = .shared) {
        self.markdown = markdown
    }

    static func widthBucket(for width: CGFloat) -> Int? {
        guard let bucket = Int(exactly: (width * 2).rounded()), bucket > 0 else { return nil }
        return bucket
    }

    func cachedProseLayout(
        for source: String, width: CGFloat, dark: Bool, category: UIContentSizeCategory
    ) -> ProseLayout? {
        guard let key = LayoutKey(source: source, width: width, dark: dark, category: category, style: .prose) else {
            return nil
        }
        return lock.withLock { layouts.cachedValue(for: key) ?? nil }
    }

    /// The outer optional of the layout cache records whether a lookup
    /// completed. An explicit nil result means the rich card is required.
    func requiresHybridCell(for source: String, width: CGFloat, dark: Bool, category: UIContentSizeCategory) -> Bool {
        guard let key = LayoutKey(source: source, width: width, dark: dark, category: category, style: .prose) else {
            return true
        }
        return lock.withLock {
            if case .some(.none) = layouts.cachedValue(for: key) { return true }
            return false
        }
    }

    @concurrent func prepareForDisplay(for source: String, width: CGFloat, dark: Bool,
                                       category: UIContentSizeCategory) async {
        guard !Task.isCancelled, let key = LayoutKey(source: source, width: width, dark: dark,
                                                     category: category, style: .prose),
              let ticket = lock.withLock({ layouts.cachedValue(for: key) == nil ? generation : nil }) else { return }
        var cells = ChatRenderBudget.tableCells
        let attributed = markdown.prewarmSource(for: key.source, dark: key.dark, category: key.category, cells: &cells)
        guard !Task.isCancelled else { return }
        let layout = attributed.map { Self.makeLayout($0, width: key.width) }
        guard !Task.isCancelled else { return }
        lock.withLock {
            if ticket == generation { _ = layouts.value(for: key) { layout } }
        }
    }

    func proseLayout(
        for source: String, width: CGFloat, dark: Bool, category: UIContentSizeCategory
    ) -> ProseLayout? {
        guard let key = LayoutKey(source: source, width: width, dark: dark, category: category, style: .prose) else { return nil }
        let (ticket, cached) = lock.withLock { (generation, layouts.cachedValue(for: key)) }
        if let cached { return cached }
        let attributed = markdown.proseAttributedString(for: source, dark: dark, category: category)
        let layout = attributed.map { Self.makeLayout($0, width: key.width) }
        return lock.withLock { ticket == generation ? layouts.value(for: key) { layout } : layout }
    }

    func measuredHeight(forKey key: HeightKey) -> CGFloat? {
        lock.withLock { measuredHeights.cachedValue(for: key) }
    }

    func storeMeasuredHeight(_ height: CGFloat, forKey key: HeightKey) {
        guard height.isFinite, height >= 0 else { return }
        lock.withLock { measuredHeights.store(height, for: key) }
    }

    /// The caller supplies items in scroll order. Rows sharing a layout key share the work.
    @discardableResult
    func prefetch(
        items: [(id: String, text: String)], width: CGFloat, dark: Bool, category: UIContentSizeCategory
    ) -> Task<Void, Never>? {
        guard Self.widthBucket(for: width) != nil else { return nil }
        let jobs = lock.withLock {
            items.compactMap { item -> PrefetchJob? in
                guard item.text.utf8.count <= Self.maxNativeBytes, let key = LayoutKey(source: item.text, width: width, dark: dark, category: category, style: .prose),
                      pendingByID[item.id] != key else { return nil }
                removePrefetch(id: item.id)
                guard layouts.cachedValue(for: key) == nil else { return nil }
                pendingByID[item.id] = key
                if pendingByKey[key] != nil {
                    pendingByKey[key]?.ids.insert(item.id)
                    return nil
                }
                nextTicket &+= 1
                pendingByKey[key] = Pending(ticket: nextTicket, ids: [item.id])
                return PrefetchJob(key: key, ticket: nextTicket)
            }
        }
        guard !jobs.isEmpty else { return nil }

        return Task.detached(priority: .userInitiated) {
            var cells = ChatRenderBudget.tableCellsPerWindow
            for job in jobs {
                let key = job.key
                guard self.lock.withLock({ self.pendingByKey[key]?.ticket == job.ticket }) else { continue }
                if Task.isCancelled {
                    self.finish(job)
                    continue
                }
                let attributed = self.markdown.prewarmSource(for: key.source, dark: key.dark, category: key.category, cells: &cells)
                guard !Task.isCancelled,
                      self.lock.withLock({ self.pendingByKey[key]?.ticket == job.ticket }) else {
                    self.finish(job)
                    continue
                }
                let layout = attributed.map { Self.makeLayout($0, width: key.width) }
                self.finish(job, storing: layout)
            }
        }
    }

    func cancelPrefetch(ids: [String]) {
        lock.withLock {
            for id in ids { removePrefetch(id: id) }
        }
    }

    private func finish(_ job: PrefetchJob, storing layout: ProseLayout? = nil) {
        lock.withLock {
            guard let pending = pendingByKey[job.key], pending.ticket == job.ticket else { return }
            if !Task.isCancelled {
                _ = layouts.value(for: job.key) { layout }
            }
            pendingByKey.removeValue(forKey: job.key)
            for id in pending.ids { pendingByID.removeValue(forKey: id) }
        }
    }

    // Call with the lock held.
    private func removePrefetch(id: String) {
        guard let key = pendingByID.removeValue(forKey: id) else { return }
        pendingByKey[key]?.ids.remove(id)
        if pendingByKey[key]?.ids.isEmpty == true { pendingByKey.removeValue(forKey: key) }
    }

    private static func makeLayout(_ attributed: NSAttributedString, width: CGFloat) -> ProseLayout {
        ProseLayout(attributed: attributed, height: measureHeight(for: attributed, width: width))
    }

    nonisolated static func makeProseAttributedString(
        from rendered: ChatRenderedDocument, dark: Bool, traitCollection: UITraitCollection? = nil
    ) -> NSAttributedString? {
        guard rendered.citations.isEmpty, rendered.mediaLinks.isEmpty, !rendered.blocks.isEmpty,
              rendered.blocks.allSatisfy({ if case .prose = $0 { true } else { false } }) else { return nil }

        let builder = ProseBuilder(palette: Palette(dark: dark),
                                   traits: traitCollection ?? UITraitCollection(preferredContentSizeCategory: .large))
        for case .prose(let blocks) in rendered.blocks {
            for block in blocks { builder.append(block) }
        }
        return builder.finish()
    }

    /// TextKit draws these in the margin, without adding a bar glyph to selectable text.
    enum Decoration: String {
        case quote, rule
        static let key = NSAttributedString.Key("ELOChatProseDecoration")
    }

    private struct ProseBuilder {
        let palette: Palette
        let traits: UITraitCollection
        private let result = NSMutableAttributedString(string: "")

        func append(_ block: ChatRenderedProseBlock) {
            let style = block.typography
            switch block {
            case .paragraph(let text), .heading(_, let text):
                appendParagraph(text, style: style)
            case .list(let items):
                for (index, item) in items.enumerated() {
                    let after = index == items.count - 1 ? style.after : ChatTypography.listItemSpacing
                    appendParagraph(item.text, style: style, item: item, after: after)
                }
            case .quote(let lines):
                let start = result.length
                for (index, line) in lines.enumerated() {
                    let after = index == lines.count - 1 ? style.after : 0
                    appendParagraph(line, style: style, quote: true, continuation: index > 0, after: after)
                }
                decorate(.quote, from: start)
            case .rule:
                let start = result.length
                appendParagraph(AttributedString("\u{200B}"), style: style)
                decorate(.rule, from: start)
            }
        }

        private func decorate(_ decoration: Decoration, from start: Int) {
            guard result.length > start else { return }
            result.addAttribute(Decoration.key, value: decoration.rawValue,
                                range: NSRange(location: start, length: result.length - start - 1))
        }

        private func appendParagraph(_ text: AttributedString, style: ChatTypography,
                                     item: ChatRenderedListItem? = nil, quote: Bool = false,
                                     continuation: Bool = false, after: CGFloat? = nil) {
            let marker = item.map { ChatTypography.listMarker($0.marker, depth: $0.depth, compatibleWith: traits) }
            let paragraph = style.paragraphStyle(first: result.length == 0 || continuation, marker: marker,
                                                 indent: quote ? ChatTypography.quoteIndent : 0, spacingAfter: after)
            let base: [NSAttributedString.Key: Any] = [
                .font: style.uiFont(compatibleWith: traits), .paragraphStyle: paragraph,
                .kern: style.tracking, .foregroundColor: UIColor(quote ? palette.secondary : palette.ink)
            ]
            if let item, let marker {
                result.append(NSAttributedString(string: "\(item.marker)\t", attributes: [
                    .font: marker.font, .paragraphStyle: paragraph, .foregroundColor: UIColor(palette.secondary)
                ]))
            } else if text.characters.isEmpty {
                // Preserve an explicitly empty quote line without creating a second paragraph break.
                guard quote else { return }
                result.append(NSAttributedString(string: "\u{200B}", attributes: base))
            }
            for run in text.runs {
                let intent = run.inlinePresentationIntent ?? []
                var attributes = base
                if intent.contains(.code) {
                    attributes[.font] = ChatTypography.inlineCodeUI(compatibleWith: traits, intent: intent)
                    attributes[.kern] = 0
                    attributes[.backgroundColor] = UIColor(palette.fill)
                    attributes[.foregroundColor] = UIColor(palette.ink)
                } else if !intent.intersection([.stronglyEmphasized, .emphasized]).isEmpty {
                    attributes[.font] = style.uiFont(compatibleWith: traits, intent: intent)
                }
                if let link = run.link {
                    attributes[.link] = link
                    attributes[.foregroundColor] = UIColor(palette.link)
                    attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
                    attributes[.underlineColor] = UIColor(palette.ink.opacity(0.32))
                }
                if intent.contains(.strikethrough) {
                    attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                }
                // A source line break within a paragraph must not add another paragraph margin.
                let value = String(text[run.range].characters).replacingOccurrences(of: "\n", with: "\u{2028}")
                result.append(NSAttributedString(string: value, attributes: attributes))
            }
            // Terminate with this paragraph's attributes, never the next block's or a trailing link's.
            result.append(NSAttributedString(string: "\n", attributes: base))
        }

        func finish() -> NSAttributedString? {
            guard result.length > 0 else { return nil }
            result.deleteCharacters(in: NSRange(location: result.length - 1, length: 1))
            return NSAttributedString(attributedString: result)
        }
    }

    nonisolated static func measureHeight(for attributed: NSAttributedString, width: CGFloat) -> CGFloat {
        guard attributed.length > 0, width.isFinite, width > 0 else { return 0 }
        let constraints = CGSize(width: width, height: .greatestFiniteMagnitude)
        if attributed.string.contains("\n") || attributed.string.contains("\t") {
            // CoreText charges line spacing to the preceding paragraph, TextKit 2 to
            // the following one. Use an isolated, worker-local TextKit stack for mixed
            // paragraphs so tab wrapping and the final baseline match the native cell.
            let storage = NSTextContentStorage()
            storage.textStorage = NSTextStorage(attributedString: attributed)
            let manager = NSTextLayoutManager()
            storage.addTextLayoutManager(manager)
            let container = NSTextContainer(size: constraints)
            container.lineFragmentPadding = 0
            manager.textContainer = container
            let height = withExtendedLifetime(storage) {
                manager.ensureLayout(for: manager.documentRange)
                return manager.usageBoundsForTextContainer.height
            }
            if height.isFinite, height > 0 { return ceil(height * 2) / 2 }
        }
        let framesetter = CTFramesetterCreateWithAttributedString(attributed)
        let size = CTFramesetterSuggestFrameSizeWithConstraints(
            framesetter, CFRange(location: 0, length: 0), nil, constraints, nil
        )
        return ceil(size.height * 2) / 2
    }
}
