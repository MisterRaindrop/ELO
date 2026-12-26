import MoshiCore

/// Runs of tools share a card. Only the most recent plan is pinned.
enum ChatBlock: Identifiable, Sendable {
    case entry(AgentTranscriptEntry)
    case tools([AgentTranscriptEntry])
    case plan(AgentTranscriptEntry, AgentPlan)

    var id: String {
        switch self {
        case .entry(let entry), .plan(let entry, _): entry.id
        case .tools(let entries): "tools-" + (entries.first?.id ?? "")
        }
    }

    static func group(_ entries: [AgentTranscriptEntry]) -> [ChatBlock] {
        let latestPlan = entries.indices.reversed().lazy.compactMap { index -> (Int, AgentPlan)? in
            let entry = entries[index]
            guard entry.kind == "tool", let plan = AgentPlan(name: entry.name, input: entry.text) else { return nil }
            return (index, plan)
        }.first
        var blocks: [ChatBlock] = []
        blocks.reserveCapacity(entries.count)
        var index = 0
        while index < entries.count {
            let entry = entries[index]
            if let (planIndex, plan) = latestPlan, index == planIndex {
                blocks.append(.plan(entry, plan))
                index += 1
            } else if entry.kind == "tool" {
                let start = index
                repeat { index += 1 } while index < entries.count && entries[index].kind == "tool" && index != latestPlan?.0
                blocks.append(.tools(Array(entries[start..<index])))
            } else {
                blocks.append(.entry(entry))
                index += 1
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
    private(set) var toolIndices: [Int] = []
    private(set) var blocks: [ChatBlock] = []
    private(set) var signatures: [Int] = []
    private(set) var blockIndexByID: [String: Int] = [:]
    private(set) var anchorInsertionIndexByBlockID: [String: Int] = [:]
    private(set) var summaries: [String: ChatToolGroupSummary] = [:]
    private(set) var anchors: [ChatJumpAnchor] = []
    private(set) var anchorIndexByID: [String: Int] = [:]
    private(set) var choicePrompt: ApprovalChoices.NumberedPrompt?

    init(entries: [AgentTranscriptEntry] = [], previous: Self? = nil) {
        index(ChatBlock.group(entries), entries: entries, offset: 0, previous: previous)
        // A seekable transcript trims whole records in batches. Find the
        // longest unchanged run off the UI actor, including grouped tools.
        guard let previous else { return }
        var run: Overlap?
        for i in blocks.indices {
            let id = blocks[i].id
            guard let j = previous.blockIndexByID[id], previous.blocks[j].id == id,
                  previous.signatures[j] == signatures[i] else { run = nil; continue }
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
                                offset: Int, previous: Self? = nil) {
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
            case .tools(let run):
                toolIndices.append(index)
                for member in run { blockIndexByID[member.id] = index }
                if let previous, let old = previous.blockIndexByID[id],
                   case .tools(let prior) = previous.blocks[old], prior == run {
                    signatures.append(previous.signatures[old])
                    summaries[id] = previous.summaries[id]
                } else {
                    signatures.append(run.hashValue)
                    if run.count >= 3 { summaries[id] = ChatOutline.summarizeToolRun(run, working: true) }
                }
            case .entry(let entry), .plan(let entry, _):
                if let previous, let old = previous.blockIndexByID[id],
                   case .entry(let prior) = previous.blocks[old], prior == entry {
                    signatures.append(previous.signatures[old])
                } else {
                    signatures.append(entry.hashValue)
                }
                if entry.kind == "user" { preceding += 1 }
            }
            blocks.append(block)
        }
    }

    struct Delta: Sendable {
        struct Replacement: Sendable {
            let index: Int
            let block: ChatBlock
            let signature: Int
            let summary: ChatToolGroupSummary?
        }
        var replacements: [Replacement] = []
        var suffix = ChatTranscriptPresentation()
    }

    private func delta(for page: AgentTranscript.ForwardPage, offset: Int) -> Delta? {
        var result = Delta()
        var additions = ChatBlock.group(page.appended)
        // A new pinned plan demotes the previous pin and may merge runs far
        // from the tail. This uncommon structural change needs regrouping.
        guard !additions.contains(where: { if case .plan = $0 { true } else { false } }) else { return nil }
        var edits: [Int: [String: AgentTranscriptEntry]] = [:]
        for tool in page.updates.values {
            guard let index = blockIndexByID[tool.id] else { return nil }
            edits[index, default: [:]][tool.id] = tool
        }
        var extending: [AgentTranscriptEntry] = []
        if case .tools? = blocks.last, case .tools(let run)? = additions.first {
            extending = run
            additions.removeFirst()
            if edits[blocks.count - 1] == nil { edits[blocks.count - 1] = [:] }
        }
        for (index, changes) in edits {
            switch blocks[index] {
            case .tools(let old):
                var run = old.map { changes[$0.id] ?? $0 }
                if index == blocks.count - 1 { run.append(contentsOf: extending) }
                let summary = run.count >= 3 ? ChatOutline.summarizeToolRun(run, working: true) : nil
                result.replacements.append(.init(index: index, block: .tools(run), signature: run.hashValue, summary: summary))
            case .plan(let old, let plan):
                guard let entry = changes[old.id] else { return nil }
                result.replacements.append(.init(index: index, block: .plan(entry, plan), signature: entry.hashValue, summary: nil))
            case .entry:
                return nil
            }
        }
        result.suffix.index(additions, entries: page.appended, offset: offset)
        return result
    }

    mutating func apply(_ delta: Delta) {
        overlap = nil
        appendedAt = blocks.count
        changedIndices = Set(delta.replacements.map(\.index))
        for edit in delta.replacements {
            if case .tools(let before) = blocks[edit.index], case .tools(let after) = edit.block {
                for member in after.dropFirst(before.count) { blockIndexByID[member.id] = edit.index }
            }
            blocks[edit.index] = edit.block
            signatures[edit.index] = edit.signature
            summaries[edit.block.id] = edit.summary
        }
        let suffix = delta.suffix
        guard !suffix.blocks.isEmpty else { return }
        let blockStart = blocks.count
        let anchorStart = anchors.count
        for (id, index) in suffix.blockIndexByID { blockIndexByID[id] = blockStart + index }
        for (id, index) in suffix.anchorIndexByID { anchorIndexByID[id] = anchorStart + index }
        for (id, index) in suffix.anchorInsertionIndexByBlockID { anchorInsertionIndexByBlockID[id] = anchorStart + index }
        for (id, summary) in suffix.summaries { summaries[id] = summary }
        toolIndices.append(contentsOf: suffix.toolIndices.map { blockStart + $0 })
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
            if let delta = projection.delta(for: forward, offset: visible.entries.count) {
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
