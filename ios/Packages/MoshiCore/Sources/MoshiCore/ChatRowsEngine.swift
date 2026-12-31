// Port of ELO's chat-rows.ts and chat-turns.ts, based on Orca native chat.
// Copyright (c) 2026 Lovecast Inc. MIT license, see THIRD_PARTY_NOTICES.md.
import Foundation

public enum ChatProcessPhase: String, Hashable, Sendable {
    case processing, thinking, exploring, running, editing, calling
}

public enum ChatToolVerb: String, Hashable, Sendable {
    case ran, read, edited, wrote, searched, listed, fetched, searchedWeb, subagent, todos, plan, asked, viewed, called
}

/// Daily Chat sends separate events. A cached session transcript may already
/// have folded the result and approval into its tool. Both retain their anchors.
public struct ChatRowEvent: Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let text: String
    public let name: String?
    public let callID: String?
    public let model: String?
    public let failed: Bool?
    public let at: String?
    public let pending: Bool?
    public let turnActivity: JSONValue?
    public let approvalReceipt: ChatApprovalReceiptModel?
    public let turnId: String?
    public let startedAt: Double?
    public let endedAt: Double?
    public let toolKind: String?
    public let toolStatus: String?
    public let artifacts: [ChatArtifactModel]?
    public let result: String?
    public let resultId: String?
    public let resultAt: String?
    public let receiptId: String?

    public init(
        id: String, kind: String, text: String = "", name: String? = nil, callID: String? = nil,
        model: String? = nil, failed: Bool? = nil, at: String? = nil, pending: Bool? = nil,
        turnActivity: JSONValue? = nil, approvalReceipt: ChatApprovalReceiptModel? = nil, turnId: String? = nil,
        startedAt: Double? = nil, endedAt: Double? = nil, toolKind: String? = nil, toolStatus: String? = nil,
        artifacts: [ChatArtifactModel]? = nil, result: String? = nil, resultId: String? = nil,
        resultAt: String? = nil, receiptId: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.name = name
        self.callID = callID
        self.model = model
        self.failed = failed
        self.at = at
        self.pending = pending
        self.turnActivity = turnActivity
        self.approvalReceipt = approvalReceipt
        self.turnId = turnId
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.toolKind = toolKind
        self.toolStatus = toolStatus
        self.artifacts = artifacts
        self.result = result
        self.resultId = resultId
        self.resultAt = resultAt
        self.receiptId = receiptId
    }

    public init(_ event: DailyChatEvent) {
        self.init(id: event.id, kind: event.kind, text: event.text, name: event.name, callID: event.callID,
                  model: event.model, failed: event.failed, at: event.at, pending: event.pending,
                  turnActivity: event.turnActivity, approvalReceipt: event.approvalReceipt, turnId: event.turnId,
                  startedAt: event.startedAt, endedAt: event.endedAt, toolKind: event.toolKind,
                  toolStatus: event.toolStatus, artifacts: event.artifacts)
    }

    public init(_ entry: AgentTranscriptEntry) {
        self.init(id: entry.id, kind: entry.kind, text: entry.text, name: entry.name, callID: entry.callID,
                  model: entry.model, failed: entry.failed, at: entry.at, approvalReceipt: entry.approvalReceipt,
                  turnId: entry.turnId, startedAt: entry.startedAt, endedAt: entry.endedAt, toolKind: entry.toolKind,
                  toolStatus: entry.toolStatus, artifacts: entry.artifacts, result: entry.result,
                  resultId: entry.resultId, resultAt: entry.resultAt, receiptId: entry.receiptId)
    }

    fileprivate var hasText: Bool { text.contains(where: { !$0.isWhitespace }) }
    fileprivate var startsTurn: Bool { kind == "user" && hasText }
}

public struct ChatToolRow: Hashable, Sendable {
    public let event: ChatRowEvent
    public let result: ChatRowEvent?
    public let receiptId: String?
    public internal(set) var running: Bool
    public let approvalReceipt: ChatApprovalReceiptModel?

    public init(
        event: ChatRowEvent, result: ChatRowEvent? = nil, receiptId: String? = nil, running: Bool = false,
        approvalReceipt: ChatApprovalReceiptModel? = nil
    ) {
        self.event = event
        self.result = result
        self.receiptId = receiptId
        self.running = running
        self.approvalReceipt = approvalReceipt
    }
}

public enum ChatProcessItem: Hashable, Sendable {
    case tool(ChatToolRow)
    case thinking(ChatRowEvent)

    public var event: ChatRowEvent {
        switch self {
        case .tool(let tool): tool.event
        case .thinking(let event): event
        }
    }
}

public struct ChatProcessRow: Hashable, Sendable, Identifiable {
    public let id: String
    public let items: [ChatProcessItem]
    public let toolCount: Int
    public let thinkingCount: Int
    public let failedCount: Int
    public let running: Bool
    public let waiting: Bool
    public let placeholder: Bool
    public let phase: ChatProcessPhase
    public let activeDetail: String?
    public let startedAt: Double?
    public let endedAt: Double?
    public let waitingSince: Double?
    public let waitedMs: Double?
    public let interrupted: Bool
    public let lastToolFailed: Bool

    public init(
        id: String, items: [ChatProcessItem], toolCount: Int, thinkingCount: Int, failedCount: Int, running: Bool,
        waiting: Bool, placeholder: Bool, phase: ChatProcessPhase, activeDetail: String? = nil,
        startedAt: Double? = nil, endedAt: Double? = nil, waitingSince: Double? = nil, waitedMs: Double? = nil,
        interrupted: Bool = false, lastToolFailed: Bool = false
    ) {
        self.id = id
        self.items = items
        self.toolCount = toolCount
        self.thinkingCount = thinkingCount
        self.failedCount = failedCount
        self.running = running
        self.waiting = waiting
        self.placeholder = placeholder
        self.phase = phase
        self.activeDetail = activeDetail
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.waitingSince = waitingSince
        self.waitedMs = waitedMs
        self.interrupted = interrupted
        self.lastToolFailed = lastToolFailed
    }
}

public struct ChatCollapsedProcessSegment: Hashable, Sendable {
    public enum Position: String, Hashable, Sendable { case leading, between }

    public let key: String
    public let position: Position
    public let startIndex: Int
    public let endIndex: Int
    public let itemCount: Int
    public let toolCount: Int
    public let thinkingCount: Int
    public let failedCount: Int

    public init(
        key: String, position: Position, startIndex: Int, endIndex: Int, itemCount: Int, toolCount: Int,
        thinkingCount: Int, failedCount: Int
    ) {
        self.key = key
        self.position = position
        self.startIndex = startIndex
        self.endIndex = endIndex
        self.itemCount = itemCount
        self.toolCount = toolCount
        self.thinkingCount = thinkingCount
        self.failedCount = failedCount
    }
}

public enum ChatProcessSegment: Hashable, Sendable {
    case item(ChatProcessItem, index: Int)
    case collapsed(ChatCollapsedProcessSegment)
}

public enum ChatDisplayRow: Hashable, Sendable, Identifiable {
    case message(ChatRowEvent)
    case process(ChatProcessRow)
    case artifact(id: String, eventId: String, artifact: ChatArtifactModel)
    case result(ChatRowEvent)
    case notice(ChatRowEvent)

    public var id: String {
        switch self {
        case .message(let event), .notice(let event), .result(let event): event.id
        case .process(let process): process.id
        case .artifact(let id, _, _): id
        }
    }
}

public struct ChatTurnNode: Hashable, Sendable, Identifiable {
    public var id: String { key }
    public let key: String
    public let userEventId: String
    public let turnId: String?
    public let anchorRowKey: String
    public let ordinal: Int
    public let at: String?
    public let timeLabel: String?
    public let userSummary: String
    public internal(set) var assistantSummary: String?
    public internal(set) var state: String
}

public enum ChatRowsEngine {
    public static let processTailVisibleItems = 12
    public static let processMaxPinnedFailedItems = 8

    public static func classifyProcessPhase(_ event: ChatRowEvent) -> ChatProcessPhase {
        if event.kind == "thinking" { return .thinking }
        switch event.toolKind {
        case "read", "search", "fetch": return .exploring
        case "execute": return .running
        case "other": return .calling
        case "edit", "move", "delete": return .editing
        default: break
        }
        switch toolCategory(name: event.name) {
        case .read, .searched, .listed, .fetched, .searchedWeb, .viewed: return .exploring
        case .ran: return .running
        case .edited, .wrote: return .editing
        default: return .calling
        }
    }

    public static func isToolRowFailed(_ row: ChatToolRow) -> Bool {
        if let status = row.event.toolStatus ?? row.result?.toolStatus { return status == "failed" }
        return row.result?.failed == true
    }

    public static func buildProcessSegments(
        items: [ChatProcessItem], showAll: Bool = false, isExpanded: (String) -> Bool = { _ in false },
        tailCount: Int = processTailVisibleItems, maxPinnedFailed: Int = processMaxPinnedFailedItems
    ) -> [ChatProcessSegment] {
        let tailStart = showAll ? 0 : max(0, items.count - max(0, tailCount))
        var segments: [ChatProcessSegment] = []
        func emitRange(_ range: Range<Int>) {
            guard !range.isEmpty else { return }
            let key = "gap:" + items[range.lowerBound].event.id
            if range.count < 2 || isExpanded(key) {
                for index in range { segments.append(.item(items[index], index: index)) }
                return
            }
            var tools = 0, failed = 0
            for case .tool(let row) in items[range] {
                tools += 1
                if isToolRowFailed(row) { failed += 1 }
            }
            segments.append(.collapsed(.init(
                key: key, position: range.lowerBound == 0 ? .leading : .between,
                startIndex: range.lowerBound, endIndex: range.upperBound, itemCount: range.count,
                toolCount: tools, thinkingCount: range.count - tools, failedCount: failed
            )))
        }
        let failures = (0..<tailStart).filter { index in
            if case .tool(let tool) = items[index] { return isToolRowFailed(tool) }
            return false
        }
        var cursor = 0
        for index in failures.suffix(max(0, maxPinnedFailed)) {
            emitRange(cursor..<index)
            segments.append(.item(items[index], index: index))
            cursor = index + 1
        }
        emitRange(cursor..<tailStart)
        for index in tailStart..<items.count { segments.append(.item(items[index], index: index)) }
        return segments
    }

    public static func formatCollapsedProcessSegment(_ segment: ChatCollapsedProcessSegment, zh: Bool) -> String {
        let tools = segment.toolCount, thoughts = segment.thinkingCount
        let leading = segment.position == .leading
        if zh {
            let prefix = leading ? "前 " : "中间 "
            if tools > 0 && thoughts > 0 { return "\(prefix)\(tools) 步、\(thoughts) 条思考已折叠" }
            if tools > 0 { return "\(prefix)\(tools) 步已折叠" }
            return "\(prefix)\(thoughts) 条思考已折叠"
        }
        let earlier = leading ? "earlier " : ""
        let steps = "\(tools) \(earlier)step\(tools == 1 ? "" : "s")"
        let thinking = "\(thoughts) \(tools > 0 ? "" : earlier)thought\(thoughts == 1 ? "" : "s")"
        if tools > 0 && thoughts > 0 { return "\(steps), \(thinking) collapsed" }
        return (tools > 0 ? steps : thinking) + " collapsed"
    }

    public static func projectTurnProcess(
        id: String, items: [ChatProcessItem], status: String = "idle", activeTurn: ChatActiveTurnModel? = nil,
        lastTurn: ChatTurnResultModel? = nil, cwd: String? = nil
    ) -> ChatProcessRow {
        let running = status == "working", waiting = status == "waiting"
        let active = running || waiting
        var lastTool: ChatToolRow?, current: ChatToolRow?
        var tools = 0, failures = 0
        var start: Double?, end: Double?
        let projected = items.map { item -> ChatProcessItem in
            if let value = item.event.startedAt { start = min(start ?? value, value) }
            var finish = item.event.endedAt
            if case .tool(let tool) = item { finish = tool.result?.endedAt ?? finish }
            if let finish { end = max(end ?? finish, finish) }
            guard case .tool(var tool) = item else { return item }
            tools += 1
            let state = tool.event.toolStatus ?? tool.result?.toolStatus
            tool.running = active && (state.map { $0 == "running" } ?? (tool.result == nil))
            if tool.running { current = tool }
            if isToolRowFailed(tool) { failures += 1 }
            lastTool = tool
            return .tool(tool)
        }
        let thoughts = items.count - tools
        let phase = (active ? current : lastTool).map { classifyProcessPhase($0.event) }
            ?? (thoughts > 0 ? .thinking : .processing)
        let detail = (current ?? lastTool).map {
            clip(toolSummary(name: $0.event.name, input: $0.event.text, zh: false, cwd: cwd).target, limit: 48)
        }
        let finish = end ?? lastTurn.flatMap { mobileISODate($0.endedAt) }.map { $0.timeIntervalSince1970 * 1000 }
        return ChatProcessRow(
            id: id, items: projected, toolCount: tools, thinkingCount: thoughts, failedCount: failures,
            running: running, waiting: waiting, placeholder: items.isEmpty, phase: phase, activeDetail: detail,
            startedAt: activeTurn?.startedAt ?? start, endedAt: active ? nil : finish,
            waitingSince: activeTurn?.waitingSince, waitedMs: activeTurn?.waitedMs,
            interrupted: lastTurn?.status == "interrupted" || lastTurn?.status == "failed",
            lastToolFailed: lastTool.map(isToolRowFailed) ?? false
        )
    }

    public static func summarizeProcessRow(_ row: ChatProcessRow, zh: Bool, labelOnly: Bool = false) -> String {
        if row.waiting { return zh ? "等待回答" : "Waiting for input" }
        if row.running && row.phase == .processing && row.toolCount > 0 { return zh ? "正在整理" : "Wrapping up" }
        if row.interrupted { return zh ? "已中断" : "Interrupted" }
        let labels: (String, String, String, String) = switch row.phase {
        case .processing: ("正在处理", "Processing", "已执行", "Completed")
        case .thinking: ("正在思考", "Thinking", "已思考", "Thought")
        case .exploring: ("正在探索", "Exploring", "已探索", "Explored")
        case .running: ("正在运行", "Running", "已运行", "Ran")
        case .editing: ("正在编辑", "Editing", "已编辑", "Edited")
        case .calling: ("正在调用工具", "Using tools", "已执行", "Completed")
        }
        if row.running { return zh ? labels.0 : labels.1 }
        let label = zh ? labels.2 : labels.3
        if labelOnly || row.toolCount == 0 { return label }
        return label + " · " + processSteps(row.toolCount, zh: zh)
    }

    public static func processSteps(_ count: Int, zh: Bool) -> String {
        zh ? "\(count) 步" : "\(count) step\(count == 1 ? "" : "s")"
    }

    public static func formatElapsedSeconds(_ seconds: Int) -> String {
        let elapsed = max(0, seconds)
        if elapsed < 60 { return "\(elapsed)s" }
        return "\(elapsed / 60)m " + String(format: "%02ds", elapsed % 60)
    }

    /// Apply an incremental snapshot in desktop order. An upsert replaces
    /// an existing event in place, even if it was just prepended.
    public static func applyRows(
        events: [ChatRowEvent], remove: [String] = [], prepend: [ChatRowEvent] = [], upsert: [ChatRowEvent] = []
    ) -> [ChatRowEvent] {
        guard !remove.isEmpty || !prepend.isEmpty || !upsert.isEmpty else { return events }
        if remove.isEmpty, prepend.isEmpty, upsert.count == 1, events.last?.id == upsert[0].id {
            var updated = events
            updated[updated.count - 1] = upsert[0]
            return updated
        }
        let removed = Set(remove)
        var updated = prepend + events.filter { !removed.contains($0.id) }
        guard !upsert.isEmpty else { return updated }
        var positions: [String: Int] = [:]
        for index in updated.indices { positions[updated[index].id] = index }
        for event in upsert {
            if let index = positions[event.id] {
                updated[index] = event
            } else {
                positions[event.id] = updated.count
                updated.append(event)
            }
        }
        return updated
    }

    public static func projectChatRows(
        events: [ChatRowEvent], status: String = "idle", activeTurn: ChatActiveTurnModel? = nil,
        lastTurn: ChatTurnResultModel? = nil, cwd: String? = nil
    ) -> [ChatDisplayRow] {
        let status = status == "waiting_permission" ? "waiting" : status
        let last = events.last
        let active = status == "working" || status == "waiting"
        if active && (last == nil || last?.startsTurn == true) {
            let matches = last == nil ? status == "working" && activeTurn != nil
                : activeTurn?.userEventId == nil || activeTurn?.userEventId == last?.id
            if matches, let anchor = last?.id ?? activeTurn?.id {
                var rows = pairedRows(events[...], cwd: cwd)
                rows.append(.process(projectTurnProcess(id: "process:" + anchor, items: [], status: status,
                                                        activeTurn: activeTurn, lastTurn: lastTurn, cwd: cwd)))
                return rows
            }
        }
        // A streaming message closes the preceding process. An artifact or
        // receipt can still replace an earlier card or update an earlier call.
        if let last, last.approvalReceipt == nil,
           last.kind == "notice" || last.kind == "user" || (last.kind == "assistant" && last.artifacts?.isEmpty != false) {
            var rows = pairedRows(events.dropLast(), cwd: cwd)
            if last.kind == "notice" { rows.append(.notice(last)) }
            else if last.hasText { rows.append(.message(last)) }
            return rows
        }
        return pairedRows(events[...], status: status, activeTurn: activeTurn, lastTurn: lastTurn, cwd: cwd)
    }

    private static func pairedRows(
        _ events: ArraySlice<ChatRowEvent>, status: String = "idle",
        activeTurn: ChatActiveTurnModel? = nil, lastTurn: ChatTurnResultModel? = nil, cwd: String?
    ) -> [ChatDisplayRow] {
        // Store event indices so pairing across message boundaries never mutates the input.
        var calls: [String: Int] = [:], results: [Int: Int] = [:], receipts: [Int: Int] = [:]
        var paired = Set<Int>()
        var latest: [String: (event: Int, slot: Int)] = [:]
        var userId: String?
        for index in events.indices {
            let event = events[index]
            if event.startsTurn {
                calls.removeAll(keepingCapacity: true)
                userId = event.id
            }
            if event.kind == "tool" || event.kind == "assistant" {
                for (slot, artifact) in (event.artifacts ?? []).enumerated() {
                    latest[artifact.id] = (index, slot)
                }
            }
            if event.kind == "tool" {
                if let id = event.callID, !id.isEmpty { calls[id] = index }
                continue
            }
            guard let callID = event.approvalReceipt?.toolCallId ?? event.callID, let call = calls[callID],
                  event.turnId == nil || events[call].turnId == nil || event.turnId == events[call].turnId else { continue }
            if event.kind == "result" {
                results[call] = index
                paired.insert(index)
            } else if event.kind == "notice" && event.approvalReceipt != nil {
                receipts[call] = index
                paired.insert(index)
            }
        }

        var rows: [ChatDisplayRow] = []
        var items: [ChatProcessItem] = []
        var toolIndices: [Int] = []
        var anchor: String?
        var atStart = true

        func appendCards(_ index: Int) {
            let event = events[index]
            for (slot, artifact) in (event.artifacts ?? []).enumerated() {
                guard let last = latest[artifact.id], last.event == index && last.slot == slot,
                      artifact.userFacing == true || artifact.requestFeedback == true else { continue }
                rows.append(.artifact(id: "artifact:" + artifact.id, eventId: event.id, artifact: artifact))
            }
        }

        func flush(final: Bool) {
            guard let first = items.first?.event else { return }
            let matches = (activeTurn?.userEventId == nil || userId == nil || activeTurn?.userEventId == userId)
                && (first.turnId == nil || activeTurn == nil || first.turnId == activeTurn?.id)
            let active = final && matches && (status == "working" || status == "waiting")
            let turnAnchor = atStart ? first.turnId ?? (active ? activeTurn?.id : nil) : nil
            let id = "process:" + (anchor ?? turnAnchor ?? first.id)
            rows.append(.process(projectTurnProcess(
                id: id, items: items, status: active ? status : "idle", activeTurn: active ? activeTurn : nil,
                lastTurn: active || (final && activeTurn == nil) ? lastTurn : nil, cwd: cwd
            )))
            for index in toolIndices { appendCards(index) }
            items.removeAll(keepingCapacity: true)
            toolIndices.removeAll(keepingCapacity: true)
            anchor = nil
            atStart = false
        }

        for index in events.indices where !paired.contains(index) {
            let event = events[index]
            if event.kind == "thinking" || event.kind == "tool" {
                if let turn = event.turnId, let first = items.first?.event.turnId, turn != first { flush(final: false) }
                if event.kind == "thinking" {
                    items.append(.thinking(event))
                    continue
                }
                let receipt = receipts[index].map { events[$0] }
                let result = results[index].map { events[$0] } ?? event.result.map {
                    ChatRowEvent(id: event.resultId ?? event.id + ":result", kind: "result", text: $0,
                                 callID: event.callID, failed: event.failed, at: event.resultAt, turnId: event.turnId,
                                 endedAt: event.endedAt, toolStatus: event.toolStatus)
                }
                items.append(.tool(.init(event: event, result: result, receiptId: receipt?.id ?? event.receiptId,
                                         approvalReceipt: receipt?.approvalReceipt ?? event.approvalReceipt)))
                toolIndices.append(index)
                continue
            }
            let message = event.kind == "user" || event.kind == "assistant"
            if event.kind == "metadata" || (message && !event.hasText && event.artifacts?.isEmpty != false) { continue }
            flush(final: false)
            atStart = false
            anchor = message ? event.id : nil
            if message {
                if event.hasText { rows.append(.message(event)) }
                if event.kind == "assistant" { appendCards(index) }
            } else {
                rows.append(event.kind == "result" ? .result(event) : .notice(event))
            }
        }
        flush(final: true)
        return rows
    }

    public static func rowKey(_ row: ChatDisplayRow) -> String { row.id }

    public static func latestTurnStartIndex(rows: [ChatDisplayRow]) -> Int {
        rows.lastIndex { row in
            if case .message(let event) = row { return event.kind == "user" }
            return false
        } ?? -1
    }

    public static func buildEventToRowKeyMap(rows: [ChatDisplayRow]) -> [String: String] {
        var keys: [String: String] = [:]
        for row in rows {
            keys[row.id] = row.id
            switch row {
            case .process(let process):
                for item in process.items {
                    keys[item.event.id] = row.id
                    if case .tool(let tool) = item {
                        if let id = tool.receiptId { keys[id] = row.id }
                        if let result = tool.result { keys[result.id] = row.id }
                    }
                }
            case .artifact(_, let eventId, _):
                if keys[eventId] == nil { keys[eventId] = row.id }
            default: break
            }
        }
        return keys
    }

    public static func computeTurnEndRowKeys(rows: [ChatDisplayRow], status: String) -> Set<String> {
        var keys = Set<String>()
        var lastAssistant: String?
        for case .message(let event) in rows {
            if event.kind == "user" {
                if let lastAssistant { keys.insert(lastAssistant) }
                lastAssistant = nil
            } else if event.kind == "assistant" && event.pending != true {
                lastAssistant = event.id
            }
        }
        if let lastAssistant, !["working", "waiting", "waiting_permission"].contains(status) { keys.insert(lastAssistant) }
        return keys
    }

    public static func deriveChatTurns(
        events: [ChatRowEvent], eventToRowKey: [String: String],
        activeTurnUserEventId: String? = nil, status: String = "idle",
        continuing previous: ChatTurnNode? = nil
    ) -> [ChatTurnNode] {
        // Incremental callers replace just the preceding turn and append any new ones.
        var turns = previous.map { [$0] } ?? []
        var current: Int? = previous == nil ? nil : 0
        let firstOrdinal = previous?.ordinal ?? 1
        for event in events {
            if event.kind == "user" {
                current = nil
                guard let key = eventToRowKey[event.id], !key.isEmpty, event.hasText, event.approvalReceipt == nil else { continue }
                let summary = turnSummary(event.text, limit: 45)
                current = turns.count
                turns.append(.init(
                    key: event.id, userEventId: event.id, turnId: event.turnId, anchorRowKey: key,
                    ordinal: firstOrdinal + turns.count, at: event.at, timeLabel: localTime(event),
                    userSummary: summary.isEmpty ? "…" : summary, state: event.pending == true ? "pending" : "complete"
                ))
            } else if let current, event.kind == "assistant", event.approvalReceipt == nil, event.hasText {
                if let id = event.turnId, let turnId = turns[current].turnId, id != turnId { continue }
                let summary = turnSummary(event.text, limit: 80)
                if !summary.isEmpty { turns[current].assistantSummary = summary }
            }
        }
        let state = status == "waiting_permission" ? "waiting" : status
        if state == "working" || state == "waiting" {
            let active = activeTurnUserEventId == nil ? current : turns.firstIndex { $0.userEventId == activeTurnUserEventId }
            if let active, turns[active].state != "pending" { turns[active].state = state }
        }
        return turns
    }

    private static func localTime(_ event: ChatRowEvent) -> String? {
        guard let date = event.at.flatMap(mobileISODate) ?? event.startedAt.map({ Date(timeIntervalSince1970: $0 / 1000) }),
              date.timeIntervalSince1970.isFinite else { return nil }
        let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
        guard let hour = parts.hour, let minute = parts.minute else { return nil }
        return String(format: "%02d:%02d", hour, minute)
    }

    private static func turnSummary(_ text: String, limit: Int) -> String {
        let plain = text
            .replacingOccurrences(of: #"(?:```|~~~)[\s\S]*?(?:```|~~~|$)"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"(?:^|\s)[\{\[]\s*(?:"|\{)[\s\S]*$"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"!?\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"(?m)^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"[`*]|~~|__"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let scalars = plain.unicodeScalars
        return scalars.prefix(limit + 1).count > limit ? String(scalars.prefix(limit - 1)) + "…" : plain
    }
}
