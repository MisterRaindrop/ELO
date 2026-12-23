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

/// One immutable snapshot per visible revision. Grouping, hashing large strings,
/// parsing prompts and indexing jumps all happen before the MainActor publishes it.
struct ChatTranscriptPresentation: Sendable {
    private(set) var appendedAt: Int?
    private(set) var blocks: [ChatBlock] = []
    private(set) var signatures: [Int] = []
    private(set) var blockIndexByID: [String: Int] = [:]
    private(set) var anchorInsertionIndexByBlockID: [String: Int] = [:]
    private(set) var summaries: [String: ChatToolGroupSummary] = [:]
    private(set) var anchors: [ChatJumpAnchor] = []
    private(set) var anchorIndexByID: [String: Int] = [:]
    private(set) var choicePrompt: ApprovalChoices.NumberedPrompt?

    init(entries: [AgentTranscriptEntry] = [], previous: Self? = nil) {
        index(ChatBlock.group(entries), entries: entries, startingAt: 0, previous: previous)
    }

    private mutating func index(_ added: [ChatBlock], entries: [AgentTranscriptEntry],
                                startingAt start: Int, previous: Self? = nil) {
        var preceding = anchors.count
        for anchor in ChatOutline.jumpAnchors(in: entries, startingAt: start) {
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

    @concurrent static func applying(
        _ page: JSONValue, to previous: AgentTranscript, visible: AgentTranscript,
        projection: Self, preservingHistory: Bool, viewport: ChatTextLayoutEngine.Viewport?
    ) async throws -> (AgentTranscript, Self?, deferPublication: Bool) {
        try Task.checkCancellation()
        var next = previous
        try next.apply(page, preservingHistory: preservingHistory)
        // An old Mac ignores tail and sends forward pages. Don't publish each
        // intermediate page or render it behind a newer cached preview.
        if next.hasMore, next.beforeOffset == nil, visible.cursor.isEmpty,
           (visible.identity.isEmpty || visible.identity == next.identity),
           !next.entries.contains(where: { $0.id == visible.entries.last?.id }) {
            return (next, nil, true)
        }
        guard next.entries != visible.entries else { return (next, nil, false) }
        let start = visible.entries.count
        let appended = next.entries.dropFirst(start)
        var result: Self
        if start > 0, !appended.isEmpty, !appended.contains(where: { $0.kind == "tool" }),
           next.entries.prefix(start).elementsEqual(visible.entries) {
            // Most streaming pages only append messages. Keep the existing tool
            // summaries, text signatures and anchor previews intact.
            result = projection
            result.appendedAt = result.blocks.count
            result.index(appended.map(ChatBlock.entry), entries: next.entries, startingAt: start)
        } else {
            result = Self(entries: next.entries, previous: projection)
        }
        try Task.checkCancellation()
        if let viewport {
            if page["mode"].string == "older" {
                viewport.prepareVisibleRows(next.entries.prefix(max(0, next.entries.count - start)))
            } else {
                viewport.prepareVisibleRows(result.appendedAt == nil ? next.entries[...] : appended)
            }
        }
        return (next, result, false)
    }
}
