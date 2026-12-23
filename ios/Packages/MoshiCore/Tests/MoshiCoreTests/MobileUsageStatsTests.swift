import Foundation
import Testing
@testable import MoshiCore

struct MobileUsageStatsTests {
    @Test func decodesMobileReportAndPreservesNullableFields() throws {
        let json = """
            {
              "range": "30d", "updatedAt": 1796688000456, "scanning": true,
              "overview": {
                "totalTokens": 28700000000, "estimatedCost": 11632.15, "unpriced": true,
                "activeDays": 2, "cacheReadShare": 0.98, "peakDay": "2026-12-01", "peakDayTokens": 20000000000,
                "tokenMix": {"input": 300000000, "output": 100000000, "cacheRead": 28000000000,
                             "cacheWrite": 200000000, "reasoning": 100000000}
              },
              "daily": [
                {"day": "2026-12-01", "total": 20000000000, "cost": 11632.15, "activity": 35, "level": 4},
                {"day": "2026-12-02", "total": 8700000000, "cost": null, "activity": 12, "level": 2}
              ],
              "providers": [
                {
                  "provider": "codex", "enabled": true, "topModel": "gpt-5", "totalTokens": 20000000000,
                  "cacheHitRate": 0.98, "sessions": 4, "activity": 35, "cost": 11632.15, "unpriced": false,
                  "fiveHourTokens": 493300000, "fiveHourActivity": 2, "fiveHourCost": 17.52,
                  "weeklyTokens": 1240000, "weeklyActivity": 11, "weeklyCost": 32.25
                },
                {
                  "provider": "google", "enabled": true, "topModel": null, "totalTokens": 8700000000,
                  "cacheHitRate": 0, "sessions": 1, "activity": 12, "cost": null, "unpriced": true,
                  "fiveHourTokens": 0, "fiveHourActivity": 0, "fiveHourCost": 0,
                  "weeklyTokens": 0, "weeklyActivity": 0, "weeklyCost": null
                }
              ],
              "recentSessions": [
                {"id": "google:session-1", "provider": "google", "hostLabel": "Local Mac", "directory": "/repo",
                 "model": null, "totalTokens": 8700000000, "cost": null, "lastAt": 1796688000123, "activity": 12}
              ]
            }
            """
        let response = try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
        let report = try MobileUsageStatsReport.parse(response)
        #expect(report.range == "30d")
        #expect(report.updatedAt == 1_796_688_000_456)
        #expect(report.scanning)
        #expect(report.overview.totalTokens == 28_700_000_000)
        #expect(report.overview.estimatedCost == 11_632.15)
        #expect(report.overview.unpriced)
        #expect(report.overview.activeDays == 2)
        #expect(report.overview.cacheReadShare == 0.98)
        #expect(report.overview.peakDay == "2026-12-01")
        #expect(report.overview.peakDayTokens == 20_000_000_000)
        #expect(report.overview.tokenMix == MobileUsageTokenMix(input: 300_000_000, output: 100_000_000,
                                                              cacheRead: 28_000_000_000, cacheWrite: 200_000_000, reasoning: 100_000_000))
        #expect(report.daily.map(\.id) == ["2026-12-01", "2026-12-02"])
        #expect(report.daily.map(\.level) == [4, 2])
        #expect(report.daily.last?.cost == nil)
        #expect(report.providers.map(\.id) == ["codex", "google"])
        let codex = try #require(report.providers.first)
        #expect(codex.topModel == "gpt-5")
        #expect(codex.fiveHourTokens == 493_300_000)
        #expect(codex.fiveHourActivity == 2)
        #expect(codex.fiveHourCost == 17.52)
        #expect(codex.weeklyTokens == 1_240_000)
        #expect(codex.weeklyActivity == 11)
        #expect(codex.weeklyCost == 32.25)
        let google = try #require(report.providers.last)
        #expect(google.cost == nil)
        #expect(google.fiveHourCost == 0)
        #expect(google.weeklyCost == nil)
        let session = try #require(report.recentSessions.first)
        #expect(session.id == "google:session-1")
        #expect(session.hostLabel == "Local Mac")
        #expect(session.directory == "/repo")
        #expect(session.model == nil)
        #expect(session.cost == nil)
        #expect(session.lastDate == Date(timeIntervalSince1970: 1_796_688_000.123))
        let encoded = try JSONEncoder().encode(report)
        #expect(try JSONDecoder().decode(MobileUsageStatsReport.self, from: encoded) == report)
    }

    @Test func decodesHubReportBeforeTheFirstScan() throws {
        let provider: JSONValue = [
            "provider": "claude", "enabled": false, "topModel": nil, "totalTokens": 0,
            "cacheHitRate": nil, "sessions": 0, "activity": 0, "cost": nil, "unpriced": false,
            "fiveHourTokens": 0, "fiveHourActivity": 0, "fiveHourCost": nil,
            "weeklyTokens": 0, "weeklyActivity": 0, "weeklyCost": nil,
        ]
        let response: JSONValue = [
            "range": "all", "updatedAt": nil, "scanning": true,
            "overview": [
                "totalTokens": 0, "estimatedCost": nil, "unpriced": false, "activeDays": 0,
                "cacheReadShare": nil, "peakDay": nil, "peakDayTokens": 0,
                "tokenMix": ["input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0],
            ],
            "daily": [], "providers": [provider], "recentSessions": [],
        ]
        let report = try MobileUsageStatsReport.parse(response)
        #expect(report.scanning)
        #expect(report.updatedAt == 0)
        #expect(report.overview.cacheReadShare == 0)
        #expect(report.overview.peakDay == nil)
        #expect(report.overview.estimatedCost == nil)
        #expect(report.providers.first?.cacheHitRate == 0)
        #expect(report.daily.isEmpty && report.recentSessions.isEmpty)
    }

    @Test func rejectsMissingOrInvalidRequiredReportFields() {
        #expect(throws: MacError.invalidResponse) { try MobileUsageStatsReport.parse([:]) }
        #expect(throws: MacError.invalidResponse) {
            try MobileUsageStatsReport.parse(["range": "all", "updatedAt": "2026-12-01", "scanning": false])
        }
    }

    @Test func rangesAndDisplayFormatting() {
        let ranges = MobileUsageStatsRange.allCases
        #expect(ranges.map(\.id) == ["1d", "7d", "30d", "90d", "all"])
        #expect(ranges.map(\.title) == ["今天", "7 天", "30 天", "90 天", "全部"])
        #expect(MobileUsageFormatter.tokens(28_700_000_000) == "28.7B")
        #expect(MobileUsageFormatter.tokens(493_300_000) == "493.3M")
        #expect(MobileUsageFormatter.tokens(12_400) == "12.4K")
        #expect(MobileUsageFormatter.tokens(850) == "850")
        #expect(MobileUsageFormatter.cost(11_632.15) == "$11,632.15")
        #expect(MobileUsageFormatter.cost(17.52) == "$17.52")
        #expect(MobileUsageFormatter.cost(0) == "$0.00")
        #expect(MobileUsageFormatter.cost(nil) == "--")
        #expect(MobileUsageFormatter.percent(0.975) == "98%")
        #expect(MobileUsageFormatter.shortDay("2026-12-01") == "12月1日")
        #expect(MobileUsageFormatter.shortDay("invalid") == "invalid")
    }

    @Test func heatmapKeepsMondayColumnsAcrossMonthBoundariesAndPadsFutureDays() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.firstWeekday = 1
        calendar.timeZone = try #require(TimeZone(secondsFromGMT: 8 * 3_600))
        let today = try Date("2026-09-08T18:00:00Z", strategy: .iso8601)
        let daily = [
            MobileUsageDailyPoint(day: "2026-09-08", total: 200, cost: nil, activity: 2, level: 2),
            MobileUsageDailyPoint(day: "2026-08-31", total: 400, cost: nil, activity: 4, level: 4),
        ]
        let columns = UsageHeatmapGridBuilder.buildColumns(from: daily, weeks: 3, today: today, calendar: calendar)
        #expect(columns.map(\.id) == ["2026-08-24", "2026-08-31", "2026-09-07"])
        #expect(columns.map(\.monthLabel) == ["8月", nil, "9月"])
        #expect(columns.allSatisfy { $0.cells.map(\.weekdayIndex) == Array(0..<7) })
        #expect(columns.dropFirst().first?.cells.first?.total == 400)
        let current = try #require(columns.last)
        #expect(current.cells.map(\.day) == ["2026-09-07", "2026-09-08", "2026-09-09", "2026-09-10", "2026-09-11", "2026-09-12", "2026-09-13"])
        #expect(current.cells.map(\.id) == current.cells.map(\.day))
        #expect(current.cells.map(\.isPlaceholder) == [false, false, false, true, true, true, true])
        #expect(current.cells.map(\.level) == [0, 2, 0, 0, 0, 0, 0])
        #expect(current.cells.map(\.total) == [0, 200, 0, 0, 0, 0, 0])
    }

    @Test func heatmapIncludesTheMacsMondayWhileThePhoneIsStillOnSunday() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        // Monday morning in Shanghai, Sunday afternoon in Los Angeles.
        let today = try Date("2026-12-06T20:00:00Z", strategy: .iso8601)
        let daily = [
            MobileUsageDailyPoint(day: "2026-12-07", total: 9_000, cost: nil, activity: 1, level: 4),
            MobileUsageDailyPoint(day: "2026-12-06", total: 200, cost: nil, activity: 1, level: 2),
        ]
        let columns = UsageHeatmapGridBuilder.buildColumns(from: daily, weeks: 2, today: today, calendar: calendar)

        #expect(columns.map(\.id) == ["2026-11-30", "2026-12-07"])
        #expect(columns.first?.cells.last?.total == 200)
        let last = try #require(columns.last)
        #expect(last.cells.first?.total == 9_000)
        #expect(last.cells.first?.level == 4)
        #expect(last.cells.map(\.isPlaceholder) == [false, true, true, true, true, true, true])
    }

    @Test func emptyHeatmapUsesCalendarDaysAcrossDaylightSavingAndDefaultsToSixteenWeeks() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let today = try Date("2026-03-09T03:30:00Z", strategy: .iso8601)
        let columns = UsageHeatmapGridBuilder.buildColumns(from: [], today: today, calendar: calendar)
        #expect(columns.count == 16)
        let last = try #require(columns.last)
        #expect(last.id == "2026-03-02")
        #expect(last.cells.last?.day == "2026-03-08")
        #expect(last.cells.allSatisfy { $0.level == 0 && !$0.isPlaceholder })
        #expect(UsageHeatmapGridBuilder.buildColumns(from: [], weeks: 0, today: today, calendar: calendar).isEmpty)
    }
}
