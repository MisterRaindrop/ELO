import MoshiCore
import Observation

/// The ordered descriptors and row lookup change together, outside SwiftUI's body pass.
@Observable @MainActor final class DailyChatPresentationCache {
    private(set) var blocks: [DailyChatFeedBlock] = []
    private(set) var rows: [ChatFeedRowItem] = []
    private(set) var activeBlockID: String?
    private(set) var eventsRevision = 0
    @ObservationIgnored private var indexByID: [String: Int] = [:]
    @ObservationIgnored private(set) var images: [String: [DailyChatImage]] = [:]
    @ObservationIgnored private(set) var modelFallback: String?
    @ObservationIgnored private let warmed = ChatLRUCache<WarmKey, Bool>(capacity: 180, byteLimit: 24 * 1024) { _, _ in 96 }

    func block(for id: String) -> DailyChatFeedBlock? { indexByID[id].map { blocks[$0] } }

    func update(events: [DailyChatEvent], running: Bool) {
        update(events: events, running: running, images: images, modelFallback: modelFallback)
    }

    func update(events: [DailyChatEvent], running: Bool, images: [String: [DailyChatImage]], modelFallback: String?) {
        apply(replacement(for: events), running: running, images: images, modelFallback: modelFallback)
    }

    func updateMetadata(running: Bool, modelFallback: String?) {
        guard self.modelFallback != modelFallback || running != (activeBlockID != nil) else { return }
        apply(nil, running: running, images: images, modelFallback: modelFallback)
    }

    private func apply(_ change: (Range<Int>, [DailyChatFeedBlock])?, running: Bool,
                       images: [String: [DailyChatImage]], modelFallback: String?) {
        if let (old, new) = change {
            for block in blocks[old] { indexByID[block.id] = nil }
            blocks.replaceSubrange(old, with: new)
            let end = old.count == new.count ? old.upperBound : blocks.endIndex
            for index in old.lowerBound..<end { indexByID[blocks[index].id] = index }
            eventsRevision += 1
        }

        var invalid = Set<String>()
        if self.images != images {
            for id in Set(self.images.keys).union(images.keys) where self.images[id] != images[id] {
                invalid.insert(id)
            }
            self.images = images
        }
        if self.modelFallback != modelFallback {
            self.modelFallback = modelFallback
            for case .assistant(let event) in blocks { invalid.insert(event.id) }
        }
        let active: String? = if running, case .workGroup(let id, _)? = blocks.last { id } else { nil }
        if active != activeBlockID {
            if let activeBlockID { invalid.insert(activeBlockID) }
            if let active { invalid.insert(active) }
            activeBlockID = active
        }
        if let (old, new) = change {
            rows.replaceSubrange(old, with: new.map(makeRow))
            for block in new { invalid.remove(block.id) }
        }
        for id in invalid {
            if let index = indexByID[id] { rows[index] = makeRow(blocks[index]) }
        }
    }

    /// Keep complete blocks on both sides. A boundary work group can absorb a tool/result
    /// from the next poll or the previous page, so include it in the regrouped slice.
    private func replacement(for events: [DailyChatEvent]) -> (Range<Int>, [DailyChatFeedBlock])? {
        let blocks = self.blocks
        var start = 0, end = blocks.count
        var first = 0, last = events.count
        while start < end, blocks[start].matches(events[first...].prefix(blocks[start].eventCount)) {
            first += blocks[start].eventCount
            start += 1
        }
        if start == end && first == last { return nil }
        while start < end, blocks[end - 1].matches(events[first..<last].suffix(blocks[end - 1].eventCount)) {
            last -= blocks[end - 1].eventCount
            end -= 1
        }
        if start > 0, case .workGroup = blocks[start - 1] {
            start -= 1
            first -= blocks[start].eventCount
        }
        if end < blocks.count, case .workGroup = blocks[end] {
            last += blocks[end].eventCount
            end += 1
        }
        return (start..<end, DailyChatFeedBlock.group(Array(events[first..<last])))
    }

    private func makeRow(_ block: DailyChatFeedBlock) -> ChatFeedRowItem {
        var hash = Hasher()
        hash.combine(block)
        let text: String?
        switch block {
        case .user(let event):
            for image in images[event.id] ?? [] {
                hash.combine(image.name)
                hash.combine(image.mimeType)
                hash.combine(image.data)
            }
            text = event.collapsesInDailyFeed ? nil : event.text
        case .assistant(let event):
            hash.combine(modelFallback)
            if event.turnActivity == nil, !event.text.isEmpty {
                let label = AgentTranscript.shortModelName(event.model ?? "")
                let model = label.isEmpty ? AgentTranscript.shortModelName(modelFallback ?? "") : label
                return .init(id: block.id, contentSignature: hash.finalize(), proseText: event.text,
                             accessory: .dailyFooter(model))
            }
            text = event.text
        case .notice(let event): text = event.failed == true ? nil : event.text
        case .workGroup:
            hash.combine(block.id == activeBlockID)
            text = nil
        }
        return ChatFeedRowItem(id: block.id, contentSignature: hash.finalize(), prefetchText: text)
    }

    // Keep signatures only, never a second transcript or base64 payloads. The Markdown
    // cache still owns the actual rendered documents and can evict them independently.
    private struct WarmKey: Hashable { let signature: Int; let dark: Bool }

    func prewarmSources(dark: Bool, hybridOnly: Bool = false) -> [String] {
        var sources: [String] = []
        for row in rows.suffix(60).reversed() {
            // The collection already warms native rows at its actual width.
            if hybridOnly && row.proseText != nil { continue }
            guard let text = row.prefetchText, !text.isEmpty else { continue }
            let key = WarmKey(signature: row.contentSignature, dark: dark)
            guard warmed.cachedValue(for: key) == nil else { continue }
            warmed.store(true, for: key)
            sources.append(text)
        }
        return sources
    }
}

private extension DailyChatFeedBlock {
    var eventCount: Int {
        if case .workGroup(_, let events) = self { return events.count }
        return 1
    }

    func matches(_ slice: ArraySlice<DailyChatEvent>) -> Bool {
        switch self {
        case .workGroup(_, let events): events.elementsEqual(slice)
        case .user(let event), .assistant(let event), .notice(let event): slice.first == event
        }
    }
}

extension DailyChatEvent {
    var collapsesInDailyFeed: Bool {
        text.prefix(421).count > 420 || text.split(separator: "\n", maxSplits: 8).count > 8
    }
}
