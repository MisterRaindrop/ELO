import Foundation
import MoshiCore
import Observation

/// Keep grouped history independent of clock/status updates. Only descriptors
/// whose content or accessories change are replaced in the UIKit data source.
@Observable @MainActor final class DailyChatPresentationCache {
    // An active poll needs only the live projection. Build the idle grouping
    // lazily, and reuse it across status changes with the same source events.
    @ObservationIgnored private var grouped: [ChatDisplayRow]?
    var blocks: [ChatDisplayRow] {
        let source = events, directory = cwd
        if let grouped { return grouped }
        let idle = ChatRowsEngine.projectChatRows(events: source, cwd: directory)
        grouped = idle
        return idle
    }
    private(set) var rows: [ChatFeedRowItem] = []
    private(set) var turns: [ChatTurnNode] = []
    private(set) var activeBlockID: String?
    private(set) var turnEndRowKeys = Set<String>()
    private(set) var eventsRevision = 0
    private(set) var cwd: String?
    private(set) var canProceed = false
    var busy = false
    let disclosures = ChatDisclosureStore()
    let submissions = ChatArtifactSubmissions()
    @ObservationIgnored private(set) var eventToRowKey: [String: String] = [:]
    @ObservationIgnored private(set) var turnByRow: [String: Int] = [:]
    @ObservationIgnored private(set) var remapped: [String: String] = [:]
    @ObservationIgnored private(set) var imageOnly = Set<String>()
    @ObservationIgnored private var indexByID: [String: Int] = [:]
    private var events: [ChatRowEvent] = []
    @ObservationIgnored private var displayed: [ChatDisplayRow] = []
    @ObservationIgnored private var status = "idle"
    @ObservationIgnored private var activeTurn: ChatActiveTurnModel?
    @ObservationIgnored private var lastTurn: ChatTurnResultModel?
    @ObservationIgnored private var language: ResolvedAppLanguage = .zhHans
    @ObservationIgnored private(set) var images: [String: [DailyChatImage]] = [:]
    @ObservationIgnored private(set) var modelFallback: String?
    @ObservationIgnored private let warmed = ChatLRUCache<WarmKey, Bool>(capacity: 180, byteLimit: 24 * 1024) { _, _ in 96 }

    func isFirst(_ id: String) -> Bool { indexByID[id] == 0 }

    func block(for id: String) -> ChatDisplayRow? { indexByID[id].map { displayed[$0] } }

    func update(events: [DailyChatEvent], running: Bool) {
        update(events: events, running: running, images: images, modelFallback: modelFallback)
    }

    func update(events: [DailyChatEvent], running: Bool, images: [String: [DailyChatImage]], modelFallback: String?) {
        update(events: events, status: running ? "working" : "idle", images: images, modelFallback: modelFallback)
    }

    func updateMetadata(running: Bool, modelFallback: String?) {
        canProceed = !running
        apply(events, status: running ? "working" : "idle", activeTurn: activeTurn, lastTurn: lastTurn,
              cwd: cwd, images: images, modelFallback: modelFallback, language: language)
    }

    func update(events: [DailyChatEvent], status: String, activeTurn: ChatActiveTurnModel? = nil,
                lastTurn: ChatTurnResultModel? = nil, cwd: String? = nil,
                images: [String: [DailyChatImage]] = [:], modelFallback: String? = nil,
                language: ResolvedAppLanguage = .zhHans, allowsProceed: Bool = true) {
        var imageIDs = Set<String>()
        let proceed = status == "idle" && allowsProceed
        if canProceed != proceed { canProceed = proceed }
        let adapted = events.map { event -> ChatRowEvent in
            if event.kind == "user", images[event.id]?.isEmpty == false,
               event.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                // An image-only prompt still owns a turn. Only the rail needs a text label.
                imageIDs.insert(event.id)
                return ChatRowEvent(id: event.id, kind: "user", text: language.t("Image", zh: "图片"),
                                    at: event.at, pending: event.pending, turnId: event.turnId)
            }
            if event.kind == "assistant", event.text.isEmpty, event.turnActivity != nil,
               event.artifacts?.isEmpty != false {
                return ChatRowEvent(id: event.id, kind: "notice", turnActivity: event.turnActivity)
            }
            return ChatRowEvent(event)
        }
        let changedImages = imageOnly.symmetricDifference(imageIDs)
        imageOnly = imageIDs
        apply(adapted, status: status, activeTurn: activeTurn, lastTurn: lastTurn,
              cwd: cwd, images: images, modelFallback: modelFallback, language: language, imageChanges: changedImages)
    }

    private func apply(_ next: [ChatRowEvent], status: String, activeTurn: ChatActiveTurnModel?,
                       lastTurn: ChatTurnResultModel?, cwd: String?, images: [String: [DailyChatImage]],
                       modelFallback: String?, language: ResolvedAppLanguage, imageChanges: Set<String> = []) {
        let changed = events != next
        let regroup = changed || self.cwd != cwd
        let refresh = regroup || self.status != status || self.activeTurn != activeTurn || self.lastTurn != lastTurn
        var invalid = imageChanges
        if self.images != images {
            for id in Set(self.images.keys).union(images.keys) where self.images[id] != images[id] { invalid.insert(id) }
            self.images = images
        }
        if self.modelFallback != modelFallback {
            self.modelFallback = modelFallback
            invalid.formUnion(turnEndRowKeys)
        }
        if self.language != language || self.cwd != cwd {
            invalid.formUnion(indexByID.keys)
            self.language = language
            self.cwd = cwd
        }
        if refresh {
            if changed {
                eventsRevision += 1
                events = next
            }
            if regroup { grouped = nil }
            let idle = !["working", "waiting", "waiting_permission"].contains(status)
            let projection = idle && activeTurn == nil && lastTurn == nil ? blocks :
                ChatRowsEngine.projectChatRows(events: next, status: status, activeTurn: activeTurn, lastTurn: lastTurn, cwd: cwd)
            self.status = status
            self.activeTurn = activeTurn
            self.lastTurn = lastTurn
            let active = projection.last { row in
                if case .process(let process) = row { return process.running || process.waiting }
                return false
            }?.id
            if activeBlockID != active { activeBlockID = active }
            let ends = ChatRowsEngine.computeTurnEndRowKeys(rows: projection, status: status)
            if ends != turnEndRowKeys {
                invalid.formUnion(ends.symmetricDifference(turnEndRowKeys))
                turnEndRowKeys = ends
            }
            let map = ChatRowsEngine.buildEventToRowKeyMap(rows: projection)
            let nodes = ChatRowsEngine.deriveChatTurns(events: next, eventToRowKey: map,
                                                        activeTurnUserEventId: activeTurn?.userEventId, status: status)
            if turns != nodes { turns = nodes }
            remapped.removeAll(keepingCapacity: true)
            for (event, old) in eventToRowKey where old.hasPrefix("process:") {
                if let id = map[event], id != old, id.hasPrefix("process:") {
                    disclosures.moveProcess(from: old, to: id)
                    remapped[old] = id
                }
            }
            eventToRowKey = map
            splice(projection, invalid: &invalid)
        }
        for id in invalid {
            if let index = indexByID[id] { rows[index] = makeRow(displayed[index]) }
        }
    }

    private func splice(_ projection: [ChatDisplayRow], invalid: inout Set<String>) {
        var start = 0, oldEnd = displayed.count, end = projection.count
        while start < min(oldEnd, end), displayed[start] == projection[start] { start += 1 }
        guard start < max(oldEnd, end) else { return }
        while oldEnd > start, end > start, displayed[oldEnd - 1] == projection[end - 1] {
            oldEnd -= 1
            end -= 1
        }
        for row in displayed[start..<oldEnd] {
            indexByID[row.id] = nil
            turnByRow[row.id] = nil
        }
        if displayed.first?.id != projection.first?.id, let previous = displayed.first {
            invalid.insert(previous.id)
        }
        displayed = projection
        let added = projection[start..<end]
        rows.replaceSubrange(start..<oldEnd, with: added.map(makeRow))
        for row in added { invalid.remove(row.id) }
        var turn = start > 0 ? (turnByRow[projection[start - 1].id] ?? -1) : -1
        for index in start..<projection.endIndex {
            let id = projection[index].id
            indexByID[id] = index
            if turns.indices.contains(turn + 1), turns[turn + 1].anchorRowKey == id { turn += 1 }
            turnByRow[id] = turn
        }
    }

    func modelLabel(_ event: ChatRowEvent) -> String {
        let label = AgentTranscript.shortModelName(event.model ?? "")
        return label.isEmpty ? AgentTranscript.shortModelName(modelFallback ?? "") : label
    }

    private func makeRow(_ block: ChatDisplayRow) -> ChatFeedRowItem {
        var hash = Hasher()
        hash.combine(block)
        hash.combine(language)
        switch block {
        case .message(let event) where event.kind == "user":
            hash.combine(imageOnly.contains(event.id))
            hash.combine(displayed.first?.id == event.id)
            for image in images[event.id] ?? [] {
                hash.combine(image.name)
                hash.combine(image.mimeType)
                hash.combine(image.data)
            }
            return .init(id: event.id, contentSignature: hash.finalize(),
                         prefetchText: event.collapsesInDailyFeed || imageOnly.contains(event.id) ? nil : event.text)
        case .message(let event):
            let end = turnEndRowKeys.contains(event.id)
            let model = end ? modelLabel(event) : nil
            hash.combine(model)
            return .init(id: event.id, contentSignature: hash.finalize(),
                         proseText: event.turnActivity == nil ? event.text : nil,
                         accessory: end ? .turnEnd(id: event.id, at: event.at, language: language, model: model) : nil,
                         copyText: event.text, prefetchText: event.text)
        case .process, .artifact: hash.combine(cwd)
        default: break
        }
        return .init(id: block.id, contentSignature: hash.finalize())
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
            let key = WarmKey(signature: text.hashValue, dark: dark)
            guard warmed.cachedValue(for: key) == nil else { continue }
            warmed.store(true, for: key)
            sources.append(text)
        }
        return sources
    }
}

extension ChatRowEvent {
    var collapsesInDailyFeed: Bool {
        text.prefix(421).count > 420 || text.split(separator: "\n", maxSplits: 8).count > 8
    }
}
