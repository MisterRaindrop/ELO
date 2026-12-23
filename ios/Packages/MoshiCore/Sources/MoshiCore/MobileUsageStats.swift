import Foundation

public enum MobileUsageStatsRange: String, CaseIterable, Codable, Equatable, Sendable, Identifiable {
    case day = "1d"
    case week = "7d"
    case month = "30d"
    case quarter = "90d"
    case all = "all"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .day: "今天"
        case .week: "7 天"
        case .month: "30 天"
        case .quarter: "90 天"
        case .all: "全部"
        }
    }
}

public struct MobileUsageTokenMix: Codable, Equatable, Sendable {
    public let input: Double
    public let output: Double
    public let cacheRead: Double
    public let cacheWrite: Double
    public let reasoning: Double
}

public struct MobileUsageOverview: Codable, Equatable, Sendable {
    public let totalTokens: Double
    public let estimatedCost: Double?
    public let unpriced: Bool
    public let activeDays: Int
    /// Zero when the Hub has no prompt tokens to calculate a share.
    public let cacheReadShare: Double
    public let peakDay: String?
    public let peakDayTokens: Double
    public let tokenMix: MobileUsageTokenMix

    private enum CodingKeys: String, CodingKey {
        case totalTokens, estimatedCost, unpriced, activeDays, cacheReadShare, peakDay, peakDayTokens, tokenMix
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        totalTokens = try fields.decode(Double.self, forKey: .totalTokens)
        estimatedCost = try fields.decodeIfPresent(Double.self, forKey: .estimatedCost)
        unpriced = try fields.decode(Bool.self, forKey: .unpriced)
        activeDays = try fields.decode(Int.self, forKey: .activeDays)
        cacheReadShare = try fields.decode(Double?.self, forKey: .cacheReadShare) ?? 0
        peakDay = try fields.decodeIfPresent(String.self, forKey: .peakDay)
        peakDayTokens = try fields.decode(Double.self, forKey: .peakDayTokens)
        tokenMix = try fields.decode(MobileUsageTokenMix.self, forKey: .tokenMix)
    }
}

public struct MobileUsageDailyPoint: Codable, Equatable, Identifiable, Sendable {
    public var id: String { day }
    public let day: String
    public let total: Double
    public let cost: Double?
    public let activity: Int
    public let level: Int
}

public struct MobileUsageProviderSummary: Codable, Equatable, Identifiable, Sendable {
    public var id: String { provider }
    public let provider: String
    public let enabled: Bool
    public let topModel: String?
    public let totalTokens: Double
    /// Zero when there are no prompt tokens for this provider.
    public let cacheHitRate: Double
    public let sessions: Int
    public let activity: Int
    public let cost: Double?
    public let unpriced: Bool
    public let fiveHourTokens: Double
    public let fiveHourActivity: Int
    public let fiveHourCost: Double?
    public let weeklyTokens: Double
    public let weeklyActivity: Int
    public let weeklyCost: Double?

    private enum CodingKeys: String, CodingKey {
        case provider, enabled, topModel, totalTokens, cacheHitRate, sessions, activity, cost, unpriced
        case fiveHourTokens, fiveHourActivity, fiveHourCost, weeklyTokens, weeklyActivity, weeklyCost
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        provider = try fields.decode(String.self, forKey: .provider)
        enabled = try fields.decode(Bool.self, forKey: .enabled)
        topModel = try fields.decodeIfPresent(String.self, forKey: .topModel)
        totalTokens = try fields.decode(Double.self, forKey: .totalTokens)
        cacheHitRate = try fields.decode(Double?.self, forKey: .cacheHitRate) ?? 0
        sessions = try fields.decode(Int.self, forKey: .sessions)
        activity = try fields.decode(Int.self, forKey: .activity)
        cost = try fields.decodeIfPresent(Double.self, forKey: .cost)
        unpriced = try fields.decode(Bool.self, forKey: .unpriced)
        fiveHourTokens = try fields.decode(Double.self, forKey: .fiveHourTokens)
        fiveHourActivity = try fields.decode(Int.self, forKey: .fiveHourActivity)
        fiveHourCost = try fields.decodeIfPresent(Double.self, forKey: .fiveHourCost)
        weeklyTokens = try fields.decode(Double.self, forKey: .weeklyTokens)
        weeklyActivity = try fields.decode(Int.self, forKey: .weeklyActivity)
        weeklyCost = try fields.decodeIfPresent(Double.self, forKey: .weeklyCost)
    }
}

public struct MobileUsageRecentSession: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let provider: String
    public let hostLabel: String
    public let directory: String
    public let model: String?
    public let totalTokens: Double
    public let cost: Double?
    public let lastAt: Double
    public let activity: Int

    public var lastDate: Date { Date(timeIntervalSince1970: lastAt / 1_000) }
}

public struct MobileUsageStatsReport: Codable, Equatable, Sendable {
    public let range: String
    /// Zero when the Hub has not recorded a scan timestamp yet.
    public let updatedAt: Double
    public let scanning: Bool
    public let overview: MobileUsageOverview
    public let daily: [MobileUsageDailyPoint]
    public let providers: [MobileUsageProviderSummary]
    public let recentSessions: [MobileUsageRecentSession]

    private enum CodingKeys: String, CodingKey {
        case range, updatedAt, scanning, overview, daily, providers, recentSessions
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        range = try fields.decode(String.self, forKey: .range)
        updatedAt = try fields.decode(Double?.self, forKey: .updatedAt) ?? 0
        scanning = try fields.decode(Bool.self, forKey: .scanning)
        overview = try fields.decode(MobileUsageOverview.self, forKey: .overview)
        daily = try fields.decode([MobileUsageDailyPoint].self, forKey: .daily)
        providers = try fields.decode([MobileUsageProviderSummary].self, forKey: .providers)
        recentSessions = try fields.decode([MobileUsageRecentSession].self, forKey: .recentSessions)
    }

    public static func parse(_ result: JSONValue) throws -> Self {
        try decodeMobileResult(Self.self, from: result)
    }
}

extension WorkspaceStore {
    public func mobileUsageStats(range: MobileUsageStatsRange = .all, force: Bool = false) async throws -> MobileUsageStatsReport {
        let result = try await command("mobile:usage-stats", input: ["range": .string(range.rawValue), "force": .bool(force)])
        return try MobileUsageStatsReport.parse(result)
    }
}

public enum UsageHeatmapGridBuilder {
    public struct HeatmapCell: Identifiable, Equatable, Sendable {
        public let id: String
        public let day: String
        public let weekdayIndex: Int
        public let total: Double
        public let level: Int
        public let isPlaceholder: Bool
    }

    public struct HeatmapWeekColumn: Identifiable, Equatable, Sendable {
        public let id: String
        public let monthLabel: String?
        public let cells: [HeatmapCell]
    }

    public static func buildColumns(
        from daily: [MobileUsageDailyPoint], weeks: Int = 16, today: Date = .now, calendar: Calendar = .current
    ) -> [HeatmapWeekColumn] {
        guard weeks > 0 else { return [] }
        let localToday = calendar.startOfDay(for: today)
        let dayFormat = Date.ISO8601FormatStyle(timeZone: calendar.timeZone).year().month().day().dateSeparator(.dash)
        let localDay = localToday.formatted(dayFormat)
        let latestDailyDate = daily.lazy.compactMap { point -> Date? in
            guard point.day > localDay, let date = try? dayFormat.parse(point.day),
                  date.formatted(dayFormat) == point.day else { return nil }
            return date
        }.max()
        // Daily keys use the Mac's calendar day, which can already be tomorrow on the phone.
        let endDate = max(localToday, latestDailyDate ?? localToday)
        let endWeekdayIndex = (calendar.component(.weekday, from: endDate) + 5) % 7
        guard let lastMonday = calendar.date(byAdding: .day, value: -endWeekdayIndex, to: endDate) else { return [] }

        let pointsByDay = Dictionary(daily.map { ($0.day, $0) }, uniquingKeysWith: { first, _ in first })
        var gregorian = Calendar(identifier: .gregorian)
        gregorian.timeZone = calendar.timeZone
        var previousMonth: Int?

        return (0..<weeks).compactMap { column in
            let weekOffset = column - (weeks - 1)
            guard let monday = calendar.date(byAdding: .weekOfYear, value: weekOffset, to: lastMonday) else { return nil }

            let cells: [HeatmapCell] = (0..<7).compactMap { weekdayIndex in
                guard let date = calendar.date(byAdding: .day, value: weekdayIndex, to: monday) else { return nil }
                let day = date.formatted(dayFormat)
                let isPlaceholder = weekOffset == 0 && weekdayIndex > endWeekdayIndex
                let point = isPlaceholder ? nil : pointsByDay[day]
                return HeatmapCell(id: day, day: day, weekdayIndex: weekdayIndex,
                                   total: point?.total ?? 0, level: min(max(point?.level ?? 0, 0), 4), isPlaceholder: isPlaceholder)
            }
            guard cells.count == 7, let first = cells.first else { return nil }
            let month = gregorian.component(.month, from: monday)
            let monthLabel = month == previousMonth ? nil : "\(month)月"
            previousMonth = month
            return HeatmapWeekColumn(id: first.day, monthLabel: monthLabel, cells: cells)
        }
    }
}

public enum MobileUsageFormatter {
    private static let locale = Locale(identifier: "en_US")

    public static func tokens(_ value: Double) -> String {
        let format = FloatingPointFormatStyle<Double>.number.locale(locale).grouping(.never)
        let compact = format.precision(.fractionLength(1))
        switch abs(value) {
        case 1_000_000_000...: return (value / 1_000_000_000).formatted(compact) + "B"
        case 1_000_000...: return (value / 1_000_000).formatted(compact) + "M"
        case 1_000...: return (value / 1_000).formatted(compact) + "K"
        default: return value.formatted(format.precision(.fractionLength(0)))
        }
    }

    public static func cost(_ value: Double?) -> String {
        guard let value else { return "--" }
        return value.formatted(.currency(code: "USD").locale(locale).precision(.fractionLength(2)))
    }

    public static func percent(_ ratio: Double) -> String {
        ratio.formatted(.percent.locale(locale).precision(.fractionLength(0)).rounded(rule: .toNearestOrAwayFromZero))
    }

    public static func shortDay(_ yyyyMMdd: String) -> String {
        guard let match = yyyyMMdd.wholeMatch(of: /[0-9]{4}-([0-9]{2})-([0-9]{2})/),
              let month = Int(match.1), (1...12).contains(month),
              let day = Int(match.2), (1...31).contains(day) else { return yyyyMMdd }
        return "\(month)月\(day)日"
    }
}
