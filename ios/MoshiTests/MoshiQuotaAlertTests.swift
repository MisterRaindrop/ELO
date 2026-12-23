import Foundation
import XCTest
@testable import Moshi

final class MoshiQuotaAlertTests: XCTestCase {
    func testIgnoresUnknownAndThresholdOrHigherAndSortsByRemainingQuota() {
        let alerts = MoshiQuotaAlertEvaluator.evaluate(
            quotas: [quota(.gemini, 6), quota(.claude, 20), quota(.codex, nil), quota(.codex, 0),
                     quota(.claude, 19), quota(.gemini, 21), quota(.codex, 5)],
            alternativeAccountProviders: [], thresholdPercent: 20
        )

        XCTAssertEqual(alerts.map(\.remainingPercent), [0, 5, 6, 19])
        XCTAssertEqual(alerts.map(\.severity), [.critical, .critical, .warning, .warning])
    }

    func testCarriesAccountAndResetDetailsAndUsesProviderSpecificAlternatives() throws {
        let alerts = MoshiQuotaAlertEvaluator.evaluate(
            quotas: [quota(.claude, 4), quota(.codex, 5, account: "Personal", canReset: true),
                     quota(.codex, 6, account: "Work")],
            alternativeAccountProviders: ["codex"], thresholdPercent: 15
        )

        XCTAssertEqual(alerts.map(\.provider), [.claude, .codex, .codex])
        XCTAssertEqual(alerts.map(\.accountLabel), ["Active", "Personal", "Work"])
        XCTAssertEqual(alerts.map(\.hasAlternativeAccount), [false, true, true])
        XCTAssertEqual(alerts.map(\.canUseResetCredit), [false, true, false])
        let personal = try XCTUnwrap(alerts.first { $0.accountLabel == "Personal" })
        XCTAssertEqual(personal.displayName, "Codex")
        XCTAssertEqual(personal.resetLabel, "Tomorrow")
        XCTAssertEqual(Set(alerts.map(\.id)).count, alerts.count)
    }

    @MainActor func testUsageProjectionHandlesUnknownProvidersAndGatesActionsOnCapabilities() {
        enum Provider: String { case claude, codex, gemini, other }
        let raw: [Provider: Double] = [.claude: 93.7, .codex: 105, .gemini: .infinity, .other: 100]
        let project: (Double) -> WidgetSnapshotSync.QuotaUsage = { percent in
            .init(accountLabel: "Current", usedPercent: percent, resetsAt: nil,
                  hasAlternativeAccount: true, resetCredits: 1)
        }
        let usage = WidgetSnapshotSync.projectUsage(raw, projecting: project)
        XCTAssertEqual(usage.count, 3)

        let available = WidgetSnapshotSync.quotaAlerts(usage: usage,
                                                        capabilities: ["mobile:account-switch", "mobile:codex-reset-credit"],
                                                        thresholdPercent: 20)
        XCTAssertEqual(available.map(\.provider), [.codex, .claude])
        XCTAssertEqual(available.map(\.remainingPercent), [0, 6])
        XCTAssertEqual(available.map(\.hasAlternativeAccount), [true, true])
        XCTAssertEqual(available.map(\.canUseResetCredit), [true, false])

        let unavailable = WidgetSnapshotSync.quotaAlerts(usage: raw, capabilities: [], thresholdPercent: 20, projecting: project)
        XCTAssertEqual(unavailable.map(\.hasAlternativeAccount), [false, false])
        XCTAssertEqual(unavailable.map(\.canUseResetCredit), [false, false])
    }

    @MainActor func testAlertsUseTheMostConsumedWindowAndItsResetTime() {
        let fiveHourReset = Date(timeIntervalSinceReferenceDate: 100)
        let weeklyReset = fiveHourReset.addingTimeInterval(86_400)
        let usage: [MoshiWidgetQuotaItem.Provider: WidgetSnapshotSync.QuotaUsage] = [
            .claude: .init(accountLabel: nil, usedPercent: 19, resetsAt: fiveHourReset,
                           fiveHourUsedPercent: 19, fiveHourResetsAt: fiveHourReset,
                           weeklyUsedPercent: 97, weeklyResetsAt: weeklyReset),
            .codex: .init(accountLabel: nil, usedPercent: nil, resetsAt: nil, weeklyUsedPercent: 80),
            .gemini: .init(accountLabel: nil, usedPercent: 23, resetsAt: weeklyReset,
                           fiveHourUsedPercent: 91, fiveHourResetsAt: fiveHourReset,
                           weeklyUsedPercent: 23, weeklyResetsAt: weeklyReset),
        ]

        let alerts = WidgetSnapshotSync.quotaAlerts(usage: usage, capabilities: [], thresholdPercent: 20)

        XCTAssertEqual(alerts.map(\.provider), [.claude, .gemini])
        XCTAssertEqual(alerts.map(\.remainingPercent), [3, 9])
        XCTAssertEqual(alerts.map(\.severity), [.critical, .warning])
        XCTAssertEqual(alerts.map(\.resetLabel), [weeklyReset, fiveHourReset].map {
            $0.formatted(date: .abbreviated, time: .shortened)
        })
        XCTAssertEqual(WidgetSnapshotSync.quotaAlerts(usage: usage, capabilities: [], thresholdPercent: 21).map(\.remainingPercent),
                       [3, 9, 20])
    }

    @MainActor func testAlertsFallBackToPrimaryUsageWhenBothWindowsAreUnknown() {
        let usage: [MoshiWidgetQuotaItem.Provider: WidgetSnapshotSync.QuotaUsage] = [
            .codex: .init(accountLabel: nil, usedPercent: 95, resetsAt: nil,
                          fiveHourUsedPercent: .infinity, weeklyUsedPercent: .nan),
        ]

        let alerts = WidgetSnapshotSync.quotaAlerts(usage: usage, capabilities: [], thresholdPercent: 20)

        XCTAssertEqual(alerts.map(\.remainingPercent), [5])
    }

    private func quota(_ provider: MoshiWidgetQuotaItem.Provider, _ remaining: Int?, account: String = "Active",
                       canReset: Bool = false) -> MoshiWidgetQuotaItem {
        MoshiWidgetQuotaItem(provider: provider, displayName: provider.rawValue.capitalized, accountLabel: account,
                             remainingPercent: remaining, resetLabel: "Tomorrow", canResetCredit: canReset)
    }
}
