import Foundation
import Testing
@testable import MoshiCore

@MainActor struct W09InboxTests {
    private let event = InboxEventReference(threadKey: "session:s", eventId: "turn")
    private let item: JSONValue = [
        "threadKey": "session:s", "eventId": "turn", "bucket": "inbox", "source": "session",
        "title": "Review", "state": "failed", "priority": 2, "timestamp": 42,
        "unread": false, "bell": true, "archived": false, "actions": ["open", "markRead"],
    ]

    @Test func actionsPreserveEventAndBatchScope() async throws {
        let snapshot: JSONValue = ["items": [item], "badgeCount": 1, "updatedAt": "2026-12-12T10:00:00Z"]
        let empty: JSONValue = ["items": [], "badgeCount": 0, "updatedAt": "2026-12-12T10:01:00Z"]
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:inbox", "mobile:inbox-action"],
                                             replies: [snapshot, empty, snapshot, empty])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let inbox = try await store.mobileInbox()
        #expect(!inbox.isFallback && inbox.badgeCount == 1)
        let reference = try #require(inbox.items.first?.event)
        #expect(reference == event)
        #expect(try await store.performInboxAction(.markRead, event: reference).items.isEmpty)
        #expect(try await store.performInboxAction(.archiveAll, hostID: "mac", items: [reference]) == inbox)
        #expect(try await store.performInboxAction(.markAllRead).badgeCount == 0)
        await #expect(throws: MacError.invalidResponse) { try await store.performInboxAction(.archiveAll, event: reference) }
        await #expect(throws: MacError.invalidResponse) { try await store.performInboxAction(.approve) }
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == ["mobile:inbox", "mobile:inbox-action", "mobile:inbox-action", "mobile:inbox-action"])
        #expect(requests.dropFirst().map { $0["input"] } == [
            ["action": "markRead", "threadKey": "session:s", "eventId": "turn"],
            ["action": "archiveAll", "hostId": "mac", "items": [["threadKey": "session:s", "eventId": "turn"]]],
            ["action": "markAllRead"],
        ])
    }

    @Test func snapshotRejectsDuplicateEventsInconsistentBadgesAndInvalidDates() {
        let snapshots: [JSONValue] = [
            ["items": [item, item], "badgeCount": 2, "updatedAt": "2026-12-12T10:00:00Z"],
            ["items": [item], "badgeCount": 0, "updatedAt": "2026-12-12T10:00:00Z"],
            ["items": [item], "badgeCount": 1, "updatedAt": "invalid"],
        ]
        for value in snapshots {
            #expect(throws: MacError.invalidResponse) { try MobileInboxSnapshot.parse(value) }
        }
    }

    @Test func olderBridgeIncludesBotRequestsWithoutEnablingWrites() async throws {
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:bot-needs-you"], replies: [
            ["rows": [["key": "a", "title": "Ask"], ["key": "p", "title": "Approve", "approval": true]]],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let inbox = try await store.mobileInbox()
        #expect(inbox.isFallback && inbox.items.map(\.id) == ["bot:p", "bot:a"])
        #expect(inbox.items.map(\.waitingKind) == [.permission, .waiting])
        #expect(try await store.botAccessRequests().isEmpty)
        await #expect(throws: MacError.server("请更新 Mac 端 ELO 以同步收件箱。")) {
            try await store.performInboxAction(.archive, event: self.event)
        }
        #expect(try bridge.commandRequests().map { $0["command"].string } == ["mobile:bot-needs-you"])
    }

    @Test func offlineFallbackUsesAttentionThenTimeAndKeepsArchivedHistorySearchable() throws {
        var workspace = PreviewData.workspace()
        workspace.hosts.append(Host(id: "mac", name: "Duplicate", address: "", username: "", port: 22, online: false))
        func session(_ key: String, _ state: String?, hook: String? = nil, agent: String? = "codex") -> TerminalSession {
            .init(id: key, hostID: "mac", name: key, kind: .tmux, directory: "/repo", state: state, agentType: agent, hookEvent: hook)
        }
        var blocked = session("blocked", "blocked", agent: nil)
        blocked.programStatusKind = "plan"
        blocked.lastActivityAt = "2026-12-12T10:01:00Z"
        workspace.sessions = [
            session("old", "waiting"), session("fail", "failed"), session("stop", nil, hook: "Stop"),
            session("interrupt", nil, hook: "Interrupt"), session("silent", nil), session("shell", nil, agent: nil),
            session("run", "working", agent: nil), session("end", "completed"), session("lost", "unknown"), blocked,
        ]
        let result = MobileInboxSnapshot.fallback(workspace: workspace)
        #expect(result.items.prefix(4).map(\.id) == ["session:blocked", "session:old", "session:fail", "session:run"])
        #expect(result.items.prefix(4).map(\.priority) == [1, 1, 2, 0])
        #expect(result.items.first?.waitingKind == .plan)
        #expect(result.items.first?.hostName == "MacBook Pro")
        #expect(result.badgeCount == 2)
        let history = result.filter(hostID: "mac", unreadOnly: false, query: "已归档")
        #expect(history.map(\.state) == [.completed, .interrupted, .idle, .completed, .unknown])
        #expect(history.allSatisfy { $0.archived })
        #expect(result.filter(hostID: nil, unreadOnly: false, query: "已中断").map(\.title) == ["interrupt"])
    }

    @Test func accessFactsAndDecisionsRoundTripThroughBridge() async throws {
        let request: JSONValue = [
            "id": "r", "botId": "b", "botName": "Review", "source": "git", "host": "example.org",
            "login": "alice", "place": "repo", "excerpt": "", "held": 0, "state": "waiting", "createdAt": 10,
        ]
        let facts: JSONValue = ["botName": "Review", "person": "Alice", "identity": "@alice",
                                "place": "repo", "tone": "high", "rows": [["kind": "held", "count": 0]]]
        let commands = ["mobile:bot-access-requests", "mobile:bot-access-decide"]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [[["request": request, "facts": facts]], [:]])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let expected = BotAccessRequestEntry(
            request: .init(id: "r", botId: "b", botName: "Review", source: "git", host: "example.org",
                           login: "alice", place: "repo", createdAt: 10),
            facts: .init(botName: "Review", person: "Alice", identity: "@alice", place: "repo",
                         tone: "high", rows: [.init(kind: "held", count: 0)])
        )
        #expect(try await store.botAccessRequests() == [expected])
        try await store.decideBotAccessRequest(requestID: expected.id, grant: false)
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.last?["input"] == ["requestId": "r", "grant": false])
    }

    @Test func fullPreviewCacheEvictsShortLivedRuleBeforeOlderLLMResult() async throws {
        let llm: JSONValue = ["available": true, "text": "answer", "summarySource": "llm"]
        let rule: JSONValue = ["available": true, "text": "fallback", "summarySource": "rule"]
        let replies = [llm, rule] + Array(repeating: llm, count: 79) + [["available": true, "text": "fresh"]]
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:activity-preview"], replies: replies)
        let store = WorkspaceStore()
        try await bridge.connect(store)
        func preview(_ event: Int) async throws -> String? {
            try await store.activityPreview(hostID: "mac", sessionID: "s", eventID: String(event)).text
        }
        for id in 0...80 {
            #expect(try await preview(id) == (id == 1 ? "fallback" : "answer"))
        }
        #expect(try await preview(0) == "answer")
        #expect(try await preview(1) == "fresh")
        #expect(try bridge.commandRequests().count == 82)
    }
}
