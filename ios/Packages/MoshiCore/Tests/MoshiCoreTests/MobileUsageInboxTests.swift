import Foundation
import Testing
@testable import MoshiCore

struct MobileUsageInboxTests {
    @Test func usageDistinguishesZeroFromUnavailableAndRejectsEmptyResponses() throws {
        let result: JSONValue = ["providers": [
            ["provider": "claude", "status": "unauthenticated", "windows": [], "accounts": []],
            ["provider": "codex", "status": "ok", "activeAccountId": "system", "updatedAt": "2026-12-10T12:34:56.123Z",
             "windows": [["id": "5h", "label": "5h", "usedPercent": 0, "resetsAt": "2026-12-10T16:30:00Z"]],
             "accounts": [["id": "system", "label": "System", "authenticated": true, "isSystem": true]],
             "rateLimitResetCredits": ["availableCount": 0, "supportsConsume": false]],
            ["provider": "gemini", "status": "unavailable", "windows": [], "accounts": []],
        ]]
        let usage = try MobileUsageSnapshot.parse(result)
        #expect(usage[.claude]?.status == .unauthenticated)
        #expect(usage[.codex]?.windows.first?.usedPercent == 0)
        #expect(usage[.codex]?.rateLimitResetCredits?.availableCount == 0)
        #expect(usage[.gemini]?.status == .unavailable)
        #expect(throws: MacError.invalidResponse) { try MobileUsageSnapshot.parse([:]) }
        #expect(throws: MacError.invalidResponse) { try MobileUsageSnapshot.parse(["providers": []]) }

        let switchResult: JSONValue = ["ok": true, "provider": "codex", "activeAccountId": "system", "usage": result]
        #expect(try MobileAccountSwitchResult.parse(switchResult).usage == usage)
        #expect(throws: MacError.invalidResponse) {
            try MobileAccountSwitchResult.parse(["ok": true, "provider": "codex", "activeAccountId": "other", "usage": result])
        }
    }

    @Test func inboxMatchesDesktopScopeUnreadSearchAndBadgeRules() throws {
        let items = [
            item("approval", host: "b", source: "connector_access", state: "waiting", waiting: "permission"),
            item("waiting", host: "a", state: "waiting"),
            item("global", state: "waiting"),
            item("working", host: "a", bucket: "working", state: "running"),
            item("other", host: "b", state: "completed", unread: true),
            item("read", host: "a", state: "completed"),
            item("archive", host: "a", bucket: "settled", state: "completed", archived: true),
        ]
        let snapshot = try MobileInboxSnapshot.parse(["items": .array(items), "badgeCount": 4, "updatedAt": "2026-12-10T12:34:56Z"])
        #expect(snapshot.filter(hostID: "a", unreadOnly: true, query: "").map(\.id) == ["approval", "waiting", "global", "working"])
        #expect(snapshot.filter(hostID: "a", unreadOnly: true, query: "other", currentThreadKey: "other").map(\.id) == ["other"])
        #expect(snapshot.filter(hostID: "a", unreadOnly: false, query: "REPO/a").count == 6)
        #expect(snapshot.filter(hostID: "a", unreadOnly: true, query: "Codex").count == 4)
        #expect(snapshot.badgeCount(hostID: "a") == 3)
        #expect(snapshot.badgeCount(hostID: nil) == 4)
        #expect(throws: MacError.invalidResponse) { try MobileInboxSnapshot.parse([:]) }
    }

    @Test func buildsLegacyInboxFromCachedSessionsAndBotNeedsYou() {
        let workspace = WorkspaceSnapshot(hosts: [Host(id: "mac", name: "Mac", address: "localhost", username: "me", port: 22, online: true)],
            stages: [], tasks: [], sessions: [
                TerminalSession(id: "s", hostID: "mac", name: "Session", kind: .tmux, directory: "/repo", state: "waiting",
                                attentionType: "permission"),
            ], bots: [], messages: [])
        let needs: JSONValue = ["rows": [
            ["key": "ask", "kind": "question", "title": "Bot asks", "conversationId": "c", "at": 20],
            ["key": "duplicate", "kind": "session", "title": "Session", "sessionId": "s", "at": 10],
        ]]
        let fallback = MobileInboxSnapshot.fallback(workspace: workspace, needsYou: needs)
        #expect(fallback.isFallback)
        #expect(fallback.items.map(\.id) == ["session:s", "bot:ask"])
        #expect(fallback.items.allSatisfy { $0.actions == [.open] })
        #expect(fallback.badgeCount == 2)
        #expect(fallback.aiSummaryEnabled == nil)
        for item in fallback.items { expectNoSummaryFields(item) }
    }

    @Test func inboxDecodesAndSearchesSummaryFieldsAlongsideLegacyItems() throws {
        let legacy = item("legacy", state: "completed")
        let fields = try #require(item("enriched", state: "completed").objectFields)
        let enriched: JSONValue = .object(fields.merging([
            "summaryTitle": "Migrate the schema", "summaryText": "Verified the rollback", "summaryProgress": "3 of 4 checks",
            "summarySource": "llm", "model": "gpt-5", "gitBranch": "feature/migration", "canReviewDiff": true,
        ]) { _, new in new })
        let snapshot = try MobileInboxSnapshot.parse([
            "items": [enriched, legacy], "badgeCount": 0, "updatedAt": "2026-12-12T08:00:00Z", "aiSummaryEnabled": true,
        ])
        #expect(snapshot.aiSummaryEnabled == true)
        let item = try #require(snapshot.items.first)
        #expect(item.summaryTitle == "Migrate the schema")
        #expect(item.summaryText == "Verified the rollback")
        #expect(item.summaryProgress == "3 of 4 checks")
        #expect(item.summarySource == .llm)
        #expect(item.model == "gpt-5")
        #expect(item.gitBranch == "feature/migration")
        #expect(item.canReviewDiff == true)
        for query in [" MIGRATE ", "the ROLLBACK", "3 of 4", "GPT-5", "feature/migration"] {
            #expect(snapshot.filter(hostID: nil, unreadOnly: false, query: query).map(\.id) == ["enriched"])
        }
        let legacySnapshot = try MobileInboxSnapshot.parse([
            "items": [legacy], "badgeCount": 0, "updatedAt": "2026-12-12T08:00:00Z",
        ])
        #expect(legacySnapshot.aiSummaryEnabled == nil)
        expectNoSummaryFields(try #require(legacySnapshot.items.first))
    }

    @Test func activityPreviewDecodesLegacyAndEnrichedReplies() throws {
        let decoder = JSONDecoder()
        let raw = try decoder.decode(MobileActivityPreview.self, from: Data(#"{"available":true,"text":"Agent reply"}"#.utf8))
        #expect(raw == .init(available: true, text: "Agent reply"))
        let missing = try decoder.decode(MobileActivityPreview.self, from: Data(#"{"available":false,"reason":"No reply"}"#.utf8))
        #expect(missing == .init(available: false, reason: "No reply"))
        let enriched = try decoder.decode(MobileActivityPreview.self, from: Data("""
            {
              "available": true, "text": "Agent reply", "at": "2026-12-12T08:00:00Z", "title": "Migration",
              "summary": "Verified rollback", "model": "gpt-5", "progress": "3 of 4", "summarySource": "rule"
            }
            """.utf8))
        #expect(enriched == .init(available: true, text: "Agent reply", at: "2026-12-12T08:00:00Z", title: "Migration",
                                  summary: "Verified rollback", model: "gpt-5", progress: "3 of 4", summarySource: .rule))
        #expect(try decoder.decode(MobileActivityPreview.self, from: JSONEncoder().encode(enriched)) == enriched)
    }

    @MainActor @Test func activityPreviewReturnsUpgradeReasonWithoutTheCapability() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let preview = try await store.activityPreview(hostID: "mac", sessionID: "s")
        #expect(preview == .init(available: false, reason: "请更新 Mac 端 ELO 以启用收件箱智能摘要。"))
        #expect(try bridge.commandRequests().isEmpty)
    }

    @MainActor @Test func activityPreviewCachesEventsPerHostAndModeAndIsolatesReconnections() async throws {
        let capability = "mobile:activity-preview"
        let bridge = try MobileBridgeFixture(capabilities: [capability], replies: [
            ["available": true, "text": "First", "summarySource": "llm"],
            ["available": true, "text": "Rule", "summarySource": "rule"],
            ["available": true, "text": "Second turn", "summarySource": "llm"],
            ["available": true, "text": "Other host", "summarySource": "llm"],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        async let first = store.activityPreview(hostID: "mac", sessionID: "s", eventID: "event-1")
        async let concurrent = store.activityPreview(hostID: "mac", sessionID: "s", eventID: "event-1")
        let (preview, repeated) = try await (first, concurrent)
        #expect(preview == repeated && preview.summarySource == .llm)
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "event-1") == preview)
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "event-1", useAiSummary: false).text == "Rule")
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "event-2").text == "Second turn")
        #expect(try await store.activityPreview(hostID: "remote", sessionID: "s", eventID: "event-1").text == "Other host")
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == Array(repeating: capability, count: 4))
        #expect(requests.map { $0["input"] } == [
            ["hostId": "mac", "sessionId": "s", "eventId": "event-1", "useAiSummary": true],
            ["hostId": "mac", "sessionId": "s", "eventId": "event-1", "useAiSummary": false],
            ["hostId": "mac", "sessionId": "s", "eventId": "event-2", "useAiSummary": true],
            ["hostId": "remote", "sessionId": "s", "eventId": "event-1", "useAiSummary": true],
        ])

        let reconnected = try MobileBridgeFixture(capabilities: [capability], replies: [["available": true, "text": "New Mac"]])
        try await reconnected.connect(store)
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "event-1").text == "New Mac")
    }

    @MainActor @Test func activityPreviewRefreshesLatestRequestsAndRetriesUnavailableEvents() async throws {
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:activity-preview"], replies: [
            ["available": true, "text": "First", "summarySource": "llm"],
            ["available": true, "text": "Latest", "summarySource": "llm"],
            ["available": false, "reason": "Transcript pending"],
            ["available": true, "text": "Ready", "summarySource": "llm"],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s").text == "First")
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s").text == "Latest")
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "turn").reason == "Transcript pending")
        #expect(try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: "turn").text == "Ready")
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["input"] } == [
            ["hostId": "mac", "sessionId": "s", "useAiSummary": true],
            ["hostId": "mac", "sessionId": "s", "useAiSummary": true],
            ["hostId": "mac", "sessionId": "s", "eventId": "turn", "useAiSummary": true],
            ["hostId": "mac", "sessionId": "s", "eventId": "turn", "useAiSummary": true],
        ])
    }

    private func expectNoSummaryFields(_ item: MobileInboxItem) {
        #expect(item.summaryTitle == nil && item.summaryText == nil && item.summaryProgress == nil)
        #expect(item.summarySource == nil && item.model == nil && item.gitBranch == nil && item.canReviewDiff == nil)
    }

    @Test func botAccessRequestsParseRequestAndGrantFacts() throws {
        let payload: JSONValue = [
            [
                "request": [
                    "id": "req-1",
                    "botId": "bot-review",
                    "botName": "定期执行 github 代码审查",
                    "source": "github",
                    "host": "github.com",
                    "login": "demo-user",
                    "name": .null,
                    "place": "example/demo-repo#2105",
                    "url": "https://github.com/example/demo-repo/pull/2105#issuecomment-1",
                    "excerpt": "Could you review the latest patch?",
                    "held": 2,
                    "state": "waiting",
                    "createdAt": 1_700_000_000_000,
                    "decidedAt": .null,
                ],
                "facts": [
                    "botName": "定期执行 github 代码审查",
                    "person": "@demo-user",
                    "identity": "@demo-user · GitHub（github.com）",
                    "place": "example/demo-repo#2105",
                    "tone": "high",
                    "rows": [
                        ["kind": "computer"],
                        ["kind": "approvals", "level": "auto"],
                        ["kind": "replies", "source": "github", "on": true],
                        ["kind": "held", "count": 2],
                    ],
                ],
            ],
        ]
        let entries = try BotAccessRequestEntry.parseList(payload)
        #expect(entries.count == 1)
        let first = try #require(entries.first)
        #expect(first.id == "req-1")
        #expect(first.request.botId == "bot-review")
        #expect(first.request.excerpt == "Could you review the latest patch?")
        #expect(first.request.url == "https://github.com/example/demo-repo/pull/2105#issuecomment-1")
        #expect(first.request.held == 2)
        #expect(first.facts.tone == "high")
        #expect(first.facts.rows.count == 4)
        #expect(first.facts.rows[1].level == "auto")
        #expect(first.facts.rows[2].on == true)
        #expect(first.facts.rows[3].count == 2)
    }

    @Test func terminalOutputDecodesLegacyAndResyncedPolls() throws {
        let decoder = JSONDecoder()
        let legacy = try decoder.decode(TerminalOutput.self, from: Data(#"{"cursor":1,"data":""}"#.utf8))
        let reset = try decoder.decode(TerminalOutput.self, from: Data(#"{"cursor":4,"data":"screen","reset":true,"truncated":true,"exitCode":0}"#.utf8))
        #expect(!legacy.reset && !legacy.truncated)
        #expect(reset.reset && reset.truncated && reset.exitCode == 0 && reset.cursor == 4)
    }

    private func item(_ key: String, host: String? = nil, bucket: String = "inbox", source: String = "session",
                      state: String, waiting: String? = nil, unread: Bool = false, archived: Bool = false) -> JSONValue {
        var fields: [String: JSONValue] = [
            "threadKey": .string(key), "eventId": "event", "bucket": .string(bucket), "source": .string(source),
            "title": .string(key), "state": .string(state), "unread": .bool(unread), "bell": false, "archived": .bool(archived),
            "priority": 0, "timestamp": 100, "actions": ["open"], "directory": "/repo/a", "agentType": "codex",
        ]
        if let host { fields["hostId"] = .string(host) }
        if let waiting { fields["waitingKind"] = .string(waiting) }
        return .object(fields)
    }
}

private extension JSONValue {
    var objectFields: [String: JSONValue]? {
        if case .object(let fields) = self { fields } else { nil }
    }
}
