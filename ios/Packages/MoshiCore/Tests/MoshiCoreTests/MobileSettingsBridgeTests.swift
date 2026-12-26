import Foundation
import Testing
@testable import MoshiCore

@MainActor struct MobileSettingsBridgeTests {
    @Test func aiSettingsAndCatalogUseMacPayloadsAndDecodeLegacyFields() async throws {
        let models: JSONValue = ["deepseek": "deepseek-chat", "openai": "gpt-5", "custom": ""]
        let settings: JSONValue = ["enabled": true, "provider": "follow-default", "models": models]
        let snapshot: JSONValue = [
            "aiSummary": [
                "settings": settings,
                "resolved": ["ready": true, "provider": "openai", "providerLabel": "OpenAI", "model": "gpt-5"],
                "availableProviders": ["deepseek": false, "openai": true, "custom": false],
            ],
            "pluginModel": ["provider": "openai", "models": models],
            "claudeUsagePolling": true,
        ]
        let catalog: JSONValue = ["status": "built-in-fallback", "models": [["id": "gpt-5"], ["id": "gpt-5-mini", "label": "GPT-5 mini"]]]
        let preview: JSONValue = ["available": true, "text": "Summary", "summarySource": "llm"]
        let previewCommand = "mobile:activity-preview"
        let previewInput: JSONValue = ["hostId": "mac", "sessionId": "s", "eventId": "turn", "useAiSummary": true]
        let commands = ["mobile:ai-settings-get", previewCommand, "mobile:ai-summary-settings-save", previewCommand,
                        "mobile:plugin-model-save", previewCommand,
                        "mobile:plugin-model-catalog", "mobile:plugin-model-catalog", "mobile:claude-usage-polling-set"]
        let bridge = try MobileBridgeFixture(capabilities: Array(Set(commands)),
                                             replies: [snapshot, preview, snapshot, preview, snapshot, preview, catalog, catalog, snapshot])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let defaults = MobileAiSummarySettings()
        #expect(!defaults.enabled && defaults.provider == "follow-default")
        #expect(defaults.models == MobileProviderModels(deepseek: "", openai: "", custom: ""))
        let ai = try await store.fetchMobileAiSettings()
        #expect(ai.aiSummary.settings.enabled)
        #expect(ai.aiSummary.resolved.ready)
        #expect(ai.aiSummary.resolved.providerLabel == "OpenAI")
        #expect(ai.aiSummary.resolved.model == "gpt-5")
        #expect(ai.aiSummary.resolved.reason == nil)
        #expect(ai.aiSummary.availableProviders.openai && !ai.aiSummary.availableProviders.custom)
        #expect(ai.pluginModel.models.openai == "gpt-5")
        #expect(ai.pluginModel.customBaseUrl == nil)
        #expect(ai.claudeUsagePolling)
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "turn").available)
        #expect(try await store.saveMobileAiSummarySettings(ai.aiSummary.settings) == ai)
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "turn").available)
        #expect(try await store.saveMobilePluginModel(provider: "openai", models: ai.pluginModel.models) == ai)
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "turn").available)

        let options = try await store.fetchMobilePluginModelCatalog(provider: "openai")
        #expect(options.status == "built-in-fallback" && options.fetchedAt == nil)
        #expect(options.models.map(\.id) == ["gpt-5", "gpt-5-mini"])
        #expect(options.models.map(\.label) == [nil, "GPT-5 mini"])
        #expect(try await store.fetchMobilePluginModelCatalog(provider: "openai", refresh: true) == options)
        #expect(try await store.setMobileClaudeUsagePolling(true) == ai)

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [
            [:], previewInput, settings, previewInput, ["provider": "openai", "models": models], previewInput,
            ["provider": "openai", "refresh": false],
            ["provider": "openai", "refresh": true], ["enabled": true],
        ])
    }

    @Test func agentDefaultsPreserveExplicitFalseAndEmptyOverrides() async throws {
        let snapshot: JSONValue = [
            "defaultAgent": "codex", "defaultWorktreeMode": false,
            "agents": [["id": "codex", "label": "Codex", "installed": true, "model": "", "reasoningEffort": "high", "permissionMode": "auto"]],
        ]
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:agent-defaults-get", "mobile:agent-defaults-save"],
                                             replies: [snapshot, snapshot, snapshot])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let defaults = try await store.fetchMobileAgentDefaults()
        #expect(defaults.defaultAgent == "codex" && !defaults.defaultWorktreeMode)
        let agent = try #require(defaults.agents.first)
        #expect(agent.id == "codex" && agent.label == "Codex" && agent.installed)
        #expect(agent.model == "" && agent.reasoningEffort == "high" && agent.permissionMode == "auto")
        #expect(try await store.saveMobileAgentDefaults(defaultWorktreeMode: false) == defaults)
        #expect(try await store.saveMobileAgentDefaults(defaultAgent: "codex", agentId: "codex", model: "",
                                                        reasoningEffort: "high", permissionMode: "auto") == defaults)

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == ["mobile:agent-defaults-get", "mobile:agent-defaults-save", "mobile:agent-defaults-save"])
        #expect(requests.map { $0["input"] } == [
            [:], ["defaultWorktreeMode": false],
            ["defaultAgent": "codex", "agentId": "codex", "model": "", "reasoningEffort": "high", "permissionMode": "auto"],
        ])
    }

    @Test func worktreeCleanupDecodesOptionalSizesAndPartialDeletionResults() async throws {
        let scanReply: JSONValue = ["scannedAt": "2026-12-12T08:00:00Z", "worktrees": [
            ["id": "orphan", "hostId": "mac", "hostName": "Mac", "repoPath": "/repo", "repoName": "repo", "path": "/orphan",
             "branch": "old", "isMain": false, "isOrphan": true, "activeSessionCount": 0, "dirtyCount": 0, "unpushedCount": 0,
             "safeToDelete": true, "sizeBytes": 5_368_709_120],
            ["id": "main", "hostId": "mac", "hostName": "Mac", "repoPath": "/repo", "repoName": "repo", "path": "/repo",
             "branch": "main", "isMain": true, "isOrphan": false, "activeSessionCount": 1, "dirtyCount": 2, "unpushedCount": 3,
             "safeToDelete": false, "reason": "Main worktree"],
        ]]
        let deletion: JSONValue = ["deleted": ["/orphan"], "failed": [["path": "/repo", "error": "Main worktree"]]]
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:worktree-cleanup-scan", "mobile:worktree-cleanup-delete"],
                                             replies: [scanReply, scanReply, deletion])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let scan = try await store.scanMobileWorktreeCleanup()
        #expect(scan.scannedAt == "2026-12-12T08:00:00Z")
        #expect(scan.worktrees.map(\.id) == ["orphan", "main"])
        #expect(scan.worktrees.map(\.sizeBytes) == [5_368_709_120, nil])
        #expect(scan.worktrees.map(\.reason) == [nil, "Main worktree"])
        #expect(scan.worktrees.map(\.safeToDelete) == [true, false])
        #expect(scan.worktrees.last?.activeSessionCount == 1)
        #expect(scan.worktrees.last?.dirtyCount == 2)
        #expect(scan.worktrees.last?.unpushedCount == 3)
        #expect(try await store.scanMobileWorktreeCleanup(hostID: "mac", includeSizes: false) == scan)

        let result = try await store.deleteMobileWorktrees([
            .init(hostId: "mac", path: "/orphan", isOrphan: true, force: true), .init(hostId: "mac", path: "/repo"),
        ])
        #expect(result.deleted == ["/orphan"])
        #expect(result.failed == [.init(path: "/repo", error: "Main worktree")])
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == ["mobile:worktree-cleanup-scan", "mobile:worktree-cleanup-scan", "mobile:worktree-cleanup-delete"])
        #expect(requests.map { $0["input"] } == [
            ["includeSizes": true], ["hostId": "mac", "includeSizes": false],
            ["items": [["hostId": "mac", "path": "/orphan", "isOrphan": true, "force": true],
                       ["hostId": "mac", "path": "/repo", "isOrphan": false, "force": false]]],
        ])
    }

    @Test func notificationPrefsRoundTripThroughMac() async throws {
        let defaults: JSONValue = [
            "notifyApproval": true, "notifyCompleted": true, "notifyLongCommand": true, "notifyBell": false,
            "quietHoursEnabled": false, "quietStartMinutes": 1380, "quietEndMinutes": 480, "allowApprovalsDuringQuietHours": true,
        ]
        let updated: JSONValue = [
            "notifyApproval": false, "notifyCompleted": false, "notifyLongCommand": false, "notifyBell": true,
            "quietHoursEnabled": true, "quietStartMinutes": 0, "quietEndMinutes": 300, "allowApprovalsDuringQuietHours": false,
        ]
        let commands = ["mobile:notification-prefs-get", "mobile:notification-prefs-save"]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [defaults, updated])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.fetchMobileNotificationPrefs() == MobileNotificationPrefs())
        let prefs = MobileNotificationPrefs(notifyApproval: false, notifyCompleted: false, notifyLongCommand: false,
                                            notifyBell: true, quietHoursEnabled: true, quietStartMinutes: 0,
                                            quietEndMinutes: 300, allowApprovalsDuringQuietHours: false)
        #expect(try await store.saveMobileNotificationPrefs(prefs) == prefs)
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [[:], updated])
    }

    @Test func quietHoursWrapAtMidnightAndUseHalfOpenBoundaries() throws {
        let calendar = quietHoursCalendar()
        var prefs = MobileNotificationPrefs(quietHoursEnabled: true)
        for (minutes, expected) in [(22 * 60 + 59, false), (23 * 60, true), (0, true), (7 * 60 + 59, true), (8 * 60, false)] {
            let date = try localTime(minutes, calendar: calendar)
            #expect(prefs.isWithinQuietHours(at: date, calendar: calendar) == expected)
        }

        let noon = try localTime(12 * 60, calendar: calendar)
        prefs.quietStartMinutes = 12 * 60
        prefs.quietEndMinutes = 14 * 60
        #expect(prefs.isWithinQuietHours(at: noon, calendar: calendar))
        #expect(try !prefs.isWithinQuietHours(at: localTime(14 * 60, calendar: calendar), calendar: calendar))
        prefs.quietEndMinutes = prefs.quietStartMinutes
        #expect(!prefs.isWithinQuietHours(at: noon, calendar: calendar))
        prefs.quietEndMinutes = 14 * 60
        prefs.quietHoursEnabled = false
        #expect(!prefs.isWithinQuietHours(at: noon, calendar: calendar))
    }

    @Test func quietHoursOnlyAllowEnabledApprovalsToBypassSuppression() throws {
        let calendar = quietHoursCalendar()
        let midnight = try localTime(0, calendar: calendar)
        let noon = try localTime(12 * 60, calendar: calendar)
        var prefs = MobileNotificationPrefs(quietHoursEnabled: true)
        #expect(prefs.shouldDeliver(isApproval: true, at: midnight, calendar: calendar))
        #expect(!prefs.shouldDeliver(isApproval: false, at: midnight, calendar: calendar))
        #expect(prefs.shouldDeliver(isApproval: false, at: noon, calendar: calendar))
        #expect(!prefs.shouldDeliver(isApproval: false, isBell: true, at: noon, calendar: calendar))
        prefs.notifyBell = true
        #expect(prefs.shouldDeliver(isApproval: false, isBell: true, at: noon, calendar: calendar))
        #expect(!prefs.shouldDeliver(isApproval: false, isBell: true, at: midnight, calendar: calendar))
        prefs.allowApprovalsDuringQuietHours = false
        #expect(!prefs.shouldDeliver(isApproval: true, at: midnight, calendar: calendar))
        #expect(prefs.shouldDeliver(isApproval: true, at: noon, calendar: calendar))
        prefs.allowApprovalsDuringQuietHours = true
        prefs.notifyApproval = false
        #expect(!prefs.shouldDeliver(isApproval: true, at: midnight, calendar: calendar))
        #expect(!prefs.shouldDeliver(isApproval: true, at: noon, calendar: calendar))
    }

    @Test func quietHoursUseMacTimeZoneWhenPhoneIsElsewhere() throws {
        var calendar = quietHoursCalendar()
        calendar.timeZone = try #require(TimeZone(secondsFromGMT: 0))
        let utcAfternoon = try localTime(15 * 60, calendar: calendar)
        let utcMorning = try localTime(1 * 60, calendar: calendar)
        var prefs = MobileNotificationPrefs(notifyCompleted: false, notifyLongCommand: false, quietHoursEnabled: true,
                                            timeZone: "Asia/Shanghai")
        #expect(prefs.isWithinQuietHours(at: utcAfternoon, calendar: calendar))
        #expect(!prefs.isWithinQuietHours(at: utcMorning, calendar: calendar))
        #expect(prefs.shouldDeliver(kind: .approval, at: utcAfternoon, calendar: calendar))
        #expect(!prefs.shouldDeliver(kind: .completed, at: utcMorning, calendar: calendar))
        #expect(!prefs.shouldDeliver(kind: .longCommand, at: utcMorning, calendar: calendar))
        prefs.timeZone = nil
        #expect(!prefs.isWithinQuietHours(at: utcAfternoon, calendar: calendar))
    }

    @Test func olderMacGetsUpgradeMessagesWithoutSendingSettingsCommands() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        await expectUpgrade { try await store.fetchMobileAiSettings() }
        await expectUpgrade { try await store.saveMobileAiSummarySettings(.init()) }
        await expectUpgrade { try await store.saveMobilePluginModel(provider: "openai", models: .init()) }
        await expectUpgrade { try await store.fetchMobilePluginModelCatalog(provider: "openai") }
        await expectUpgrade { try await store.setMobileClaudeUsagePolling(false) }
        await expectUpgrade { try await store.fetchMobileAgentDefaults() }
        await expectUpgrade { try await store.saveMobileAgentDefaults() }
        await expectUpgrade { try await store.scanMobileWorktreeCleanup() }
        await expectUpgrade { try await store.deleteMobileWorktrees([]) }
        await expectUpgrade { try await store.fetchMobileNotificationPrefs() }
        await expectUpgrade { try await store.saveMobileNotificationPrefs(.init()) }
        #expect(try bridge.commandRequests().isEmpty)
    }

    private func expectUpgrade<T>(_ operation: @MainActor () async throws -> T) async {
        do {
            _ = try await operation()
            Issue.record("Expected an upgrade error for a missing capability")
        } catch MacError.server(let message) {
            #expect(message.hasPrefix("请更新 Mac 端 ELO 以"))
        } catch {
            Issue.record("Unexpected error: \(error)")
        }
    }

    private func quietHoursCalendar() -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
        return calendar
    }

    private func localTime(_ minutes: Int, calendar: Calendar) throws -> Date {
        try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 12, hour: minutes / 60, minute: minutes % 60)))
    }
}

@MainActor struct MobileBridgeFixture {
    private let connection: TestPinnedConnection

    init(
        capabilities: [String], replies: [JSONValue], initialSessions: [JSONValue] = [],
        sessions: [JSONValue] = [], refreshedSessions: [JSONValue]? = nil
    ) throws {
        func workspace(_ sessions: [JSONValue]) -> JSONValue {
            ["hosts": [], "stages": [], "tasks": [], "sessions": .array(sessions), "bots": [], "messages": []]
        }
        func snapshot(_ sessions: [JSONValue]) -> JSONValue {
            ["workspace": workspace(sessions), "name": "Test Mac", "version": "test", "protocol": 1,
             "capabilities": .array(capabilities.map(JSONValue.string))]
        }
        let encoder = JSONEncoder()
        var responses: [JSONValue] = [snapshot(initialSessions)] + replies.map { ["workspace": workspace(sessions), "result": $0] }
        if let refreshedSessions { responses.append(snapshot(refreshedSessions)) }
        connection = try TestPinnedConnection(.scripted(responses.map { scriptedHTTPResponse(body: try encoder.encode($0)) }))
    }

    func connect(_ store: WorkspaceStore) async throws {
        try await store.connect(to: scriptedMacClient(using: connection), persistence: TestPersistence())
        await store.refreshRemote()
        #expect(store.lastSyncedAt != nil)
    }

    var snapshotRequestCount: Int {
        connection.sent.filter { $0.starts(with: Data("GET /v1/snapshot ".utf8)) }.count
    }

    func commandRequests() throws -> [JSONValue] {
        try connection.sent.filter { $0.starts(with: Data("POST /v1/command ".utf8)) }.map { request in
            let separator = try #require(request.range(of: Data("\r\n\r\n".utf8)))
            return try JSONDecoder().decode(JSONValue.self, from: Data(request[separator.upperBound...]))
        }
    }

    private final class TestPersistence: WorkspacePersistence {
        func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
        func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
    }
}
