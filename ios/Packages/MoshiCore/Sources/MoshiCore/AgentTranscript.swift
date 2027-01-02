import Foundation

public struct AgentTranscriptEntry: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let kind: String
    public var text: String {
        didSet { previewFilePath = Self.findPreviewPath(name: name, text: text) }
    }
    public let name: String
    public let callID: String
    public var model: String
    public var result: String?
    public var failed: Bool
    public var at: String?
    public var startedAt: Double?
    public var endedAt: Double?
    public var toolKind: String?
    public var toolStatus: String?
    public var turnId: String?
    public var artifacts: [ChatArtifactModel]?
    public var approvalReceipt: ChatApprovalReceiptModel?
    // Preserve row anchors when a result or receipt folds into its tool.
    public var resultId: String?
    public var resultAt: String?
    public var receiptId: String?
    public private(set) var previewFilePath: String?

    private enum CodingKeys: String, CodingKey {
        case id, kind, text, name, callID, model, result, failed
        case at, startedAt, endedAt, toolKind, toolStatus, turnId, artifacts, approvalReceipt
        case resultId, resultAt, receiptId
    }

    public init(_ value: JSONValue) {
        id = value["id"].string ?? ""; kind = value["kind"].string ?? "notice"
        text = value["text"].string ?? ""; name = value["name"].string ?? ""
        callID = value["callID"].string ?? ""; model = value["model"].string ?? ""
        failed = value["failed"].bool
        result = value["result"].string
        at = value["at"].string
        startedAt = value["startedAt"].number
        endedAt = value["endedAt"].number
        toolKind = value["toolKind"].string
        toolStatus = value["toolStatus"].string
        turnId = value["turnId"].string
        if value["artifacts"] != .null {
            artifacts = try? decodeMobileResult([ChatArtifactModel].self, from: value["artifacts"])
        }
        if value["approvalReceipt"] != .null {
            approvalReceipt = try? decodeMobileResult(ChatApprovalReceiptModel.self, from: value["approvalReceipt"])
        }
        resultId = value["resultId"].string
        resultAt = value["resultAt"].string
        receiptId = value["receiptId"].string
        previewFilePath = Self.findPreviewPath(name: name, text: text)
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        kind = try values.decode(String.self, forKey: .kind)
        text = try values.decode(String.self, forKey: .text)
        name = try values.decodeIfPresent(String.self, forKey: .name) ?? ""
        callID = try values.decodeIfPresent(String.self, forKey: .callID) ?? ""
        model = try values.decodeIfPresent(String.self, forKey: .model) ?? ""
        result = try values.decodeIfPresent(String.self, forKey: .result)
        failed = try values.decodeIfPresent(Bool.self, forKey: .failed) ?? false
        at = try values.decodeIfPresent(String.self, forKey: .at)
        startedAt = try values.decodeIfPresent(Double.self, forKey: .startedAt)
        endedAt = try values.decodeIfPresent(Double.self, forKey: .endedAt)
        toolKind = try values.decodeIfPresent(String.self, forKey: .toolKind)
        toolStatus = try values.decodeIfPresent(String.self, forKey: .toolStatus)
        turnId = try values.decodeIfPresent(String.self, forKey: .turnId)
        artifacts = try values.decodeIfPresent([ChatArtifactModel].self, forKey: .artifacts)
        approvalReceipt = try values.decodeIfPresent(ChatApprovalReceiptModel.self, forKey: .approvalReceipt)
        resultId = try values.decodeIfPresent(String.self, forKey: .resultId)
        resultAt = try values.decodeIfPresent(String.self, forKey: .resultAt)
        receiptId = try values.decodeIfPresent(String.self, forKey: .receiptId)
        previewFilePath = Self.findPreviewPath(name: name, text: text)
    }

    private static func findPreviewPath(name: String, text: String) -> String? {
        AgentToolSummary.previewFilePath(tool: name.lowercased(), input: text)
    }

    fileprivate var startsTurn: Bool {
        kind == "user" && text.contains(where: { !$0.isWhitespace })
    }

    fileprivate var pairedCallID: String? {
        guard kind == "result" || (kind == "notice" && approvalReceipt != nil) else { return nil }
        let key = approvalReceipt?.toolCallId ?? callID
        return key.isEmpty ? nil : key
    }

    fileprivate mutating func attach(_ entry: AgentTranscriptEntry) -> Bool {
        guard turnId == nil || entry.turnId == nil || turnId == entry.turnId else { return false }
        if entry.kind == "result" {
            result = entry.text
            resultId = entry.id
            resultAt = entry.at
            toolStatus = entry.toolStatus ?? (entry.failed ? "failed" : "completed")
            failed = toolStatus == "failed"
            if toolStatus != "running" {
                endedAt = entry.endedAt ?? entry.at.flatMap(mobileISODate).map { $0.timeIntervalSince1970 * 1000 } ?? endedAt
            }
        } else {
            receiptId = entry.id
            approvalReceipt = entry.approvalReceipt
        }
        return true
    }
}

/// A bounded projection of the host's JSONL log. Identity changes replace the
/// projection; duplicate pages and tool completion never duplicate messages.
public struct AgentTranscript: Equatable, Sendable {
    public private(set) var entries: [AgentTranscriptEntry] = []
    public private(set) var identity = ""
    public private(set) var agentSessionID: String?
    public private(set) var cursor = ""
    public private(set) var state = "unknown"
    public private(set) var agent = ""
    public private(set) var sequence = 0
    public private(set) var hasMore = false
    public private(set) var truncated = false
    /// Nil for a legacy forward-only reader. Zero means the first record is loaded.
    public private(set) var beforeOffset: Int?
    public var hasOlder: Bool { hasEarlierInRecord || (beforeOffset ?? 0) > 0 }
    // The bridge only accepts a byte position between complete records. A
    // single expanded record may exceed the bubble budget, even at offset 0.
    private var earlierInRecord: [AgentTranscriptEntry] = []
    public var hasEarlierInRecord: Bool { !earlierInRecord.isEmpty }
    // Aligned with entries for seekable logs only. Several bubbles can share one JSONL record.
    private var recordOffsets: [Int] = []
    private var knownIDs: Set<String> = []
    private var latestToolByCallID: [String: Int] = [:]
    private static let liveLimit = 2_000
    /// History mode may retain more than the live window, but it still needs a
    /// hard bound while an Agent keeps streaming new records.
    public static let maxPreservedHistoryRecords = 8_000
    public private(set) var currentModel = ""
    public private(set) var contextUsage: AgentContextUsage?
    public private(set) var availableCommands: [AgentSlashCommand] = []
    public init() {}

    public init(previewEntries: [AgentTranscriptEntry], identity: String, agentSessionID: String? = nil) {
        entries = previewEntries
        rebuildIndex()
        self.identity = identity
        self.agentSessionID = agentSessionID
    }

    /// Compact model label for the chat composer, e.g. `claude-opus-5-5` -> `Opus 5.5`, `gpt-6.2-sol` -> `6.2 Sol`.
    public static func shortModelName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var base = trimmed
        // Strip trailing YYYYMMDD date stamp if present (e.g. claude-sonnet-4-5-20250929).
        if let range = base.range(of: #"-\d{8}$"#, options: .regularExpression) {
            base.removeSubrange(range)
        }
        let lower = base.lowercased()
        if lower.hasPrefix("claude-") {
            let rest = String(base.dropFirst("claude-".count))
            let parts = rest.split(separator: "-").map(String.init)
            if let family = parts.first, !family.isEmpty {
                let title = family.prefix(1).uppercased() + family.dropFirst()
                let tail = parts.dropFirst()
                if tail.isEmpty { return title }
                if tail.allSatisfy({ $0.allSatisfy(\.isNumber) }) {
                    return "\(title) \(tail.joined(separator: "."))"
                }
                return ([title] + tail).joined(separator: " ")
            }
        }
        if lower.hasPrefix("gpt-") {
            let rest = String(base.dropFirst("gpt-".count))
            let parts = rest.split(separator: "-").map { part -> String in
                let s = String(part)
                return s.first?.isLetter == true ? s.prefix(1).uppercased() + s.dropFirst() : s
            }
            if !parts.isEmpty { return parts.joined(separator: " ") }
        }
        if lower.hasPrefix("gemini-") {
            let rest = String(base.dropFirst("gemini-".count))
            let parts = rest.split(separator: "-").map { part -> String in
                let s = String(part)
                return s.first?.isLetter == true ? s.prefix(1).uppercased() + s.dropFirst() : s
            }
            if !parts.isEmpty { return "Gemini " + parts.joined(separator: " ") }
        }
        return base
    }

    public mutating func apply(_ page: JSONValue) throws {
        try apply(page, preservingHistory: false)
    }

    /// The live cursor and pane state always belong to the most recent forward
    /// read. A history response can arrive after a newer poll or a /clear.
    public mutating func apply(_ page: JSONValue, preservingHistory: Bool, reserveForwardSpace: Bool = false) throws {
        guard page["available"].bool, let nextIdentity = page["identity"].string else {
            throw MacError.server(page["reason"].string ?? "此会话尚未提供原生聊天记录，请使用终端。")
        }
        let mode = page["mode"].string
        let before = page["beforeOffset"].number.flatMap { Int(exactly: $0) }
        if mode == "older" {
            guard nextIdentity == identity, !page["reset"].bool, let start = beforeOffset,
                  let before, before >= 0, before < start else { return }
            // Search may skip directly to an earlier record. Rejoin any
            // local prefix before changing which record is first.
            restoreEarlierInRecord()
            prepend(page["events"].array, before: before)
            return
        }
        guard let nextCursor = page["cursor"].string else { throw MacError.invalidResponse }
        if nextIdentity != identity || page["reset"].bool || mode == "tail" {
            self = AgentTranscript()
            if let before, before >= 0 { beforeOffset = before }
        }
        let continuing = !cursor.isEmpty
        let priorCount = entries.count
        identity = nextIdentity
        commit(prepareEvents(page["events"].array))
        updatePane(page, cursor: nextCursor)
        guard entries.count > Self.liveLimit else { return }
        var cut = entries.count - Self.liveLimit
        if beforeOffset != nil {
            if preservingHistory {
                guard entries.count > Self.maxPreservedHistoryRecords else { return }
                cut = entries.count - Self.maxPreservedHistoryRecords
            }
            // Amortize rebuilding the index when a seekable feed is full.
            // Only evict complete records that can be read back on demand.
            if reserveForwardSpace, continuing, entries.count > priorCount, cut < 64,
               recordOffsets[64] > 0 {
                cut = 64
            }
            // Never discard half a multi-event record or create a gap in history.
            while cut > 0 && recordOffsets[cut - 1] == recordOffsets[cut] { cut -= 1 }
            if cut == 0 {
                guard preservingHistory else { return }
                cut = entries.count - Self.maxPreservedHistoryRecords
                earlierInRecord.append(contentsOf: entries.prefix(cut))
            } else {
                earlierInRecord = []
            }
            guard cut > 0 else { return }
            beforeOffset = recordOffsets[cut]
            recordOffsets.removeFirst(cut)
        } else {
            truncated = true
        }
        entries.removeFirst(cut)
        rebuildIndex()
    }

    /// A separate backward-only window. Its cursor is for older requests only.
    /// Keep offsets aligned and retain the requested row even in an oversized record.
    public func historyWindow(limit: Int, including id: String? = nil) -> Self {
        let count = min(max(1, limit), Self.maxPreservedHistoryRecords)
        if let id, earlierInRecord.contains(where: { $0.id == id }) {
            var expanded = self
            expanded.restoreEarlierInRecord()
            return expanded.historyWindow(limit: count, including: id)
        }
        guard beforeOffset != nil, entries.count > count else { return self }
        let target = id.flatMap { id in entries.firstIndex { $0.id == id } } ?? 0
        var start = min(max(0, target - count / 2), entries.count - count)
        while start > 0 && recordOffsets[start - 1] == recordOffsets[start] { start -= 1 }
        // If alignment pushed the target out, drop whole preceding records
        // before resorting to local continuation inside the target record.
        while start + count <= target, recordOffsets[start] != recordOffsets[target] {
            let offset = recordOffsets[start]
            repeat { start += 1 } while recordOffsets[start] == offset
        }
        var result = self
        if start > 0 { result.earlierInRecord = [] }
        if start + count <= target {
            let cut = min(target - count / 2, entries.count - count)
            result.earlierInRecord.append(contentsOf: entries[start..<cut])
            start = cut
        }
        let range = start..<min(entries.count, start + count)
        if start > 0 { result.beforeOffset = recordOffsets[start] }
        result.entries = Array(entries[range])
        result.recordOffsets = Array(recordOffsets[range])
        result.knownIDs = []
        result.latestToolByCallID = [:]
        result.indexEntries(from: 0)
        return result
    }

    /// Consume the local part of this record before requesting earlier JSONL.
    public func earlierRecordWindow(limit: Int = Self.maxPreservedHistoryRecords) -> Self? {
        guard let last = earlierInRecord.last else { return nil }
        return historyWindow(limit: limit, including: last.id)
    }

    private mutating func restoreEarlierInRecord() {
        guard hasEarlierInRecord, let offset = recordOffsets.first else { return }
        entries = earlierInRecord + entries
        recordOffsets = Array(repeating: offset, count: earlierInRecord.count) + recordOffsets
        earlierInRecord = []
        rebuildIndex()
    }

    /// A normal forward read has no reason to duplicate the live window.
    /// Prepare immutable additions and completed calls off the UI actor. The
    /// caller commits only after verifying its polling generation is current.
    public struct ForwardPage: Sendable {
        public fileprivate(set) var appended: [AgentTranscriptEntry] = []
        public fileprivate(set) var updates: [Int: AgentTranscriptEntry] = [:]
        fileprivate var offsets: [Int] = []
        fileprivate var model: String
        fileprivate let count: Int
        fileprivate let identity: String
        fileprivate let cursor: String
        fileprivate var page: JSONValue = [:]
    }

    public func prepareForward(_ page: JSONValue, preservingHistory: Bool) -> ForwardPage? {
        guard !cursor.isEmpty, page["available"].bool, page["identity"].string == identity,
              page["cursor"].string != nil, !page["reset"].bool,
              page["mode"].string != "older", page["mode"].string != "tail" else { return nil }
        var change = prepareEvents(page["events"].array)
        let limit = preservingHistory && beforeOffset != nil ? Self.maxPreservedHistoryRecords : Self.liveLimit
        // One large JSONL record may extend beyond the nominal live limit.
        // Unchanged pages with that same record do not need another trim.
        if entries.count + change.appended.count > limit {
            guard change.appended.isEmpty, beforeOffset != nil, !preservingHistory,
                  recordOffsets.first == recordOffsets[entries.count - limit] else { return nil }
        }
        change.page = page
        return change
    }

    public mutating func applyForward(_ change: ForwardPage) throws {
        guard change.identity == identity, change.count == entries.count, change.cursor == cursor,
              let nextCursor = change.page["cursor"].string,
              change.updates.allSatisfy({ entries[$0.key].id == $0.value.id }) else { throw MacError.invalidResponse }
        commit(change)
        updatePane(change.page, cursor: nextCursor)
    }

    private mutating func updatePane(_ page: JSONValue, cursor: String) {
        self.cursor = cursor
        if let id = page["agentSessionID"].string, !id.isEmpty { agentSessionID = id }
        state = page["state"].string ?? "unknown"
        if let value = page["agent"].string { agent = value }
        sequence = page["sequence"].number.flatMap { Int(exactly: $0) } ?? 0
        hasMore = page["hasMore"].bool
        if let model = page["model"].string, !model.isEmpty { currentModel = model }
        if let usage = AgentContextUsage(page["contextUsage"]) { contextUsage = usage }
        if case .array(let commands) = page["availableCommands"] {
            availableCommands = commands.compactMap(AgentSlashCommand.init)
        }
    }

    private func prepareEvents(_ events: [JSONValue]) -> ForwardPage {
        var change = ForwardPage(model: currentModel, count: entries.count, identity: identity, cursor: cursor)
        var newIDs = Set<String>()
        var newTools: [String: Int] = [:]
        var canMatchPreviousPage = true
        for value in events {
            guard let id = value["id"].string, !id.isEmpty, !knownIDs.contains(id), !newIDs.contains(id) else { continue }
            var entry = AgentTranscriptEntry(value)
            if entry.kind == "metadata" {
                if !entry.model.isEmpty { change.model = entry.model }
                continue
            }
            if entry.startsTurn {
                newTools.removeAll(keepingCapacity: true)
                canMatchPreviousPage = false
            }
            if let call = entry.pairedCallID {
                if let index = newTools[call] {
                    if change.appended[index].attach(entry) { continue }
                } else if canMatchPreviousPage, let index = latestToolByCallID[call] {
                    // Several updates in one poll (e.g. approval then output)
                    // must build on one another.
                    var tool = change.updates[index] ?? entries[index]
                    if tool.attach(entry) {
                        change.updates[index] = tool == entries[index] ? nil : tool
                        continue
                    }
                }
            }
            newIDs.insert(id)
            if entry.kind == "tool", !entry.callID.isEmpty { newTools[entry.callID] = change.appended.count }
            if entry.kind == "assistant" {
                if entry.model.isEmpty { entry.model = change.model }
                else { change.model = entry.model }
            }
            if let beforeOffset {
                let offset = value["offset"].number.flatMap { Int(exactly: $0) } ?? beforeOffset
                change.offsets.append(max(beforeOffset, offset))
            }
            change.appended.append(entry)
        }
        return change
    }

    private mutating func commit(_ change: ForwardPage) {
        currentModel = change.model
        for (index, tool) in change.updates { entries[index] = tool }
        guard !change.appended.isEmpty else { return }
        let first = entries.count
        entries.append(contentsOf: change.appended)
        recordOffsets.append(contentsOf: change.offsets)
        indexEntries(from: first)
    }

    private mutating func rebuildIndex() {
        knownIDs.removeAll(keepingCapacity: true)
        latestToolByCallID.removeAll(keepingCapacity: true)
        indexEntries(from: 0)
    }

    private mutating func indexEntries(from start: Int) {
        for index in start..<entries.count {
            let entry = entries[index]
            knownIDs.insert(entry.id)
            if entry.startsTurn { latestToolByCallID.removeAll(keepingCapacity: true) }
            if entry.kind == "tool", !entry.callID.isEmpty { latestToolByCallID[entry.callID] = index }
        }
    }

    private mutating func prepend(_ events: [JSONValue], before: Int) {
        beforeOffset = before
        guard !events.isEmpty else { return }
        var older = AgentTranscript()
        older.beforeOffset = before
        older.commit(older.prepareEvents(events))
        if currentModel.isEmpty { currentModel = older.currentModel }

        // Resolve an orphan result at the seam only against a preceding call.
        // A newer tool with the same callID shadows the older one.
        var calls: [String: Int] = [:]
        var merged: [AgentTranscriptEntry] = []
        var offsets: [Int] = []
        merged.reserveCapacity(older.entries.count + entries.count)
        offsets.reserveCapacity(merged.capacity)
        for (index, entry) in older.entries.enumerated() where !knownIDs.contains(entry.id) {
            if entry.startsTurn { calls.removeAll(keepingCapacity: true) }
            if entry.kind == "tool", !entry.callID.isEmpty { calls[entry.callID] = merged.count }
            merged.append(entry)
            offsets.append(older.recordOffsets[index])
        }
        var inheritedModel = older.currentModel
        for (index, value) in entries.enumerated() {
            var entry = value
            if entry.startsTurn { calls.removeAll(keepingCapacity: true) }
            if let call = entry.pairedCallID, let tool = calls[call], merged[tool].attach(entry) { continue }
            if entry.kind == "tool" { calls.removeValue(forKey: entry.callID) }
            if entry.kind == "assistant" {
                if entry.model.isEmpty { entry.model = inheritedModel }
                else { inheritedModel = entry.model }
            }
            merged.append(entry)
            offsets.append(recordOffsets[index])
        }
        entries = merged
        recordOffsets = offsets
        rebuildIndex()
    }
}
