import Foundation

public enum TriageCategory: String, CaseIterable, Codable, Equatable, Hashable, Sendable {
    case approval, error, readyForReview, openPR

    public var priority: Int {
        switch self {
        case .approval: 0
        case .error: 1
        case .readyForReview: 2
        case .openPR: 3
        }
    }

    public var title: String {
        switch self {
        case .approval: "待确认"
        case .error: "失败"
        case .readyForReview: "待检查"
        case .openPR: "开放的 PR"
        }
    }

    public var symbolName: String {
        switch self {
        case .approval: "hand.raised.fill"
        case .error: "exclamationmark.triangle.fill"
        case .readyForReview: "checkmark.circle"
        case .openPR: "arrow.triangle.branch"
        }
    }
}

public struct TriageItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let category: TriageCategory
    public let title: String
    public let subtitle: String
    public let sessionID: String?
    public let hostID: String?
    public let workspaceName: String?
    public let timestamp: Date?
    public let actionHint: String
}

public struct TriagePRInput: Equatable, Sendable {
    public let number: Int
    public let title: String
    public let branch: String
    public let workspaceName: String
    public let hostID: String?
    public let updatedAt: Date?

    public init(
        number: Int, title: String, branch: String, workspaceName: String,
        hostID: String? = nil, updatedAt: Date? = nil
    ) {
        self.number = number
        self.title = title
        self.branch = branch
        self.workspaceName = workspaceName
        self.hostID = hostID
        self.updatedAt = updatedAt
    }
}

public enum TriageEngine {
    public static func build(
        sessions: [AgentSession], openPRs: [TriagePRInput] = [],
        dismissedIDs: Set<String> = [], archivedSessionIDs: Set<String> = []
    ) -> [TriageItem] {
        build(sessions: sessions, openPRs: openPRs, dismissedIDs: dismissedIDs,
              archivedSessionIDs: archivedSessionIDs, now: .now)
    }

    /// Review candidates need an activity date in the preceding 24 hours.
    public static func build(
        sessions: [AgentSession], openPRs: [TriagePRInput] = [],
        dismissedIDs: Set<String> = [], archivedSessionIDs: Set<String> = [], now: Date
    ) -> [TriageItem] {
        let items = sessions.compactMap { session -> TriageItem? in
            guard !archivedSessionIDs.contains(session.id) else { return nil }
            return item(for: session, now: now)
        } + openPRs.map(item(for:))

        var seen = dismissedIDs
        return items.sorted { left, right in
            if left.category != right.category { return left.category.priority < right.category.priority }
            if left.timestamp != right.timestamp {
                guard let leftDate = left.timestamp else { return false }
                guard let rightDate = right.timestamp else { return true }
                return leftDate > rightDate
            }
            return left.id < right.id
        }.filter { seen.insert($0.id).inserted }
    }

    private static func item(for session: AgentSession, now: Date) -> TriageItem? {
        let date = session.activityDate
        let summary = session.activitySummary
        let category: TriageCategory
        let subtitle: String
        let action: String
        switch session.activityStatus {
        case .waiting(let label):
            category = .approval
            subtitle = [session.pendingTool, summary].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty } ?? label
            action = label
        case .failed:
            category = .error
            subtitle = summary ?? "会话失败"
            action = "查看错误"
        case .completed, .idle:
            guard let date, (0...86_400).contains(now.timeIntervalSince(date)), let summary else { return nil }
            category = .readyForReview
            subtitle = summary
            action = "检查结果"
        case .working, .connecting, .ready, .offline:
            return nil
        }
        return TriageItem(
            id: "\(category.rawValue):\(session.id)", category: category, title: session.name, subtitle: subtitle,
            sessionID: session.id, hostID: session.hostID, workspaceName: session.activityWorkspaceName,
            timestamp: date, actionHint: action
        )
    }

    private static func item(for pr: TriagePRInput) -> TriageItem {
        let host = pr.hostID ?? ""
        let id = "pr:\(host.utf8.count):\(host):\(pr.workspaceName):\(pr.number)"
        return TriageItem(
            id: id, category: .openPR, title: "#\(pr.number) \(pr.title)", subtitle: pr.branch,
            sessionID: nil, hostID: pr.hostID, workspaceName: pr.workspaceName, timestamp: pr.updatedAt,
            actionHint: "查看 PR"
        )
    }
}

public struct TriageDismissalStore: Sendable {
    private static let key = "moshi.triageDismissedIDs.v1" // gitleaks:allow

    public static func load(defaults: UserDefaults = .standard) -> Set<String> {
        StoredSessionIDs.load(key: key, defaults: defaults)
    }

    @discardableResult
    public static func dismiss(_ id: String, defaults: UserDefaults = .standard) -> Set<String> {
        StoredSessionIDs.update(key: key, defaults: defaults) { ids in
            if !id.isEmpty { ids.insert(id) }
        }
    }

    public static func clearAll(defaults: UserDefaults = .standard) {
        _ = StoredSessionIDs.update(key: key, defaults: defaults) { $0.removeAll() }
    }
}
