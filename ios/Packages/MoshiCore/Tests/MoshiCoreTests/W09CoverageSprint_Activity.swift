import Foundation
import Testing
@testable import MoshiCore

struct W09ActivityTests {
    @Test func liveActivitySettlesOnlyAfterEightQuietSecondsWithoutChildren() {
        let start = ContinuousClock.now
        var tracker = SessionActivityCompletion()
        var session = TerminalSession(id: "s", hostID: "h", name: "task", kind: .tmux, directory: "/repo")
        func observe(_ state: String?, at second: Int, online: Bool = true) -> (state: String, wakeAt: ContinuousClock.Instant?) {
            session.state = state
            return tracker.observe(session, online: online, now: start + .seconds(second))
        }
        #expect(observe(nil, at: 0).state == "unknown")
        #expect(observe("idle", at: 1).wakeAt == nil)
        session.subagentCount = 1
        for state in ["waiting", "waiting_permission", "unknown", "ready"] {
            #expect(observe(state, at: 2).state == "working")
        }
        #expect(observe("idle", at: 3, online: false).state == "offline")
        session.subagentCount = nil
        #expect(observe("waiting_permission", at: 4).state == "waiting_permission")
        #expect(observe("done", at: 5).wakeAt == start + .seconds(13))
        session.lastActivityAt = "later"
        #expect(observe("ready", at: 9).wakeAt == start + .seconds(17))
        #expect(observe("idle", at: 16).state == "working")
        #expect(observe("completed", at: 17).state == "completed")
        #expect(tracker.finished)
        #expect(observe("working", at: 18).wakeAt == nil)
        #expect(!tracker.finished)
    }

    @Test func triageAndUsageOrderDatedSessionsBeforeOtherEqualPriorityRows() {
        var dated = TerminalSession(id: "z", hostID: "h", name: "z", kind: .tmux, directory: "/repo", state: "failed",
                                    agentType: " Codex ", lastActivityAt: "2026-12-10T11:00:00Z")
        let failed = TerminalSession(id: "a", hostID: "h", name: "a", kind: .tmux, directory: "/repo", state: "failed")
        let asking = TerminalSession(id: "b", hostID: "h", name: "b", kind: .tmux, directory: "/repo", state: "waiting_permission")
        let pr = TriagePRInput(number: 3, title: "Check", branch: "main", workspaceName: "Repo")
        let triage = TriageEngine.build(sessions: [dated, failed, asking], openPRs: [pr])
        #expect(triage.map(\.id) == ["approval:b", "error:z", "error:a", "pr:0::Repo:3"])
        #expect(triage.map(\.subtitle) == ["等批准", "会话失败", "会话失败", "main"])
        dated.state = "connecting"
        dated.preview = "Working on tests"
        #expect(dated.activityStatus == .connecting)
        for sessions in [[dated, failed], [failed, dated]] {
            let summary = SessionUsageStatsBuilder.build(sessions: sessions)
            #expect(summary.byAgent.map(\.id) == ["codex", "terminal"])
            #expect(summary.topSessions.map(\.id) == ["z", "a"])
            #expect(summary.topSessions.map(\.estimatedMinutes) == [5, 5])
        }
    }

    @Test func quietHoursIncludeStartAndExcludeEndInServerTimezone() {
        let prefs = MobileNotificationPrefs(quietHoursEnabled: true, quietStartMinutes: 60, quietEndMinutes: 120, timeZone: "UTC")
        for kind in [MobileNotificationKind.completed, .longCommand] {
            #expect(!prefs.shouldDeliver(kind: kind, at: Date(timeIntervalSince1970: 3600)))
            #expect(prefs.shouldDeliver(kind: kind, at: Date(timeIntervalSince1970: 7200)))
        }
    }

    @Test func heatmapUsesFirstObservationOfDuplicateDay() throws {
        let day = MobileUsageDailyPoint(day: "1970-01-01", total: 8, cost: nil, activity: 1, level: 2)
        let later = MobileUsageDailyPoint(day: day.day, total: 2, cost: nil, activity: 1, level: 1)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let columns = UsageHeatmapGridBuilder.buildColumns(from: [day, later], weeks: 1, today: Date(timeIntervalSince1970: 0), calendar: calendar)
        let point = try #require(columns.first?.cells.first { $0.day == day.day })
        #expect(point.total == 8 && point.level == 2)
    }
}
