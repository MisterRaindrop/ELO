import Foundation
import Testing
@testable import MoshiCore

@MainActor struct W09BridgeTests {
    private func usage(_ account: String = "work", percent: Double = 100, credits: Int = 1) -> JSONValue {
        let codex: JSONValue = [
            "provider": "codex", "status": "ok", "activeAccountId": .string(account), "windows": [],
            "accounts": [["id": .string(account), "label": "Work", "authenticated": true,
                          "windows": [["id": "week", "label": "Week", "usedPercent": .number(percent)]]]],
            "rateLimitResetCredits": ["availableCount": .number(Double(credits)), "supportsConsume": true],
        ]
        return ["providers": [
            codex, ["provider": "gemini", "status": "error", "windows": [], "accounts": []],
            ["provider": "claude", "status": "unavailable", "windows": [], "accounts": []],
        ]]
    }

    private func receipt(_ account: String) -> JSONValue {
        ["ok": true, "provider": "codex", "activeAccountId": .string(account), "usage": usage(account)]
    }

    @Test func accountSwitchChecksBothRequestedIdentityAndNestedQuota() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [
            receipt("wrong"), receipt("work"), receipt("work"), usage(), usage(percent: 101), usage(credits: -1),
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        for provider in [UsageProvider.codex, .claude] {
            await #expect(throws: MacError.invalidResponse) {
                try await store.switchMobileAccount(provider: provider, accountId: "work")
            }
            #expect(store.mobileAccountSwitchTask == nil)
        }
        let switched = try await store.switchMobileAccount(provider: .codex, accountId: "work")
        let current = try await store.mobileUsage(refresh: true)
        #expect(switched.usage == current)
        #expect(current.providers.map(\.id) == [.codex, .gemini, .claude])
        #expect(current[.codex]?.accounts.first?.windows?.first?.usedPercent == 100)
        await #expect(throws: MacError.invalidResponse) { try await store.mobileUsage() }
        await #expect(throws: MacError.invalidResponse) { try await store.mobileUsage() }
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == [
            "mobile:account-switch", "mobile:account-switch", "mobile:account-switch", "mobile:usage", "mobile:usage", "mobile:usage",
        ])
        #expect(requests.suffix(4).map { $0["input"] } == [
            ["provider": "codex", "accountId": "work"], ["refresh": true], ["refresh": false], ["refresh": false],
        ])
    }

    @Test func supersededSwitchStillSerializesWritesAndOnlyLatestCanPublish() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [receipt("first"), receipt("last"), usage("last")])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        // Hold the preceding write so both switches queue before either reaches the bridge.
        let (gate, release) = AsyncStream<Void>.makeStream()
        store.mobileAccountSwitchTask = Task {
            for await _ in gate {}
            throw CancellationError()
        }
        defer { release.finish() }
        func enqueue(_ account: String) async throws -> Task<MobileAccountSwitchResult, Error> {
            let initial = store.mobileAccountSwitchID
            let task = Task { try await store.switchMobileAccount(provider: .codex, accountId: account) }
            let deadline = ContinuousClock.now + .seconds(5)
            while store.mobileAccountSwitchID == initial && ContinuousClock.now < deadline { await Task.yield() }
            try #require(store.mobileAccountSwitchID != initial)
            return task
        }
        let first = try await enqueue("first")
        let last = try await enqueue("last")
        #expect(try bridge.commandRequests().isEmpty)
        release.finish()
        let latest = try await store.mobileUsage()
        await #expect(throws: CancellationError.self) { try await first.value }
        #expect(try await last.value.usage == latest)
        #expect(latest[.codex]?.activeAccountId == "last")
        #expect(try bridge.commandRequests().map { $0["input"]["accountId"].string } == ["first", "last", nil])
        #expect(store.mobileAccountSwitchTask == nil)
    }

    @Test func usageStatsForwardsRangeForceAndMissingScanTime() async throws {
        let report: JSONValue = [
            "range": "7d", "updatedAt": .null, "scanning": true, "daily": [], "providers": [], "recentSessions": [],
            "overview": ["totalTokens": 0, "unpriced": false, "activeDays": 0, "cacheReadShare": .null, "peakDayTokens": 0,
                         "tokenMix": ["input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0]],
        ]
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [report])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let stats = try await store.mobileUsageStats(range: .week, force: true)
        #expect(stats.scanning && stats.updatedAt == 0 && stats.range == "7d")
        let request = try #require(bridge.commandRequests().first)
        #expect(request["command"] == "mobile:usage-stats")
        #expect(request["input"] == ["range": "7d", "force": true])
    }

    @Test func previewMutationsStayInWorkspaceAndPreserveSessionHistory() async throws {
        let store = WorkspaceStore()
        let host = try await store.saveHost(name: " Dev ", address: "local", username: "dev", port: "22")
        let session = try await store.openSession(hostID: host.id, name: "job", directory: "", kind: .tmux)
        #expect(session.directory == "~" && session.hostID == host.id)
        let started = try await store.startSession(hostID: host.id, name: "another")
        #expect(started.session.name == "another")
        try await store.saveTaskTitle("v1", title: " revised ")
        #expect(store.snapshot.tasks.first { $0.id == "v1" }?.title == "revised")
        try await store.removeTask("v1")
        #expect(!store.preferences.focusedTaskIDs.contains("v1"))
        try await store.deleteHost(host.id)
        #expect(store.host(host.id) == nil && store.session(session.id) == session)
    }

    @Test func remoteTaskWritesAndHostValidation() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [[:], [:], [:], [:]])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        for (port, transport) in [("65536", "ssh"), ("0", "mosh"), ("22", "other")] {
            await #expect(throws: WorkspaceError.invalidHost) {
                try await store.saveHost(name: "host", address: "site", username: "dev", port: port, preferredTransport: transport)
            }
        }
        await #expect(throws: WorkspaceError.missingHost) {
            try await store.saveHost(name: "host", address: "site", username: "dev", port: "22")
        }
        try await store.saveTaskTitle("t", title: "new")
        try await store.removeTask("t")
        try await store.deleteHost("h")
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == ["host:save", "task:update", "task:delete", "host:remove"])
        #expect(requests.map { $0["input"] } == [
            ["displayName": "host", "address": "site", "username": "dev", "sshPort": 22,
             "authKind": "ssh-agent", "preferredTransport": "ssh"],
            ["taskId": "t", "update": ["title": "new"]], ["taskId": "t"], ["hostId": "h"],
        ])
    }

    @Test func legacyOpenResolvesExistingNameOrNewShell() async throws {
        let old: JSONValue = ["id": "a", "hostID": "h", "name": "term", "kind": "tmux", "directory": "~"]
        let shell: JSONValue = ["id": "b", "hostID": "h", "name": "term", "kind": "shell", "directory": "~"]
        for kind in [SessionKind.tmux, .shell] {
            let bridge = try MobileBridgeFixture(capabilities: [], replies: [[:]], initialSessions: [old], sessions: [old, shell])
            let store = WorkspaceStore()
            try await bridge.connect(store)
            let session = try await store.openSession(hostID: "h", name: "term", directory: "", kind: kind, existing: true)
            #expect(session.id == (kind == .tmux ? "a" : "b"))
        }
    }

    @Test func legacyDaemonWithoutReceiptOrTargetUsesRequestedName() async throws {
        let daemon: JSONValue = ["id": "s", "hostID": "h", "name": "alias", "kind": "tmux",
                                 "directory": "~", "remoteSessionID": "term"]
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [["backend": "moshi"], [:]], sessions: [daemon])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let session = try await store.openSession(hostID: "h", name: "term", directory: "", kind: .tmux)
        #expect(session.id == "s")
        #expect(try bridge.commandRequests().last?["input"]["tmuxTarget"] == "term")
    }

    @Test func hostUpdateUsesSavedTransportAndMatchesCaseInsensitiveAddress() async throws {
        let (store, connection) = try await connect([commandResponse(["ok": true])])
        let host = try await store.saveHost(name: "Dev", address: "MAC.LOCAL", username: "user", port: "2222", hostID: "h",
                                            authKind: "private-key", password: "sample", privateKeyPath: "/test/key",
                                            privateKeyPassphrase: "fixture")
        #expect(host.id == "h")
        let input = try #require(commands(connection).first?["input"])
        #expect(input == ["displayName": "Dev", "address": "MAC.LOCAL", "username": "user", "sshPort": 2222,
                          "hostId": "h", "authKind": "private-key", "preferredTransport": "mosh", "password": "sample",
                          "privateKeyPath": "/test/key", "privateKeyPassphrase": "fixture"])
    }

    @Test func pendingKnowledgeReportReusesReceiptOnRetry() async throws {
        let pending = scriptedHTTPResponse(status: 409, body: Data(#"{"code":"operation_pending","error":"pending"}"#.utf8))
        let (store, connection) = try await connect([pending, commandResponse(["ok": true, "title": "Weekly"])])
        #expect(try await store.generateMobileKnowledgeReport(range: "7d").title == "Weekly")
        let sent = try commands(connection)
        try #require(sent.count == 2)
        #expect(sent[0]["requestId"].string?.isEmpty == false)
        #expect(sent[0] == sent[1])
    }

    // MobileBridgeFixture uses an empty host list and success responses only.
    private let workspace: JSONValue = [
        "hosts": [["id": "h", "name": "Dev", "address": "mac.local", "username": "user",
                   "port": 2222, "online": true, "preferredTransport": "mosh"]],
        "sessions": [], "bots": [], "messages": [], "stages": [], "tasks": [],
    ]

    private func commandResponse(_ result: JSONValue) throws -> Data {
        try scriptedHTTPResponse(body: JSONEncoder().encode(["workspace": workspace, "result": result]))
    }

    private func connect(_ replies: [Data]) async throws -> (WorkspaceStore, TestPinnedConnection) {
        let snapshot: JSONValue = ["workspace": workspace, "name": "Mac", "version": "test", "protocol": 1,
                                   "capabilities": ["mobile:knowledge-generate-report"]]
        let response = try scriptedHTTPResponse(body: JSONEncoder().encode(snapshot))
        let connection = TestPinnedConnection(.scripted([response] + replies))
        let store = WorkspaceStore()
        try await store.connect(to: scriptedMacClient(using: connection), persistence: MemoryStore())
        await store.refreshRemote()
        try #require(store.lastSyncedAt != nil)
        return (store, connection)
    }

    private func commands(_ connection: TestPinnedConnection) throws -> [JSONValue] {
        try connection.sent.dropFirst().map { data in
            let separator = try #require(data.range(of: Data("\r\n\r\n".utf8)))
            return try JSONDecoder().decode(JSONValue.self, from: data[separator.upperBound...])
        }
    }

    private final class MemoryStore: WorkspacePersistence {
        func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
        func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
    }
}
