import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

public struct MoshiWidgetSessionItem: Codable, Equatable, Identifiable, Sendable {
    public enum Status: String, Codable, Sendable {
        case waiting, running, idle, done, failed, offline

        var priority: Int {
            switch self {
            case .waiting: 0
            case .running: 1
            case .idle, .done, .failed, .offline: 2
            }
        }
    }

    public let id: String
    public let name: String
    public let hostName: String
    public let agentType: String?
    public let status: Status
    public let subtitle: String
    public let deepLinkURL: URL?
    public let updatedAt: Date?

    public init(id: String, name: String, hostName: String, agentType: String? = nil,
                status: Status, subtitle: String, deepLinkURL: URL? = nil, updatedAt: Date? = nil) {
        self.id = id
        self.name = name
        self.hostName = hostName
        self.agentType = agentType
        self.status = status
        self.subtitle = subtitle
        self.deepLinkURL = deepLinkURL
        self.updatedAt = updatedAt
    }
}

public enum MoshiWidgetQuotaFormatter {
    /// Formats remaining time until reset concisely for widgets, e.g. "3h26m", "5d8h", "42m", "即将重置".
    public static func compactCountdown(until date: Date?, now: Date = .now) -> String? {
        guard let date,
              let minutes = Int(exactly: (date.timeIntervalSince(now) / 60).rounded(.down)) else { return nil }
        guard minutes > 0 else { return "即将重置" }

        let (hours, remainingMinutes) = minutes.quotientAndRemainder(dividingBy: 60)
        let (days, remainingHours) = hours.quotientAndRemainder(dividingBy: 24)
        if days > 0 {
            return "\(days)d" + (remainingHours > 0 ? "\(remainingHours)h" : "")
        }
        if hours > 0 {
            return "\(hours)h" + (remainingMinutes > 0 ? "\(remainingMinutes)m" : "")
        }
        return "\(minutes)m"
    }
}

public struct MoshiWidgetQuotaItem: Codable, Equatable, Sendable {
    public enum Provider: String, CaseIterable, Codable, Sendable {
        case claude, codex, gemini
    }

    public let provider: Provider
    public let displayName: String
    public let accountLabel: String
    public let remainingPercent: Int?
    public let resetLabel: String?
    public let canResetCredit: Bool
    public let fiveHourUsedPercent: Int?
    public let fiveHourResetShort: String?
    public var fiveHourResetAt: Date?
    public let weeklyUsedPercent: Int?
    public let weeklyResetShort: String?
    public var weeklyResetAt: Date?
    public let resetCreditsCount: Int?

    public var primaryUsedPercent: Int? {
        fiveHourUsedPercent ?? weeklyUsedPercent ?? remainingPercent.map { 100 - max(0, min(100, $0)) }
    }

    public var hasAnyQuota: Bool {
        fiveHourUsedPercent != nil || weeklyUsedPercent != nil || remainingPercent != nil
    }

    public func fiveHourResetDisplay(at now: Date) -> String? {
        resetDisplay(at: now, resetAt: fiveHourResetAt, fallback: fiveHourResetShort)
    }

    public func weeklyResetDisplay(at now: Date) -> String? {
        resetDisplay(at: now, resetAt: weeklyResetAt, fallback: weeklyResetShort)
    }

    private func resetDisplay(at now: Date, resetAt: Date?, fallback: String?) -> String? {
        if let resetAt {
            guard resetAt > now else { return nil }
            return MoshiWidgetQuotaFormatter.compactCountdown(until: resetAt, now: now)
        }
        guard let fallback, !fallback.isEmpty else { return nil }
        return fallback
    }

    public init(provider: Provider, displayName: String, accountLabel: String, remainingPercent: Int?,
                resetLabel: String? = nil, canResetCredit: Bool = false,
                fiveHourUsedPercent: Int? = nil, fiveHourResetShort: String? = nil, fiveHourResetAt: Date? = nil,
                weeklyUsedPercent: Int? = nil, weeklyResetShort: String? = nil, weeklyResetAt: Date? = nil,
                resetCreditsCount: Int? = nil) {
        self.provider = provider
        self.displayName = displayName
        self.accountLabel = accountLabel
        self.remainingPercent = remainingPercent
        self.resetLabel = resetLabel
        self.canResetCredit = canResetCredit
        self.fiveHourUsedPercent = fiveHourUsedPercent
        self.fiveHourResetShort = fiveHourResetShort
        self.fiveHourResetAt = fiveHourResetAt
        self.weeklyUsedPercent = weeklyUsedPercent
        self.weeklyResetShort = weeklyResetShort
        self.weeklyResetAt = weeklyResetAt
        self.resetCreditsCount = resetCreditsCount
    }
}

public struct MoshiWidgetSnapshot: Codable, Equatable, Sendable {
    public let updatedAt: Date
    public let macName: String
    public let connected: Bool
    public let waitingCount: Int
    public let runningCount: Int
    public let sessions: [MoshiWidgetSessionItem]
    public let quotas: [MoshiWidgetQuotaItem]

    public init(updatedAt: Date, macName: String, connected: Bool, waitingCount: Int, runningCount: Int,
                sessions: [MoshiWidgetSessionItem], quotas: [MoshiWidgetQuotaItem]) {
        self.updatedAt = updatedAt
        self.macName = macName
        self.connected = connected
        self.waitingCount = waitingCount
        self.runningCount = runningCount
        self.sessions = Self.leadingSessions(sessions)
        self.quotas = quotas
    }

    // Only six rows are ever encoded. Keep equal items in input order, including
    // ties at the cutoff, without copying and sorting the whole workspace.
    struct Rank {
        let id: String
        let status: MoshiWidgetSessionItem.Status
        let updatedAt: Date?

        func precedes(_ other: Self) -> Bool {
            if status.priority != other.status.priority { return status.priority < other.status.priority }
            switch (updatedAt, other.updatedAt) {
            case let (left?, right?) where left != right: return left > right
            case (_?, nil): return true
            case (nil, _?): return false
            default: return id < other.id
            }
        }
    }

    static func leading<T>(_ sessions: [T], rank: (T) -> Rank) -> [(T, Rank)] {
        var result: [(T, Rank)] = []
        for session in sessions {
            let candidate = rank(session)
            if result.count == 6 {
                guard candidate.precedes(result[5].1) else { continue }
                result.removeLast()
            }
            let index = result.firstIndex { candidate.precedes($0.1) } ?? result.endIndex
            result.insert((session, candidate), at: index)
        }
        return result
    }

    private static func leadingSessions(_ sessions: [MoshiWidgetSessionItem]) -> [MoshiWidgetSessionItem] {
        leading(sessions) { Rank(id: $0.id, status: $0.status, updatedAt: $0.updatedAt) }.map { $0.0 }
    }

    private enum CodingKeys: String, CodingKey {
        case updatedAt, macName, connected, waitingCount, runningCount, sessions, quotas
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(updatedAt: container.decode(Date.self, forKey: .updatedAt),
                      macName: container.decode(String.self, forKey: .macName),
                      connected: container.decode(Bool.self, forKey: .connected),
                      waitingCount: container.decode(Int.self, forKey: .waitingCount),
                      runningCount: container.decode(Int.self, forKey: .runningCount),
                      sessions: container.decode([MoshiWidgetSessionItem].self, forKey: .sessions),
                      quotas: container.decode([MoshiWidgetQuotaItem].self, forKey: .quotas))
    }
}

public enum MoshiWidgetStore {
    public static let snapshotKey = "moshi.widget.snapshot.v1"
    private static let pendingControlRouteKey = "moshi.widget.pending-control-route.v1"

    public enum ControlRoute: String, Sendable {
        case pendingBoard
        case voicePrompt

        public var deepLink: MoshiDeepLink {
            switch self {
            case .pendingBoard: .pendingBoard
            case .voicePrompt: .voicePrompt
            }
        }
    }

    public static func appGroupIdentifier(for bundleIdentifier: String?) -> String {
        MoshiShareInboxStore.appGroupIdentifier(for: bundleIdentifier)
    }

    public static func savePendingControlRoute(_ route: ControlRoute) throws {
        try savePendingControlRoute(route, to: sharedDefaults)
    }

    static func savePendingControlRoute(_ route: ControlRoute, to defaults: UserDefaults?) throws {
        guard let defaults else { throw CocoaError(.fileWriteNoPermission) }
        defaults.set(route.rawValue, forKey: pendingControlRouteKey)
    }

    public static func takePendingControlRoute() -> ControlRoute? {
        takePendingControlRoute(from: sharedDefaults)
    }

    static func takePendingControlRoute(from defaults: UserDefaults?) -> ControlRoute? {
        guard let defaults, let value = defaults.string(forKey: pendingControlRouteKey) else { return nil }
        defaults.removeObject(forKey: pendingControlRouteKey)
        return ControlRoute(rawValue: value)
    }

    public static func save(_ snapshot: MoshiWidgetSnapshot) {
        save(snapshot, to: defaults)
    }

    public static func load() -> MoshiWidgetSnapshot? {
        load(from: defaults)
    }

    public static func reloadWidgets() {
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
    }

    static func save(_ snapshot: MoshiWidgetSnapshot, to defaults: UserDefaults) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        defaults.set(data, forKey: snapshotKey)
    }

    static func load(from defaults: UserDefaults) -> MoshiWidgetSnapshot? {
        guard let data = defaults.data(forKey: snapshotKey) else { return nil }
        return try? JSONDecoder().decode(MoshiWidgetSnapshot.self, from: data)
    }

    private static var defaults: UserDefaults {
        sharedDefaults ?? .standard
    }

    private static var sharedDefaults: UserDefaults? {
        let groupID = MoshiShareInboxStore.defaultAppGroupIdentifier
        // A suite can be created even when the process lacks the group entitlement.
        guard FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID) != nil else { return nil }
        return UserDefaults(suiteName: groupID)
    }
}
