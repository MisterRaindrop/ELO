import Foundation

public enum InboxBucket: String, Codable, CaseIterable, Sendable {
    case inbox, working, settled
}

public enum InboxSource: String, Codable, Sendable {
    case session
    case structuredChat = "structured_chat"
    case dailyChat = "daily_chat"
    case bot
    case connectorAccess = "connector_access"
}

public enum InboxSummarySource: String, Codable, Sendable {
    case llm, rule
}

public enum InboxActionKind: String, Codable, Sendable {
    case open, markRead, markUnread, markAllRead, archive, archiveAll, unarchive, approve, deny
}

public enum InboxItemState: String, Decodable, Sendable {
    case waiting, running, failed, completed, interrupted, idle, unknown
}

public enum InboxWaitingKind: String, Decodable, Sendable {
    case permission, plan, question, choice, bell, waiting
}

public struct InboxEventReference: Codable, Hashable, Sendable {
    public let threadKey: String
    public let eventId: String

    public init(threadKey: String, eventId: String) {
        self.threadKey = threadKey
        self.eventId = eventId
    }

    fileprivate var input: JSONValue {
        ["threadKey": .string(threadKey), "eventId": .string(eventId)]
    }
}

public struct MobileInboxItem: Decodable, Equatable, Identifiable, Sendable {
    public var id: String { threadKey }
    public fileprivate(set) var threadKey: String
    public let eventId: String
    public fileprivate(set) var bucket: InboxBucket
    public let source: InboxSource
    public fileprivate(set) var hostId: String?
    public fileprivate(set) var hostName: String?
    public fileprivate(set) var sessionId: String?
    public let chatId: String?
    public let botConversationId: String?
    public let accessRequestId: String?
    public let executionId: String?
    public let approvalId: String?
    public let itemUid: String?
    public let title: String
    public let detail: String?
    public let directory: String?
    public let agentType: String?
    public let state: InboxItemState
    public let waitingKind: InboxWaitingKind?
    public let priority: Int
    public let timestamp: Double
    public fileprivate(set) var unread: Bool
    public let bell: Bool
    public fileprivate(set) var archived: Bool
    public let canApprove: Bool?
    public let permissionSeq: Int?
    public let actions: [InboxActionKind]
    public let searchText: String?
    public let summaryTitle: String?
    public let summaryText: String?
    public let summaryProgress: String?
    public let summarySource: InboxSummarySource?
    public let model: String?
    public let gitBranch: String?
    public let canReviewDiff: Bool?

    public var event: InboxEventReference { .init(threadKey: threadKey, eventId: eventId) }
    public var isApproval: Bool { waitingKind == .permission || source == .connectorAccess }

    fileprivate var needsAttention: Bool { !archived && (state == .waiting || unread || bell) }
    fileprivate func isInHost(_ hostID: String?) -> Bool {
        isApproval || hostID == nil || hostId == nil || hostId == hostID
    }

    private static let labels: [InboxItemState: String] = [
        .waiting: "等你处理 Needs you", .running: "工作中 Working", .failed: "失败 Failed",
        .completed: "已完成 Done", .interrupted: "已中断 Interrupted", .idle: "空闲 Idle", .unknown: "状态未知 Status unknown",
    ]
    private static let shelves: [InboxBucket: String] = [.inbox: "收件箱 Inbox", .working: "工作中 Working", .settled: "已归档 Settled"]

    fileprivate func matches(_ query: String) -> Bool {
        if query.isEmpty { return true }
        return [title, detail, directory, hostName, agentType, searchText, summaryTitle, summaryText, summaryProgress,
                model, gitBranch, Self.labels[state], Self.shelves[bucket], state.rawValue]
            .compactMap { $0 }.joined(separator: " ").lowercased().contains(query)
    }
}

public struct MobileInboxSnapshot: Decodable, Equatable, Sendable {
    public let items: [MobileInboxItem]
    public let badgeCount: Int
    public let updatedAt: String
    public let aiSummaryEnabled: Bool?
    public private(set) var isFallback = false

    private enum CodingKeys: String, CodingKey { case items, badgeCount, updatedAt, aiSummaryEnabled }

    /// Overlay only the exact events in flight. A newer event on the same thread must resurface.
    func applying(_ pending: [InboxEventReference: InboxActionKind]) -> Self {
        guard !pending.isEmpty else { return self }
        var rows = items
        for index in rows.indices {
            switch pending[rows[index].event] {
            case .archive:
                rows[index].archived = true
                rows[index].bucket = .settled
            case .unarchive:
                rows[index].archived = false
                rows[index].bucket = .inbox
            case .markRead: rows[index].unread = false
            case .markUnread: rows[index].unread = true
            default: break
            }
        }
        return Self(items: rows, badgeCount: rows.count(where: \.needsAttention), updatedAt: updatedAt,
                    aiSummaryEnabled: aiSummaryEnabled, isFallback: isFallback)
    }

    // Thread keys need only be unique within one Core. Preserve the original for actions.
    static func federated(_ sources: [(Host, Self, [String: String])]) -> Self {
        var items: [MobileInboxItem] = []
        for (host, inbox, ids) in sources {
            for var item in inbox.items {
                item.hostId = host.id
                item.hostName = host.name
                item.threadKey = scopedKey(host.id, item.threadKey)
                if let raw = item.sessionId { item.sessionId = ids[raw] }
                items.append(item)
            }
        }
        let buckets: [InboxBucket: Int] = [.inbox: 0, .working: 1, .settled: 2]
        items.sort {
            if $0.bucket != $1.bucket { return buckets[$0.bucket, default: 0] < buckets[$1.bucket, default: 0] }
            if $0.priority != $1.priority { return $0.priority < $1.priority }
            if $0.timestamp != $1.timestamp { return $0.timestamp > $1.timestamp }
            return $0.threadKey < $1.threadKey
        }
        return Self(items: items, badgeCount: items.count(where: \.needsAttention),
                    updatedAt: sources.map { $0.1.updatedAt }.max() ?? Date.now.ISO8601Format(),
                    aiSummaryEnabled: sources.contains { $0.0.online && $0.1.aiSummaryEnabled == true },
                    isFallback: sources.allSatisfy { $0.1.isFallback })
    }

    static func scopedKey(_ host: String, _ key: String) -> String { "\(host.utf8.count):\(host):\(key)" }

    public static func parse(_ result: JSONValue) throws -> Self {
        let value = try decodeMobileResult(Self.self, from: result)
        guard value.badgeCount == value.items.lazy.filter(\.needsAttention).count, mobileISODate(value.updatedAt) != nil,
              value.items.allSatisfy({ !$0.threadKey.isEmpty && !$0.eventId.isEmpty && abs($0.timestamp) <= 8.64e15 }),
              Set(value.items.lazy.map(\.threadKey)).count == value.items.count else { throw MacError.invalidResponse }
        return value
    }

    public func filter(hostID: String?, unreadOnly: Bool, query: String, currentThreadKey: String? = nil) -> [MobileInboxItem] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return items.filter { item in
            let kept = item.isApproval || item.threadKey == currentThreadKey
            guard kept || item.isInHost(hostID) else { return false }
            guard kept || !unreadOnly || item.unread || item.state == .waiting || item.state == .running else { return false }
            return item.matches(query)
        }
    }

    public func badgeCount(hostID: String?) -> Int {
        guard let hostID else { return badgeCount }
        return items.lazy.filter { $0.isInHost(hostID) && $0.needsAttention }.count
    }

    public static func fallback(workspace: WorkspaceSnapshot, needsYou: JSONValue? = nil, now: Date = .now) -> Self {
        let hosts = Dictionary(workspace.hosts.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        var items = workspace.sessions.compactMap { session -> MobileInboxItem? in
            let state: InboxItemState = switch session.state {
            case "waiting", "blocked", "waiting_permission": .waiting
            case "working", "running", "active": .running
            case "failed": .failed
            case "completed": .completed
            case "unknown": .unknown
            default: session.hookEvent == "Interrupt" ? .interrupted : session.hookEvent == "Stop" ? .completed : .idle
            }
            guard session.agentType != nil || [.waiting, .running].contains(state) else { return nil }
            let kind: InboxWaitingKind? = state == .waiting
                ? InboxWaitingKind(rawValue: session.attentionType ?? session.programStatusKind ?? "") ?? .waiting : nil
            let timestamp = session.lastActivityAt.flatMap(mobileISODate)?.timeIntervalSince1970 ?? 0
            return fallbackItem(key: "session:\(session.id)", source: .session, title: session.name,
                                state: state, kind: kind, hostId: session.hostID, hostName: hosts[session.hostID],
                                sessionId: session.id, directory: session.directory, detail: session.pendingTool,
                                agent: session.agentType, timestamp: timestamp * 1_000, searchText: session.remoteSessionID)
        }
        items += (needsYou?["rows"].array ?? []).compactMap { row in
            guard row["kind"].string != "session", let key = row["key"].string, let title = row["title"].string else { return nil }
            let kind = row["approval"].bool ? InboxWaitingKind.permission : InboxWaitingKind(rawValue: row["kind"].string ?? "") ?? .waiting
            return fallbackItem(key: "bot:\(key)", source: .bot, title: title, state: .waiting, kind: kind,
                                hostId: row["hostId"].string, hostName: row["botName"].string,
                                sessionId: row["sessionId"].string, botConversationId: row["conversationId"].string,
                                executionId: row["executionId"].string, approvalId: row["approvalId"].string,
                                detail: row["detail"].string, agent: "bot", timestamp: row["at"].number ?? 0)
        }
        let order = [InboxBucket.inbox: 0, .working: 1, .settled: 2]
        items.sort { left, right in
            if left.bucket != right.bucket { return order[left.bucket, default: 0] < order[right.bucket, default: 0] }
            if left.priority != right.priority { return left.priority < right.priority }
            return left.timestamp > right.timestamp
        }
        return Self(items: items, badgeCount: items.lazy.filter(\.needsAttention).count,
                    updatedAt: now.ISO8601Format(), aiSummaryEnabled: nil, isFallback: true)
    }
}

public struct MobileActivityPreview: Codable, Equatable, Sendable {
    public let available: Bool
    public let text: String?
    public let at: String?
    public let title: String?
    public let summary: String?
    public let model: String?
    public let progress: String?
    public let summarySource: InboxSummarySource?
    public let reason: String?

    public init(available: Bool, text: String? = nil, at: String? = nil, title: String? = nil, summary: String? = nil,
                model: String? = nil, progress: String? = nil, summarySource: InboxSummarySource? = nil, reason: String? = nil) {
        self.available = available
        self.text = text
        self.at = at
        self.title = title
        self.summary = summary
        self.model = model
        self.progress = progress
        self.summarySource = summarySource
        self.reason = reason
    }
}

public struct BotAccessRequestRecord: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let botId: String
    public let botName: String
    public let source: String
    public let host: String
    public let login: String
    public let name: String?
    public let place: String
    public let url: String?
    public let excerpt: String
    public let held: Int
    public let state: String
    public let createdAt: Double
    public let decidedAt: Double?

    public init(
        id: String, botId: String, botName: String, source: String, host: String, login: String,
        name: String? = nil, place: String, url: String? = nil, excerpt: String = "",
        held: Int = 0, state: String = "waiting", createdAt: Double = 0, decidedAt: Double? = nil
    ) {
        self.id = id
        self.botId = botId
        self.botName = botName
        self.source = source
        self.host = host
        self.login = login
        self.name = name
        self.place = place
        self.url = url
        self.excerpt = excerpt
        self.held = held
        self.state = state
        self.createdAt = createdAt
        self.decidedAt = decidedAt
    }
}

public struct BotAccessConfirmRow: Decodable, Equatable, Sendable {
    public let kind: String
    public let level: String?
    public let source: String?
    public let on: Bool?
    public let count: Int?

    public init(kind: String, level: String? = nil, source: String? = nil, on: Bool? = nil, count: Int? = nil) {
        self.kind = kind
        self.level = level
        self.source = source
        self.on = on
        self.count = count
    }
}

public struct BotAccessGrantFacts: Decodable, Equatable, Sendable {
    public let botName: String
    public let person: String
    public let identity: String
    public let place: String
    public let tone: String
    public let rows: [BotAccessConfirmRow]

    public init(botName: String, person: String, identity: String, place: String, tone: String, rows: [BotAccessConfirmRow]) {
        self.botName = botName
        self.person = person
        self.identity = identity
        self.place = place
        self.tone = tone
        self.rows = rows
    }
}

public struct BotAccessRequestEntry: Decodable, Equatable, Identifiable, Sendable {
    public var id: String { request.id }
    public let request: BotAccessRequestRecord
    public let facts: BotAccessGrantFacts

    public init(request: BotAccessRequestRecord, facts: BotAccessGrantFacts) {
        self.request = request
        self.facts = facts
    }

    public static func parseList(_ result: JSONValue) throws -> [Self] {
        try decodeMobileResult([Self].self, from: result)
    }
}

extension WorkspaceStore {
    public func botAccessRequests() async throws -> [BotAccessRequestEntry] {
        guard capabilities.contains("mobile:bot-access-requests") else {
            return []
        }
        return try BotAccessRequestEntry.parseList(await command("mobile:bot-access-requests"))
    }

    public func decideBotAccessRequest(requestID: String, grant: Bool) async throws {
        _ = try await command("mobile:bot-access-decide", input: [
            "requestId": .string(requestID),
            "grant": .bool(grant),
        ])
    }

    public func mobileInbox() async throws -> MobileInboxSnapshot {
        if isFederated { return federatedInbox ?? .fallback(workspace: snapshot) }
        if capabilities.contains("mobile:inbox") {
            return try MobileInboxSnapshot.parse(await command("mobile:inbox"))
        }
        let client = macClient
        var needsYou: JSONValue?
        if capabilities.contains("mobile:bot-needs-you") {
            needsYou = try? await command("mobile:bot-needs-you")
            try Task.checkCancellation()
            guard macClient === client else { throw MacError.disconnected }
        }
        return .fallback(workspace: snapshot, needsYou: needsYou)
    }

    public func activityPreview(hostID: String, sessionID: String, eventID: String? = nil, useAiSummary: Bool = true) async throws -> MobileActivityPreview {
        let capability = "mobile:activity-preview"
        guard supports(command: capability, forHostID: hostID) else {
            return MobileActivityPreview(available: false, reason: "请更新 Mac 端 ELO 以启用收件箱智能摘要。")
        }
        try Task.checkCancellation()
        let cache = MobileActivityPreviewCache.forStore(self)
        let key = MobileActivityPreviewCache.Key(hostID: hostID, sessionID: sessionID, eventID: eventID, useAiSummary: useAiSummary)
        if let preview = cache.preview(for: key) { return preview }

        let request = cache.pending[key] ?? Task { @MainActor in
            defer { cache.pending[key] = nil }
            guard connectionGeneration == cache.connectionGeneration else { throw MacError.disconnected }
            var input: [String: JSONValue] = ["hostId": .string(hostID), "sessionId": .string(sessionID), "useAiSummary": .bool(useAiSummary)]
            if let eventID { input["eventId"] = .string(eventID) }
            let preview = try await command(capability, input: .object(input), as: MobileActivityPreview.self)
            cache.store(preview, for: key)
            return preview
        }
        cache.pending[key] = request
        let result = await request.result
        try Task.checkCancellation()
        guard connectionGeneration == cache.connectionGeneration else { throw MacError.disconnected }
        guard MobileActivityPreviewCache.byStore.object(forKey: self) === cache else { throw CancellationError() }
        return try result.get()
    }

    func invalidateMobileActivityPreviews() {
        MobileActivityPreviewCache.byStore.removeObject(forKey: self)
    }

    public func performInboxAction(_ action: InboxActionKind, event: InboxEventReference) async throws -> MobileInboxSnapshot {
        guard [.markRead, .markUnread, .archive, .unarchive].contains(action) else { throw MacError.invalidResponse }
        return try await sendInboxAction([
            "action": .string(action.rawValue), "threadKey": .string(event.threadKey), "eventId": .string(event.eventId),
        ])
    }

    public func performInboxAction(_ action: InboxActionKind, hostID: String? = nil, items: [InboxEventReference]? = nil) async throws -> MobileInboxSnapshot {
        guard [.markAllRead, .archiveAll].contains(action) else { throw MacError.invalidResponse }
        var input: [String: JSONValue] = ["action": .string(action.rawValue)]
        if let hostID { input["hostId"] = .string(hostID) }
        if let items { input["items"] = .array(items.map(\.input)) }
        return try await sendInboxAction(.object(input))
    }

    private func sendInboxAction(_ input: JSONValue) async throws -> MobileInboxSnapshot {
        guard capabilities.contains("mobile:inbox-action") else { throw MacError.server("请更新 Mac 端 ELO 以同步收件箱。") }
        if isFederated { return try await federatedInboxAction(input) }
        return try MobileInboxSnapshot.parse(await command("mobile:inbox-action", input: input))
    }

    private func federatedInboxAction(_ input: JSONValue) async throws -> MobileInboxSnapshot {
        // Only route references issued by that host. Never turn a stale scoped action into a broadcast.
        var sent = false
        var failure: (any Error)?
        for host in hosts where host.online && (input["hostId"].string == nil || input["hostId"].string == host.id) {
            guard let uid = host.uplinkHostID, let worker = federation.workers[uid], let inbox = worker.inbox,
                  supports(command: "mobile:inbox-action", forHostID: host.id), case var .object(fields) = input else { continue }
            func original(_ reference: JSONValue) -> MobileInboxItem? {
                inbox.items.first {
                    MobileInboxSnapshot.scopedKey(host.id, $0.threadKey) == reference["threadKey"].string &&
                    $0.eventId == reference["eventId"].string
                }
            }
            var pending: InboxEventReference?
            if input["threadKey"].string != nil {
                guard let item = original(input), let action = input["action"].string.flatMap(InboxActionKind.init),
                      worker.pendingInboxActions[item.event] == nil else { continue }
                fields["threadKey"] = .string(item.threadKey)
                pending = item.event
                worker.pendingInboxActions[item.event] = action
                federation.onUpdate?()
            }
            defer {
                if let pending {
                    worker.pendingInboxActions[pending] = nil
                    if federation.workers[uid] === worker { federation.onUpdate?() }
                }
            }
            if case .array(let references) = input["items"] {
                let local = references.compactMap { original($0)?.event.input }
                guard !local.isEmpty else { continue }
                fields["items"] = .array(local)
            }
            fields["hostId"] = .string(host.id)
            do {
                let next = try MobileInboxSnapshot.parse(await command("mobile:inbox-action", input: .object(fields)))
                guard federation.workers[uid] === worker else { throw MacError.disconnected }
                worker.inboxRevision &+= 1
                worker.inbox = next
                if pending == nil { federation.onUpdate?() }
                sent = true
            } catch {
                guard isFederated, !Task.isCancelled else { throw error }
                failure = error
            }
        }
        if let failure { throw failure }
        guard sent, let federatedInbox else { throw MacError.invalidResponse }
        return federatedInbox
    }
}

@MainActor private final class MobileActivityPreviewCache {
    struct Key: Hashable {
        let hostID: String
        let sessionID: String
        let eventID: String?
        let useAiSummary: Bool
    }

    private struct Entry {
        let preview: MobileActivityPreview
        let expiresAt: ContinuousClock.Instant
    }

    // Keep the cache in memory for the lifetime of its workspace store.
    static let byStore = NSMapTable<WorkspaceStore, MobileActivityPreviewCache>.weakToStrongObjects()

    let connectionGeneration: UUID
    private let remoteInstanceID: String?
    private var entries: [Key: Entry] = [:]
    var pending: [Key: Task<MobileActivityPreview, any Error>] = [:]

    private init(store: WorkspaceStore) {
        connectionGeneration = store.connectionGeneration
        remoteInstanceID = store.remoteInstanceID
    }

    static func forStore(_ store: WorkspaceStore) -> MobileActivityPreviewCache {
        if let cache = byStore.object(forKey: store), cache.connectionGeneration == store.connectionGeneration,
           cache.remoteInstanceID == store.remoteInstanceID {
            return cache
        }
        let cache = MobileActivityPreviewCache(store: store)
        byStore.setObject(cache, forKey: store)
        return cache
    }

    func preview(for key: Key) -> MobileActivityPreview? {
        guard let entry = entries[key], entry.expiresAt > .now else { return nil }
        return entry.preview
    }

    func store(_ preview: MobileActivityPreview, for key: Key) {
        // Requests without an event read the latest reply, which can change within a session.
        guard let eventID = key.eventID, !eventID.isEmpty, preview.available else { return }
        // Leave AI enrichment retryable after a transient rule fallback.
        let lifetime: Duration = key.useAiSummary && preview.summarySource != .llm ? .seconds(15) : .seconds(300)
        if entries[key] == nil, entries.count == 80, let earliest = entries.min(by: { $0.value.expiresAt < $1.value.expiresAt }) {
            entries.removeValue(forKey: earliest.key)
        }
        entries[key] = Entry(preview: preview, expiresAt: .now + lifetime)
    }
}

private func fallbackItem(
    key: String, source: InboxSource, title: String, state: InboxItemState, kind: InboxWaitingKind?,
    hostId: String? = nil, hostName: String? = nil, sessionId: String? = nil,
    botConversationId: String? = nil, executionId: String? = nil, approvalId: String? = nil,
    directory: String? = nil, detail: String? = nil, agent: String? = nil, timestamp: Double, searchText: String? = nil
) -> MobileInboxItem {
    let (bucket, priority): (InboxBucket, Int) = switch state {
    case .waiting: (.inbox, kind == .permission ? 0 : 1)
    case .failed: (.inbox, 2)
    case .running: (.working, 0)
    case .idle, .unknown, .completed, .interrupted: (.settled, 0)
    }
    return MobileInboxItem(
        threadKey: key, eventId: "fallback:\(state.rawValue):\(timestamp)", bucket: bucket, source: source,
        hostId: hostId, hostName: hostName, sessionId: sessionId, chatId: nil, botConversationId: botConversationId,
        accessRequestId: nil, executionId: executionId, approvalId: approvalId, itemUid: nil, title: title,
        detail: detail, directory: directory, agentType: agent, state: state, waitingKind: kind, priority: priority,
        timestamp: timestamp, unread: state == .waiting, bell: false, archived: bucket == .settled,
        canApprove: false, permissionSeq: nil, actions: [.open], searchText: searchText,
        summaryTitle: nil, summaryText: nil, summaryProgress: nil, summarySource: nil, model: nil, gitBranch: nil, canReviewDiff: nil
    )
}
