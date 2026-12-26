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
        guard rendered.citations.isEmpty, rendered.mediaLinks.isEmpty, !rendered.segments.isEmpty else { return nil }
        guard rendered.segments.allSatisfy({
            if case .prose = $0 { return true }
            return false
        }) else { return nil }

        let traits = traitCollection ?? UITraitCollection(preferredContentSizeCategory: .large)
        let palette = Palette(dark: dark)
        let ink = UIColor(palette.ink)
        let linkColor = UIColor(palette.link)
        let body = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traits)
        let title = UIFont.preferredFont(forTextStyle: .title3, compatibleWith: traits)
        let headline = UIFont.preferredFont(forTextStyle: .headline, compatibleWith: traits)
        let swiftUITitle = Font.title3.bold()
        let swiftUIHeadline = Font.headline.bold()
        // The render model already carries the paragraph and list breaks.
        let paragraphStyle = NSParagraphStyle.default
        let result = NSMutableAttributedString(string: "")

        for segment in rendered.segments {
            guard case .prose(let prose) = segment else { return nil }
            if result.length > 0 {
                result.append(NSAttributedString(string: "\n\n", attributes: [
                    .font: body, .foregroundColor: ink, .paragraphStyle: paragraphStyle,
                ]))
            }
            for run in prose.runs {
                let intent = run.inlinePresentationIntent ?? []
                let isTitle = run.swiftUI.font == swiftUITitle
                let isHeadline = run.swiftUI.font == swiftUIHeadline
                let font = isTitle ? title : (isHeadline ? headline : body)
                let styledFont = Self.styledFont(
                    font, intent: intent, bold: isTitle || isHeadline
                )
                var attributes: [NSAttributedString.Key: Any] = [
                    .font: styledFont,
                    .foregroundColor: run.swiftUI.foregroundColor.map { UIColor($0) } ?? ink,
                    .paragraphStyle: paragraphStyle,
                ]
                if let link = run.link {
                    attributes[.link] = link
                    attributes[.foregroundColor] = linkColor
                }
                if intent.contains(.strikethrough) {
                    attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                }
                result.append(NSAttributedString(string: String(prose[run.range].characters), attributes: attributes))
            }
        }
        return result.length == 0 ? nil : NSAttributedString(attributedString: result)
    }

    private static func styledFont(_ font: UIFont, intent: InlinePresentationIntent, bold: Bool) -> UIFont {
        let isCode = intent.contains(.code)
        let isBold = bold || intent.contains(.stronglyEmphasized)
        let isItalic = intent.contains(.emphasized)
        guard isCode || isBold || isItalic else { return font }
        var descriptor = font.fontDescriptor
        if isCode, let monospaced = descriptor.withDesign(.monospaced) { descriptor = monospaced }
        var traits = descriptor.symbolicTraits
        if isBold { traits.insert(.traitBold) }
        if isItalic { traits.insert(.traitItalic) }
        if traits != descriptor.symbolicTraits, let styled = descriptor.withSymbolicTraits(traits) { descriptor = styled }
        return UIFont(descriptor: descriptor, size: font.pointSize)
    }

    nonisolated static func measureHeight(for attributed: NSAttributedString, width: CGFloat) -> CGFloat {
        guard attributed.length > 0, width.isFinite, width > 0 else { return 0 }
        let framesetter = CTFramesetterCreateWithAttributedString(attributed)
        let constraints = CGSize(width: width, height: .greatestFiniteMagnitude)
        let size = CTFramesetterSuggestFrameSizeWithConstraints(
            framesetter, CFRange(location: 0, length: 0), nil, constraints, nil
        )
        return ceil(size.height * 2) / 2
    }
}
