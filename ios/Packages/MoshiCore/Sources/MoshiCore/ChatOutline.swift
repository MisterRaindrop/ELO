import Foundation

public struct ChatJumpAnchor: Identifiable, Equatable, Sendable {
    public let entryID: String
    public let index: Int
    public let preview: String
    public var id: String { entryID }
}

public enum ChatAnchorStep: Equatable, Sendable {
    /// The index is a position in the anchor array.
    case scrollToAnchor(index: Int, entryID: String)
    case scrollToBottom
    case none
}

public struct ChatAnchorState: Equatable, Sendable {
    public let canStepUp: Bool
    public let canStepDown: Bool
    /// The first visible anchor, or the selected anchor when none are visible.
    public let currentIndex: Int?
}

public enum ChatAnchorNavigator {
    public static func state(
        anchorCount: Int, visibleIndices: Set<Int>, selectedIndex: Int?, atBottom: Bool,
        anchorInsertionIndex: Int? = nil
    ) -> ChatAnchorState {
        guard anchorCount > 0 else {
            return ChatAnchorState(canStepUp: false, canStepDown: false, currentIndex: nil)
        }

        let up = destination(
            direction: -1, anchorCount: anchorCount, visibleIndices: visibleIndices,
            selectedIndex: selectedIndex, atBottom: atBottom, anchorInsertionIndex: anchorInsertionIndex
        )
        let down = destination(
            direction: 1, anchorCount: anchorCount, visibleIndices: visibleIndices,
            selectedIndex: selectedIndex, atBottom: atBottom, anchorInsertionIndex: anchorInsertionIndex
        )
        let reference = visibleIndices.min() ?? selectedIndex
        return ChatAnchorState(
            canStepUp: up != .none,
            canStepDown: down != .none,
            currentIndex: reference.flatMap { (0..<anchorCount).contains($0) ? $0 : nil }
        )
    }

    /// An insertion index is the number of questions above the top visible block.
    /// It supplies a reference inside a long answer with no question on screen.
    public static func step(
        direction: Int, anchors: [ChatJumpAnchor], visibleIndices: Set<Int>, selectedIndex: Int?, atBottom: Bool,
        anchorInsertionIndex: Int? = nil
    ) -> ChatAnchorStep {
        switch destination(
            direction: direction, anchorCount: anchors.count, visibleIndices: visibleIndices,
            selectedIndex: selectedIndex, atBottom: atBottom, anchorInsertionIndex: anchorInsertionIndex
        ) {
        case .anchor(let index): return .scrollToAnchor(index: index, entryID: anchors[index].entryID)
        case .bottom: return .scrollToBottom
        case .none: return .none
        }
    }

    private enum Destination: Equatable {
        case anchor(Int)
        case bottom
        case none
    }

    private static func destination(
        direction: Int, anchorCount: Int, visibleIndices: Set<Int>, selectedIndex: Int?, atBottom: Bool,
        anchorInsertionIndex: Int?
    ) -> Destination {
        guard anchorCount > 0 else { return .none }
        let lastIndex = anchorCount - 1
        let insertion = anchorInsertionIndex.map { min(max(0, $0), anchorCount) }

        switch direction {
        case -1:
            let firstVisible = visibleIndices.min()
            if atBottom {
                if visibleIndices.contains(lastIndex), let firstVisible, firstVisible > 0 {
                    return .anchor(firstVisible - 1)
                }
                return .anchor(lastIndex)
            }
            let reference = firstVisible ?? selectedIndex ?? insertion ?? anchorCount
            guard reference > 0 else { return .none }
            return .anchor(min(reference - 1, lastIndex))
        case 1:
            guard !atBottom else { return .none }
            let reference = visibleIndices.max() ?? selectedIndex ?? (insertion ?? 0) - 1
            if reference >= lastIndex { return .bottom }
            return .anchor(max(reference + 1, 0))
        default:
            return .none
        }
    }
}

public struct ChatToolGroupSummary: Identifiable, Equatable, Sendable {
    public let id: String
    /// Indices in the same entry array supplied to `ChatOutline.toolGroups`.
    public let entryRange: Range<Int>
    public let toolNames: [String]
    public let hasError: Bool
    public let isRunning: Bool
    public let label: String
    public var count: Int { entryRange.count }

    /// Suppress the pending indicator when an otherwise unchanged run is no longer active.
    public func withSessionWorking(_ working: Bool) -> Self {
        guard !working, isRunning else { return self }
        return Self(id: id, entryRange: entryRange, toolNames: toolNames, hasError: hasError, isRunning: false, label: label)
    }
}

public enum SpecialMarkdownBlock: Equatable, Sendable {
    case mermaid(String)
    case math(String)

    /// Use with a Markdown renderer that has already split the document into fenced blocks.
    public init?(language: String, content: String) {
        switch language.split(whereSeparator: \.isWhitespace).first?.lowercased() {
        case "mermaid": self = .mermaid(content)
        case "math", "latex", "tex": self = .math(content)
        default: return nil
        }
    }
}

public enum ChatOutline {
    public static func jumpAnchors(in transcript: AgentTranscript) -> [ChatJumpAnchor] {
        jumpAnchors(in: transcript.entries)
    }

    public static func jumpAnchors(in entries: [AgentTranscriptEntry]) -> [ChatJumpAnchor] {
        jumpAnchors(in: entries, startingAt: 0)
    }

    /// Preserve absolute entry indices when only an appended suffix needs indexing.
    public static func jumpAnchors(in entries: [AgentTranscriptEntry], startingAt index: Int, offset: Int = 0) -> [ChatJumpAnchor] {
        entries.indices.dropFirst(max(0, index)).compactMap { index in
            let entry = entries[index]
            guard entry.kind == "user" else { return nil }
            return ChatJumpAnchor(entryID: entry.id, index: offset + index, preview: preview(entry.text))
        }
    }

    public static func toolGroups(in transcript: AgentTranscript) -> [ChatToolGroupSummary] {
        toolGroups(in: transcript.entries, working: transcript.state == "working")
    }

    public static func toolGroups(in entries: [AgentTranscriptEntry], working: Bool = false) -> [ChatToolGroupSummary] {
        let currentTurnStart = entries.lastIndex { $0.kind == "user" }.map { $0 + 1 } ?? 0
        var groups: [ChatToolGroupSummary] = []
        var index = 0
        while index < entries.count {
            guard entries[index].kind == "tool" else { index += 1; continue }
            let start = index
            repeat { index += 1 } while index < entries.count && entries[index].kind == "tool"
            let range = start..<index
            groups.append(toolGroup(entries[range], working: working && start >= currentTurnStart))
        }
        return groups
    }

    /// Summarizes an already grouped run, such as one separated by a pinned plan card.
    public static func summarizeToolRun(_ entries: [AgentTranscriptEntry], working: Bool) -> ChatToolGroupSummary? {
        guard !entries.isEmpty else { return nil }
        return toolGroup(entries[...], working: working)
    }

    /// Finds closed top-level Mermaid and math fences, including standalone `$$` delimiters.
    public static func specialBlocks(in markdown: String) -> [SpecialMarkdownBlock] {
        var blocks: [SpecialMarkdownBlock] = []
        var fence: MarkdownFence?
        var body: [Substring] = []
        for line in markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            if let open = fence {
                if open.closes(line) {
                    if let block = SpecialMarkdownBlock(language: open.info, content: body.joined(separator: "\n")) {
                        blocks.append(block)
                    }
                    body.removeAll(keepingCapacity: true)
                    fence = nil
                } else if open.isSpecial {
                    body.append(line.dropFirst(line.prefix(while: { $0 == " " }).prefix(open.indent).count))
                }
            } else {
                fence = MarkdownFence(line)
            }
        }
        return blocks
    }

    private static func preview(_ text: String) -> String {
        let limit = 80
        var result = ""
        var needsSpace = false
        var length = 0
        for character in text {
            if character.isWhitespace {
                needsSpace = !result.isEmpty
                continue
            }
            if needsSpace { result.append(" "); length += 1 }
            result.append(character)
            length += 1
            if length > limit { return String(result.prefix(limit - 1)) + "…" }
            needsSpace = false
        }
        return result
    }

    private static func toolGroup(_ entries: ArraySlice<AgentTranscriptEntry>, working: Bool) -> ChatToolGroupSummary {
        var names: [String] = []
        var seenNames: Set<String> = []
        var readPaths: Set<String> = []
        var counts: [AgentToolSummary.Kind: Int] = [:]
        for entry in entries {
            let name = entry.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if names.count < 3, !name.isEmpty, seenNames.insert(name.lowercased()).inserted { names.append(name) }
            let summary = AgentToolSummary(name: name, input: entry.text)
            if summary.kind == .read, !summary.detail.isEmpty, !readPaths.insert(summary.detail).inserted { continue }
            counts[summary.kind, default: 0] += 1
        }
        let labels: [(AgentToolSummary.Kind, (Int) -> String)] = [
            (.read, { "读取 \($0) 个文件" }),
            (.search, { "搜索 \($0) 次" }),
            (.edit, { "修改 \($0) 次" }),
            (.command, { "运行 \($0) 条命令" }),
            (.other, { "调用 \($0) 次工具" }),
        ]
        let label = labels.compactMap { kind, format in counts[kind].map(format) }.joined(separator: " · ")
        return ChatToolGroupSummary(
            id: "tools-" + entries[entries.startIndex].id,
            entryRange: entries.startIndex..<entries.endIndex,
            toolNames: names,
            hasError: entries.contains(where: \.failed),
            isRunning: working && entries.contains { $0.result == nil && !$0.failed },
            label: label
        )
    }
}

/// Shared by the outline and the choice parser so quoted examples in code stay inert.
struct MarkdownFence: Sendable {
    let mark: Character
    let length: Int
    let indent: Int
    let info: String
    let isSpecial: Bool

    init?(_ line: Substring) {
        let indent = line.prefix(while: { $0 == " " }).count
        let trimmed = line.dropFirst(indent)
        guard indent <= 3, let mark = trimmed.first, mark == "`" || mark == "~" || mark == "$" else { return nil }
        let length = trimmed.prefix(while: { $0 == mark }).count
        let info = trimmed.dropFirst(length).trimmingCharacters(in: .whitespaces)
        if mark == "$" {
            guard length == 2, info.isEmpty else { return nil }
            self.info = "math"
        } else {
            guard length >= 3, mark != "`" || !info.contains("`") else { return nil }
            self.info = info
        }
        self.mark = mark
        self.length = length
        self.indent = indent
        isSpecial = SpecialMarkdownBlock(language: self.info, content: "") != nil
    }

    func closes(_ line: Substring) -> Bool {
        let indent = line.prefix(while: { $0 == " " }).count
        guard indent <= 3 else { return false }
        let trimmed = line.dropFirst(indent)
        let length = trimmed.prefix(while: { $0 == mark }).count
        return (mark == "$" ? length == self.length : length >= self.length)
            && trimmed.dropFirst(length).allSatisfy(\.isWhitespace)
    }
}
