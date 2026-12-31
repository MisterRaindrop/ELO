import Foundation
import MoshiCore

extension AgentTranscriptEntry {
    /// Some providers stamp only the JSONL record. Preserve explicit tool
    /// timing when available and let a historical row use the record date.
    var sessionStartMilliseconds: Double? {
        if let startedAt { return startedAt }
        guard let at else { return nil }
        let date = (try? Date(at, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(at, strategy: .iso8601))
        return date.map { $0.timeIntervalSince1970 * 1_000 }
    }

    fileprivate var sessionRowEvent: ChatRowEvent {
        guard startedAt == nil, kind == "tool" || kind == "thinking" else { return ChatRowEvent(self) }
        var timed = self
        timed.startedAt = sessionStartMilliseconds
        return ChatRowEvent(timed)
    }
}

/// The engine owns grouping and pairing. Keep the original entry for citations,
/// uploads and the alternate Claude presentation. Plans live in the dock.
enum ChatBlock: Identifiable, Sendable {
    case entry(AgentTranscriptEntry)
    case process(ChatProcessRow)
    case artifact(id: String, eventID: String, artifact: ChatArtifactModel)

    var id: String {
        switch self {
        case .entry(let entry): entry.id
        case .process(let row): row.id
        case .artifact(let id, _, _): id
        }
    }

    static func group(_ entries: [AgentTranscriptEntry], after prior: ChatBlock? = nil) -> [ChatBlock] {
        guard !entries.isEmpty else { return [] }
        let byID = Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        var events = entries.map(\.sessionRowEvent)
        // Include the preceding boundary when projecting a suffix so a new
        // segment gets exactly the same key as a full projection.
        if case .entry(let entry) = prior, let first = entries.first,
           first.kind == "tool" || first.kind == "thinking" {
            events.insert(ChatRowEvent(entry), at: 0)
        }
        let rows = ChatRowsEngine.projectChatRows(events: events)
        var blocks: [ChatBlock] = []
        blocks.reserveCapacity(rows.count)
        for row in rows {
            switch row {
            case .message(let event), .notice(let event), .result(let event):
                if let entry = byID[event.id] { blocks.append(.entry(entry)) }
            case .process(let process):
                blocks.append(.process(process))
            case .artifact(let id, let eventID, let artifact):
                if byID[eventID] != nil { blocks.append(.artifact(id: id, eventID: eventID, artifact: artifact)) }
            }
        }
        return blocks
    }
}

/// Prepare just the affected groups on a worker. Applying a forward page
/// mutates the published buffers in place after the polling generation check.
struct ChatTranscriptPresentation: Sendable {
    struct Overlap: Sendable, Equatable {
        let oldStart: Int
        let newStart: Int
        var count: Int
    }
    private(set) var overlap: Overlap?
    private(set) var appendedAt: Int?
    private(set) var changedIndices: Set<Int> = []
    private(set) var tailProcessIndex: Int?
    private(set) var blocks: [ChatBlock] = []
    private(set) var signatures: [Int] = []
    private(set) var blockIndexByID: [String: Int] = [:]
    private(set) var anchorInsertionIndexByBlockID: [String: Int] = [:]
    private(set) var anchors: [ChatJumpAnchor] = []
    private(set) var anchorIndexByID: [String: Int] = [:]
    private(set) var choicePrompt: ApprovalChoices.NumberedPrompt?

    private(set) var planSteps: [ChatPlanStepModel] = []
    private(set) var turns = [ChatTurnNode]()
    private(set) var completedAssistantIDs = Set<String>()
    private(set) var lastAssistantID: String?
    private(set) var artifactIndices = Set<Int>()
    private(set) var reportedTurnDiff: ChatTurnDiffModel?

    init(entries: [AgentTranscriptEntry] = [], previous: Self? = nil) {
        index(ChatBlock.group(entries), entries: entries, offset: 0, previous: previous)
        reportedTurnDiff = Self.confirmedDiff(entries)
        // A seekable transcript trims whole records in batches. Find the
        // longest unchanged run off the UI actor, including grouped tools.
        guard let previous else { return }
        var run: Overlap?
        for i in blocks.indices {
            let id = blocks[i].id
            guard let j = previous.blockIndexByID[id], previous.blocks[j].id == id,
                  previous.signatures[j] == signatures[i],
                  completedAssistantIDs.contains(id) == previous.completedAssistantIDs.contains(id) else { run = nil; continue }
            if var current = run, current.oldStart + current.count == j {
                current.count += 1
                run = current
            } else {
                run = Overlap(oldStart: j, newStart: i, count: 1)
            }
            if (run?.count ?? 0) > (overlap?.count ?? 0) { overlap = run }
        }
    }

    private mutating func index(_ added: [ChatBlock], entries: [AgentTranscriptEntry],
                                offset: Int, previous: Self? = nil, continuing turn: ChatTurnNode? = nil) {
        // Compute completed turns once on the projection worker. Only the
        // unfinished suffix depends on live status, which can change without events.
        let events = added.compactMap { block -> ChatRowEvent? in
            guard case .entry(let entry) = block, entry.kind == "assistant" || entry.kind == "user" else { return nil }
            return ChatRowEvent(entry)
        }
        let messages = events.map(ChatDisplayRow.message)
        turns = ChatRowsEngine.deriveChatTurns(
            events: events,
            eventToRowKey: ChatRowsEngine.buildEventToRowKeyMap(rows: messages), continuing: turn
        )
        completedAssistantIDs = ChatRowsEngine.computeTurnEndRowKeys(rows: messages, status: "working")
        if case .message(let event) = messages.last, event.kind == "assistant" { lastAssistantID = event.id }
        for entry in entries.reversed() where entry.kind == "tool" {
            guard let plan = AgentPlan(name: entry.name, input: entry.text) else { continue }
            planSteps = plan.items.map { item in
                let status: String = switch item.status {
                case .done: "completed"
                case .active: "in_progress"
                case .pending: "pending"
                }
                return ChatPlanStepModel(title: item.text, status: status)
            }
            break
        }
        var preceding = anchors.count
        for anchor in ChatOutline.jumpAnchors(in: entries, startingAt: 0, offset: offset) {
            anchorIndexByID[anchor.entryID] = anchors.count
            anchors.append(anchor)
        }
        choicePrompt = entries.last.flatMap { $0.kind == "assistant" ? ApprovalChoices.numberedPrompt($0.text) : nil }
        for block in added {
            let id = block.id
            let index = blocks.count
            blockIndexByID[id] = index
            anchorInsertionIndexByBlockID[id] = preceding
            switch block {
            case .process(let row):
                tailProcessIndex = index
                indexMembers(row, at: index)
                signatures.append(row.hashValue)
            case .entry(let entry):
                tailProcessIndex = nil
                if let previous, let old = previous.blockIndexByID[id],
                   case .entry(let prior) = previous.blocks[old], prior == entry {
                    signatures.append(previous.signatures[old])
                } else {
                    signatures.append(entry.hashValue)
                }
                if entry.kind == "user" { preceding += 1 }
            case .artifact(_, let eventID, let artifact):
                artifactIndices.insert(index)
                // An artifact-only assistant answer closes the process.
                // A tool's artifacts follow its still-active segment.
                if blockIndexByID[eventID] == nil {
                    blockIndexByID[eventID] = index
                    tailProcessIndex = nil
                }
                signatures.append(artifact.hashValue)
            }
            blocks.append(block)
        }
    }

    private mutating func indexMembers(_ row: ChatProcessRow, at index: Int) {
        for item in row.items {
            blockIndexByID[item.event.id] = index
            if case .tool(let tool) = item {
                if let id = tool.receiptId { blockIndexByID[id] = index }
                if let id = tool.result?.id { blockIndexByID[id] = index }
            }
        }
    }

    /// Only the final open segment depends on the live pane. Reuse all
    /// settled blocks across state-only polls, keyboard and prompt updates.
    func tail(status: String, activeTurn: ChatActiveTurnModel?, lastTurn: ChatTurnResultModel?,
              cwd: String?) -> ChatProcessRow? {
        if let index = tailProcessIndex, case .process(let row) = blocks[index] {
            if status == "idle", lastTurn == nil { return row }
            let matches = row.items.first?.event.turnId.map { activeTurn == nil || $0 == activeTurn?.id } ?? true
            return ChatRowsEngine.projectTurnProcess(id: row.id, items: row.items,
                status: matches ? status : "idle", activeTurn: matches ? activeTurn : nil,
                lastTurn: lastTurn, cwd: cwd)
        }
        guard status == "working" || status == "waiting" else { return nil }
        let events: [ChatRowEvent]
        if case .entry(let user) = blocks.last, user.kind == "user" { events = [ChatRowEvent(user)] }
        else if blocks.isEmpty { events = [] }
        else { return nil }
        let rows = ChatRowsEngine.projectChatRows(events: events, status: status, activeTurn: activeTurn,
                                                  lastTurn: lastTurn, cwd: cwd)
        guard case .process(let row) = rows.last else { return nil }
        return row
    }

    /// Older Work hosts have no turnDiff field. Only show actual unified
    /// patches from successful edit calls, never proposals or shell output.
    private static func hasPatch(_ entry: AgentTranscriptEntry) -> Bool {
        guard entry.kind == "tool", !entry.failed, entry.toolStatus == "completed" || entry.result != nil,
              entry.text.contains("diff --git ") || entry.text.contains("--- ") else { return false }
        let verb = ChatRowsEngine.toolCategory(name: entry.name)
        return verb == .edited || verb == .wrote
    }

    private static func confirmedDiff(_ entries: [AgentTranscriptEntry],
                                      page: AgentTranscript.ForwardPage? = nil) -> ChatTurnDiffModel? {
        let count = entries.count + (page?.appended.count ?? 0)
        var patches: [String] = []
        var latest: AgentTranscriptEntry?
        var user: String?
        for i in (0..<count).reversed() {
            let entry: AgentTranscriptEntry
            if i < entries.count { entry = page?.updates[i] ?? entries[i] }
            else if let page { entry = page.appended[i - entries.count] }
            else { break }
            if entry.kind == "user" { user = entry.id; break }
            guard hasPatch(entry),
                  let patch = ChatRowsEngine.toolInlineDiff(name: entry.name, input: entry.text)?.patch,
                  patch.hasPrefix("diff --git ") || (patch.hasPrefix("--- ") && patch.contains("\n+++ ")) else { continue }
            if latest == nil { latest = entry }
            patches.append(patch)
        }
        guard let latest else { return nil }
        return .init(turnId: latest.turnId ?? user ?? latest.id, revision: patches.count,
                     unifiedDiff: patches.reversed().joined(separator: "\n"), partial: true,
                     updatedAt: latest.resultAt ?? latest.at ?? "")
    }

    struct Delta: Sendable {
        struct Replacement: Sendable {
            let index: Int
            let row: ChatProcessRow
            let signature: Int
        }
        var replacements: [Replacement] = []
        var suffix = ChatTranscriptPresentation()
    }

    private func delta(for page: AgentTranscript.ForwardPage, prior: [AgentTranscriptEntry]) -> Delta? {
        // A newer artifact revision can remove a pinned row anywhere.
        guard !page.appended.contains(where: { $0.artifacts?.isEmpty == false }) else { return nil }
        var additions = ChatBlock.group(page.appended, after: blocks.last)
        var edits: [Int: [String: AgentTranscriptEntry]] = [:]
        for entry in page.updates.values {
            guard let index = blockIndexByID[entry.id] else { return nil }
            edits[index, default: [:]][entry.id] = entry
        }
        var extending: [ChatProcessItem] = []
        if case .process(let incoming) = additions.first, let previous = blocks.last {
            switch previous {
            case .process(let prior):
                if let a = prior.items.first?.event.turnId, let b = incoming.items.first?.event.turnId, a != b {
                    return nil
                }
                extending = incoming.items
                additions.removeFirst()
                if edits[blocks.count - 1] == nil { edits[blocks.count - 1] = [:] }
            case .artifact: return nil
            case .entry: break
            }
        }
        var result = Delta()
        for (index, changes) in edits {
            guard case .process(let old) = blocks[index] else { return nil }
            var items = old.items
            for i in items.indices {
                guard let entry = changes[items[i].event.id] else { continue }
                guard case .process(let updated) = ChatRowsEngine.projectChatRows(events: [entry.sessionRowEvent]).first,
                      let replacement = updated.items.first else { return nil }
                items[i] = replacement
            }
            if index == blocks.count - 1 { items.append(contentsOf: extending) }
            let row = ChatRowsEngine.projectTurnProcess(id: old.id, items: items)
            result.replacements.append(.init(index: index, row: row, signature: row.hashValue))
        }
        result.suffix.index(additions, entries: page.appended, offset: prior.count, continuing: turns.last)
        let refresh = !result.suffix.anchors.isEmpty || page.appended.contains(where: Self.hasPatch)
            || page.updates.values.contains(where: Self.hasPatch)
        result.suffix.reportedTurnDiff = refresh ? Self.confirmedDiff(prior, page: page) : reportedTurnDiff
        return result
    }

    mutating func apply(_ delta: Delta) {
        overlap = nil
        appendedAt = blocks.count
        changedIndices = Set(delta.replacements.map(\.index))
        for edit in delta.replacements {
            indexMembers(edit.row, at: edit.index)
            blocks[edit.index] = .process(edit.row)
            signatures[edit.index] = edit.signature
        }
        let suffix = delta.suffix
        reportedTurnDiff = suffix.reportedTurnDiff
        if !suffix.planSteps.isEmpty { planSteps = suffix.planSteps }
        guard !suffix.blocks.isEmpty else { return }
        if let last = turns.last, let revised = suffix.turns.first, revised.key == last.key {
            if last != revised { turns[turns.count - 1] = revised }
            if suffix.turns.count > 1 { turns.append(contentsOf: suffix.turns.dropFirst()) }
        } else {
            turns.append(contentsOf: suffix.turns)
        }
        if !suffix.anchors.isEmpty {
            if let lastAssistantID { completedAssistantIDs.insert(lastAssistantID) }
            lastAssistantID = suffix.lastAssistantID
        } else if let id = suffix.lastAssistantID {
            lastAssistantID = id
        }
        completedAssistantIDs.formUnion(suffix.completedAssistantIDs)
        let blockStart = blocks.count
        let anchorStart = anchors.count
        for (id, index) in suffix.blockIndexByID { blockIndexByID[id] = blockStart + index }
        for (id, index) in suffix.anchorIndexByID { anchorIndexByID[id] = anchorStart + index }
        for (id, index) in suffix.anchorInsertionIndexByBlockID { anchorInsertionIndexByBlockID[id] = anchorStart + index }
        tailProcessIndex = suffix.tailProcessIndex.map { blockStart + $0 }
        blocks.append(contentsOf: suffix.blocks)
        signatures.append(contentsOf: suffix.signatures)
        anchors.append(contentsOf: suffix.anchors)
        choicePrompt = suffix.choicePrompt
    }

    enum Publication: Sendable {
        case forward(AgentTranscript.ForwardPage, Delta?)
        case replace(AgentTranscript, ChatTranscriptPresentation?, deferPublication: Bool)
    }

    @concurrent static func applying(
        _ page: JSONValue, to previous: AgentTranscript, visible: AgentTranscript,
        projection: Self, preservingHistory: Bool, viewport: ChatTextLayoutEngine.Viewport?
    ) async throws -> Publication {
        try Task.checkCancellation()
        if !visible.cursor.isEmpty, let forward = previous.prepareForward(page, preservingHistory: preservingHistory) {
            if forward.appended.isEmpty && forward.updates.isEmpty { return .forward(forward, nil) }
            if let delta = projection.delta(for: forward, prior: visible.entries) {
                viewport?.prepareVisibleRows(forward.appended[...])
                return .forward(forward, delta)
            }
        }
        var next = previous
        try next.apply(page, preservingHistory: preservingHistory, reserveForwardSpace: true)
        // Forward-only bridges may require multiple reads before replacing a preview.
        if next.hasMore, next.beforeOffset == nil, visible.cursor.isEmpty,
           (visible.identity.isEmpty || visible.identity == next.identity),
           !next.entries.contains(where: { $0.id == visible.entries.last?.id }) {
            return .replace(next, nil, deferPublication: true)
        }
        guard next.entries != visible.entries else { return .replace(next, nil, deferPublication: false) }
        let result = Self(entries: next.entries, previous: projection)
        try Task.checkCancellation()
        if let viewport {
            if page["mode"].string == "older" {
                viewport.prepareVisibleRows(next.entries.prefix(max(0, next.entries.count - visible.entries.count)))
            } else {
                viewport.prepareVisibleRows(next.entries[...])
            }
        }
        return .replace(next, result, deferPublication: false)
    }
}
