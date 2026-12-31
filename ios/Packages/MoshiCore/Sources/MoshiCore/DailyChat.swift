import Foundation

public struct DailyChatSummary: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let driver: String
    public let binding: JSONValue
    public let status: String
    public let pinned: Bool
    public let pinnedAt: String?
    public let updatedAt: String
    public let lastReplySeq: Int
    public let readReplySeq: Int?
    public let unread: Bool
    public let hasPendingPrompt: Bool
    public let permission: String?
    public let promotedTargets: [DailyChatTarget]?

    public static func displayOrder(_ lhs: Self, _ rhs: Self) -> Bool {
        if lhs.pinned != rhs.pinned { return lhs.pinned }
        let left = lhs.pinned ? lhs.pinnedAt ?? "" : lhs.updatedAt
        let right = rhs.pinned ? rhs.pinnedAt ?? "" : rhs.updatedAt
        return left == right ? lhs.id < rhs.id : left > right
    }

    public var modelLabel: String {
        [binding["provider"].string ?? driver, binding["model"].string]
            .compactMap { $0 }.joined(separator: " · ")
    }

    public var providerKey: String { (binding["provider"].string ?? driver).lowercased() }

    public var shortModelLabel: String {
        binding["model"].string.map(AgentTranscript.shortModelName) ?? modelLabel
    }
}

public struct DailyChatTarget: Codable, Identifiable, Equatable, Sendable {
    public let kind: String
    public let targetId: String
    public let hostId: String
    public let cwd: String
    public let label: String?
    public var id: String { targetId }
}

public struct DailyChatImage: Codable, Equatable, Sendable {
    public let name: String
    public let mimeType: String
    public let data: String

    public init(name: String, mimeType: String, data: String) {
        self.name = name
        self.mimeType = mimeType
        self.data = data
    }

    public var payload: JSONValue { ["name": .string(name), "mimeType": .string(mimeType), "data": .string(data)] }
}

public struct DailyChatModelOption: Codable, Identifiable, Equatable, Sendable {
    public struct Capabilities: Codable, Equatable, Sendable {
        public let supportsImages: Bool
        public let supportsEffort: Bool
        public let supportedEfforts: [String]
    }

    public let id: String
    public let driver: String
    public let providerLabel: String
    public let label: String
    public let status: String
    public let unavailableReason: String?
    public let binding: JSONValue
    public let isDefault: Bool?
    public let capabilities: Capabilities
    public var model: String? = nil
    public var variants: [String: String]? = nil
    public var launchModelID: String { model ?? binding["model"].string ?? "" }

    public static func resolve(savedID: String, in options: [Self]) -> Self? {
        if let exact = options.first(where: { $0.id == savedID }) { return exact }
        guard let parts = try? JSONDecoder().decode([String].self, from: Data(savedID.utf8)),
              parts.count >= 3, let model = parts.last else { return nil }
        let provider = parts[0] == "api" && parts.count == 4 ? parts[1] : parts[0]
        let scoped = options.filter { ($0.binding["provider"].string ?? $0.driver) == provider }
        let account = scoped.filter { option in
            guard let live = try? JSONDecoder().decode([String].self, from: Data(option.id.utf8)) else { return false }
            return live.dropLast() == parts.dropLast()
        }
        for candidates in [account, scoped] {
            if let exact = candidates.first(where: { $0.launchModelID == model }) { return exact }
            if let family = candidates.first(where: { $0.variantEffort(for: model) != nil }) { return family }
        }
        return account.first ?? scoped.first
    }

    public func variantEffort(for model: String?) -> String? {
        guard let model, model != launchModelID else { return nil }
        return variants?.first { $0.value == model }?.key
    }

    public var isSelectable: Bool { status == "ready" || status == "candidate" }
    public var statusLabel: String {
        switch status {
        case "ready": "可用"
        case "candidate": "待验证"
        case "unconfigured": "未配置"
        default: "不可用"
        }
    }

    public func matches(_ target: JSONValue) -> Bool {
        ["kind", "provider", "accountId", "endpointFingerprint"].allSatisfy { binding[$0] == target[$0] }
            && (binding["model"] == target["model"] || variantEffort(for: target["model"].string) != nil)
    }

    public func binding(effort: String) -> JSONValue {
        guard case .object(var fields) = binding, binding["kind"].string == "cli" else { return binding }
        fields["effort"] = .string(capabilities.supportedEfforts.contains(effort) ? effort : "auto")
        return .object(fields)
    }
}

public struct DailyChatEvent: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let text: String
    public let name: String?
    public let callID: String?
    public let model: String?
    public let failed: Bool?
    public let turnActivity: JSONValue?
    public let at: String?
    public let startedAt: Double?
    public let endedAt: Double?
    public let toolKind: String?
    public let toolStatus: String?
    public let turnId: String?
    public let artifacts: [ChatArtifactModel]?
    public let approvalReceipt: ChatApprovalReceiptModel?
    public let pending: Bool?

    public init(
        id: String, kind: String, text: String, name: String? = nil, callID: String? = nil, model: String? = nil,
        failed: Bool? = nil, turnActivity: JSONValue? = nil, at: String? = nil, startedAt: Double? = nil,
        endedAt: Double? = nil, toolKind: String? = nil, toolStatus: String? = nil, turnId: String? = nil,
        artifacts: [ChatArtifactModel]? = nil, approvalReceipt: ChatApprovalReceiptModel? = nil,
        pending: Bool? = nil
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.name = name
        self.callID = callID
        self.model = model
        self.failed = failed
        self.turnActivity = turnActivity
        self.at = at
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.toolKind = toolKind
        self.toolStatus = toolStatus
        self.turnId = turnId
        self.artifacts = artifacts
        self.approvalReceipt = approvalReceipt
        self.pending = pending
    }
}

public enum DailyChatFeedBlock: Identifiable, Hashable, Sendable {
    case user(DailyChatEvent)
    case assistant(DailyChatEvent)
    case workGroup(id: String, events: [DailyChatEvent])
    case notice(DailyChatEvent)

    public var id: String {
        switch self {
        case .user(let event), .assistant(let event), .notice(let event): event.id
        case .workGroup(let id, _): id
        }
    }

    public static func group(_ events: [DailyChatEvent]) -> [DailyChatFeedBlock] {
        var blocks: [DailyChatFeedBlock] = []
        var work: [DailyChatEvent] = []

        func flushWork() {
            guard let first = work.first else { return }
            blocks.append(.workGroup(id: "work-\(first.id)", events: work))
            work = []
        }

        for event in events {
            switch event.kind {
            case "thinking", "tool", "result":
                work.append(event)
                continue
            default:
                flushWork()
            }

            switch event.kind {
            case "user": blocks.append(.user(event))
            case "assistant": blocks.append(.assistant(event))
            default: blocks.append(.notice(event))
            }
        }
        flushWork()
        return blocks
    }
}

public struct DailyChatPrompt: Codable, Hashable, Sendable, Identifiable {
    public typealias Option = ChatOptionModel

    public let id: String
    public let kind: String
    public let title: String
    public let detail: String?
    public let options: [Option]
    public let multiSelect: Bool?
    public let allowsText: Bool?
    public let toolCallId: String?
    public let interaction: ChatInteractionModel?

    public init(
        id: String, kind: String, title: String, detail: String? = nil, options: [Option] = [],
        multiSelect: Bool? = nil, allowsText: Bool? = nil, toolCallId: String? = nil,
        interaction: ChatInteractionModel? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.detail = detail
        self.options = options
        self.multiSelect = multiSelect
        self.allowsText = allowsText
        self.toolCallId = toolCallId
        self.interaction = interaction
    }
}

public struct DailyChatPage: Codable, Equatable, Sendable {
    public struct Snapshot: Codable, Equatable, Sendable {
        public let agent: String
        public let model: String?
        public let status: String
        public let reason: String?
        public let cannotSend: String?
        public let events: [DailyChatEvent]
        public let prompt: DailyChatPrompt?
        public let plan: [ChatPlanStepModel]?
        public let activeTurn: ChatActiveTurnModel?
        public let lastTurn: ChatTurnResultModel?
        public let turnDiff: ChatTurnDiffModel?
        public let recovery: ChatRecoveryModel?
        public let pendingPromptCount: Int?
        public let queuedMessages: [ChatQueuedMessageModel]?
        public let queuePaused: Bool?
        public let queuePauseReason: String?
        public let supportsSteer: Bool?

        public init(
            agent: String, model: String? = nil, status: String, reason: String? = nil, cannotSend: String? = nil,
            events: [DailyChatEvent], prompt: DailyChatPrompt? = nil, plan: [ChatPlanStepModel]? = nil,
            activeTurn: ChatActiveTurnModel? = nil, lastTurn: ChatTurnResultModel? = nil,
            turnDiff: ChatTurnDiffModel? = nil, recovery: ChatRecoveryModel? = nil, pendingPromptCount: Int? = nil,
            queuedMessages: [ChatQueuedMessageModel]? = nil, queuePaused: Bool? = nil, queuePauseReason: String? = nil,
            supportsSteer: Bool? = nil
        ) {
            self.agent = agent
            self.model = model
            self.status = status
            self.reason = reason
            self.cannotSend = cannotSend
            self.events = events
            self.prompt = prompt
            self.plan = plan
            self.activeTurn = activeTurn
            self.lastTurn = lastTurn
            self.turnDiff = turnDiff
            self.recovery = recovery
            self.pendingPromptCount = pendingPromptCount
            self.queuedMessages = queuedMessages
            self.queuePaused = queuePaused
            self.queuePauseReason = queuePauseReason
            self.supportsSteer = supportsSteer
        }
    }

    public let chatId: String
    public let snapshotVersion: Int
    public let snapshot: Snapshot
    public let earlierCursor: String?
    public let recoveryTurnId: String?
    public let activeTurnId: String?
    public let lastReplySeq: Int?
    public let workingDirectory: String?
    public let imagesByEvent: [String: [DailyChatImage]]?
}

public enum DailyChatPollResponse: Decodable, Equatable, Sendable {
    case unchanged(chatId: String, snapshotVersion: Int, lastReplySeq: Int)
    case updated(DailyChatPage)

    private enum CodingKeys: String, CodingKey {
        case unchanged, chatId, snapshotVersion, lastReplySeq
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        if try values.decodeIfPresent(Bool.self, forKey: .unchanged) == true {
            self = .unchanged(
                chatId: try values.decode(String.self, forKey: .chatId),
                snapshotVersion: try values.decode(Int.self, forKey: .snapshotVersion),
                lastReplySeq: try values.decode(Int.self, forKey: .lastReplySeq)
            )
        } else {
            self = .updated(try DailyChatPage(from: decoder))
        }
    }
}

public struct DailyChatTimeline: Sendable {
    public private(set) var page: DailyChatPage?
    public private(set) var earlierCursor: String?
    public private(set) var history: [DailyChatEvent] = []
    public private(set) var images: [String: [DailyChatImage]] = [:]

    public init() {}

    public var events: [DailyChatEvent] {
        let latest = page?.snapshot.events ?? []
        return history.isEmpty ? latest : history + latest
    }
    public var cachedImageEventIDs: [String] { images.keys.sorted() }

    public mutating func update(_ next: DailyChatPage) {
        if let previous = page {
            guard previous.chatId == next.chatId, previous.snapshotVersion <= next.snapshotVersion else { return }
            let nextIDs = Set(next.snapshot.events.lazy.map(\.id))
            history.removeAll { nextIDs.contains($0.id) }
            if let firstOverlap = previous.snapshot.events.firstIndex(where: { nextIDs.contains($0.id) }) {
                history.append(contentsOf: previous.snapshot.events[..<firstOverlap])
            } else if !previous.snapshot.events.isEmpty {
                // A disjoint latest page may have skipped more than one window while the phone was away.
                // Re-anchor history on the new latest page so the gap can be paged from its cursor.
                history = []
                earlierCursor = next.earlierCursor
            }
            if history.isEmpty && earlierCursor != nil { earlierCursor = next.earlierCursor }
        } else { earlierCursor = next.earlierCursor }
        page = next
        mergeImages(next.imagesByEvent, latest: next.snapshot.events)
    }

    @discardableResult public mutating func prepend(_ older: DailyChatPage, cursor: String) -> Bool {
        guard let page, older.chatId == page.chatId, older.snapshotVersion == page.snapshotVersion,
              earlierCursor == cursor else { return false }
        var existing = Set(history.lazy.map(\.id))
        existing.formUnion(page.snapshot.events.lazy.map(\.id))
        let added = older.snapshot.events.filter { existing.insert($0.id).inserted }
        if !added.isEmpty { history = added + history }
        earlierCursor = older.earlierCursor
        mergeImages(older.imagesByEvent, latest: page.snapshot.events)
        return true
    }

    private mutating func mergeImages(_ items: [String: [DailyChatImage]]?, latest: [DailyChatEvent]) {
        // Polls can omit attachments the caller already has for these events.
        if let items, !items.isEmpty { images.merge(items) { _, incoming in incoming } }
        guard !images.isEmpty else { return }
        // Keep the newest attachment payloads within a bounded memory budget.
        var remaining = 12_000_000
        var keep = Set<String>()
        // Walk the two windows directly. Most polls find all images in the latest page.
        scan: for window in [latest, history] {
            for event in window.reversed() {
                guard let attachments = images[event.id] else { continue }
                remaining -= attachments.reduce(0) { $0 + $1.data.utf8.count }
                if remaining < 0 { break scan }
                keep.insert(event.id)
                if keep.count == images.count { return }
            }
        }
        images = images.filter { keep.contains($0.key) }
    }
}
