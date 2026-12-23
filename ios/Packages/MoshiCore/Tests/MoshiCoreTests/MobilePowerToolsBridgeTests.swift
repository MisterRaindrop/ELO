import Foundation
import Testing
@testable import MoshiCore

@MainActor struct MobilePowerToolsBridgeTests {
    @Test func botControlDecodesSnapshotsAndSendsOnlyRequestedChanges() async throws {
        let defaultFields: [String: JSONValue] = [
            "botsEnabled": true, "keepMacAwake": true, "resumeAfterRestart": true,
            "continueAfterUsageReset": true, "maxRounds": 30, "maxMinutes": 480, "maxConcurrent": 3,
            "pausedAll": false, "activeExecutionCount": 0,
        ]
        let defaults = JSONValue.object(defaultFields)
        var wakeDisabled = defaultFields
        wakeDisabled["keepMacAwake"] = false
        let changes: [String: JSONValue] = [
            "keepMacAwake": true, "resumeAfterRestart": false, "continueAfterUsageReset": true,
            "maxRounds": 8, "maxMinutes": 30, "maxConcurrent": 2,
        ]
        var changed = changes
        changed["botsEnabled"] = true
        changed["pausedAll"] = false
        changed["activeExecutionCount"] = 2
        var paused = changed
        paused["pausedAll"] = true
        let commands = [
            "mobile:bot-control-get", "mobile:bot-control-save", "mobile:bot-control-save",
            "mobile:bot-control-save", "mobile:bot-pause-all", "mobile:bot-pause-all",
        ]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [defaults, defaults, .object(wakeDisabled), .object(changed), .object(paused), .object(changed)])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.fetchMobileBotControl() == MobileBotControlSnapshot())
        #expect(try await store.saveMobileBotControl() == MobileBotControlSnapshot())
        #expect(try await store.saveMobileBotControl(keepMacAwake: false) == MobileBotControlSnapshot(keepMacAwake: false))
        let updated = MobileBotControlSnapshot(keepMacAwake: true, resumeAfterRestart: false, continueAfterUsageReset: true,
                                               maxRounds: 8, maxMinutes: 30, maxConcurrent: 2, activeExecutionCount: 2)
        #expect(try await store.saveMobileBotControl(keepMacAwake: true, resumeAfterRestart: false, continueAfterUsageReset: true,
                                                     maxRounds: 8, maxMinutes: 30, maxConcurrent: 2) == updated)
        var expectedPaused = updated
        expectedPaused.pausedAll = true
        #expect(try await store.setMobileBotsPaused(true) == expectedPaused)
        #expect(try await store.setMobileBotsPaused(false) == updated)

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [[:], [:], ["keepMacAwake": false], .object(changes), ["paused": true], ["paused": false]])
    }

    @Test func gitDefaultsPreserveExplicitFalseAndAgentSelection() async throws {
        let defaults: JSONValue = ["showAiActions": true, "draftByDefault": false, "aiAgent": "claude", "availableAgents": ["claude", "codex"]]
        let changed: JSONValue = ["showAiActions": false, "draftByDefault": true, "aiAgent": "codex", "availableAgents": ["claude", "codex"]]
        let commands = ["mobile:git-defaults-get", "mobile:git-defaults-save", "mobile:git-defaults-save", "mobile:git-defaults-save"]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [defaults, defaults, defaults, changed])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.fetchMobileGitDefaults() == MobileGitDefaultsSnapshot())
        #expect(try await store.saveMobileGitDefaults() == MobileGitDefaultsSnapshot())
        #expect(try await store.saveMobileGitDefaults(draftByDefault: false) == MobileGitDefaultsSnapshot())
        let expected = MobileGitDefaultsSnapshot(showAiActions: false, draftByDefault: true, aiAgent: "codex")
        #expect(try await store.saveMobileGitDefaults(showAiActions: false, draftByDefault: true, aiAgent: "codex") == expected)

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [[:], [:], ["draftByDefault": false], ["showAiActions": false, "draftByDefault": true, "aiAgent": "codex"]])
    }

    @Test func knowledgeReadsStatusAndEntriesAndSendsSearchDefaults() async throws {
        let status: JSONValue = [
            "available": true, "pluginEnabled": true, "workerRunning": true, "pendingCount": 1, "entryCount": 4,
            "lastReportAt": "2026-12-12T08:00:00Z", "reason": nil,
        ]
        let pending: JSONValue = ["id": "draft-1", "title": "Draft", "kind": "experience", "summary": "A pending experience", "status": "pending"]
        let entry: JSONValue = [
            "id": "skill-1", "title": "Swift tests", "kind": "skill", "summary": "Run the package tests", "body": "Run swift test.",
            "status": "approved", "tags": ["swift", "testing"], "updatedAt": "2026-12-12T07:00:00Z", "source": "session-1",
        ]
        let commands = ["mobile:knowledge-status", "mobile:knowledge-pending", "mobile:knowledge-search", "mobile:knowledge-search"]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [
            status, ["entries": [pending]], ["entries": []], ["entries": [entry, pending]],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let expectedStatus = MobileKnowledgeStatus(available: true, pluginEnabled: true, workerRunning: true, pendingCount: 1,
                                                   entryCount: 4, lastReportAt: "2026-12-12T08:00:00Z")
        let expectedPending = MobileKnowledgeEntry(id: "draft-1", title: "Draft", summary: "A pending experience")
        let expectedEntry = MobileKnowledgeEntry(id: "skill-1", title: "Swift tests", kind: "skill", summary: "Run the package tests",
                                                 body: "Run swift test.", status: "approved", tags: ["swift", "testing"],
                                                 updatedAt: "2026-12-12T07:00:00Z", source: "session-1")
        #expect(try await store.fetchMobileKnowledgeStatus() == expectedStatus)
        #expect(try await store.fetchMobileKnowledgePending() == [expectedPending])
        #expect(try await store.searchMobileKnowledge(query: "missing").isEmpty)
        #expect(try await store.searchMobileKnowledge(query: "Swift 测试", includeDrafts: true, limit: 10) == [expectedEntry, expectedPending])

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [
            [:], [:], ["query": "missing", "includeDrafts": false, "limit": 25], ["query": "Swift 测试", "includeDrafts": true, "limit": 10],
        ])
    }

    @Test func knowledgeEntryDetailDecodesRevision() async throws {
        let detail: JSONValue = [
            "id": "draft-1", "title": "Draft", "kind": "experience", "summary": "", "body": "Review this body.",
            "status": "pending", "tags": [], "revision": 7,
        ]
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:knowledge-entry"], replies: [detail])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let entry = try await store.fetchMobileKnowledgeEntry(id: "draft-1")
        #expect(entry.body == "Review this body.")
        #expect(entry.revision == 7)
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"] } == ["mobile:knowledge-entry"])
        #expect(requests.map { $0["input"] } == [["id": "draft-1"]])
    }

    @Test func knowledgeEntryDefaultsNullTagsAndRejectsMalformedTags() throws {
        let decoder = JSONDecoder()
        let entry = try decoder.decode(MobileKnowledgeEntry.self, from: Data(
            #"{"id":"draft","title":"Draft","kind":"experience","summary":"Summary","status":"pending","tags":null,"body":null}"#.utf8
        ))
        #expect(entry == MobileKnowledgeEntry(id: "draft", title: "Draft", summary: "Summary"))
        #expect(try decoder.decode(MobileKnowledgeEntry.self, from: JSONEncoder().encode(entry)) == entry)
        #expect(throws: DecodingError.self) {
            try decoder.decode(MobileKnowledgeEntry.self, from: Data(
                #"{"id":"draft","title":"Draft","kind":"experience","summary":"Summary","status":"pending","tags":"swift"}"#.utf8
            ))
        }
    }

    @Test func knowledgeReviewsSendRevisionAndReportsSendRange() async throws {
        let approved: JSONValue = ["ok": true, "id": "draft-1", "status": "approved"]
        let rejected: JSONValue = ["ok": true, "id": "draft-2", "status": "rejected"]
        let report: JSONValue = ["ok": true, "title": "Daily report", "summary": "Four entries", "generatedAt": "2026-12-12T08:00:00Z"]
        let commands = ["mobile:knowledge-review", "mobile:knowledge-review", "mobile:knowledge-generate-report", "mobile:knowledge-generate-report"]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [approved, rejected, report, ["ok": false]])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.reviewMobileKnowledge(id: "draft-1", approve: true, expectedRevision: 3) == MobileKnowledgeReviewResult(ok: true, id: "draft-1", status: "approved"))
        #expect(try await store.reviewMobileKnowledge(id: "draft-2", approve: false, expectedRevision: 7) == MobileKnowledgeReviewResult(ok: true, id: "draft-2", status: "rejected"))
        let expected = MobileKnowledgeReportResult(ok: true, title: "Daily report", summary: "Four entries", generatedAt: "2026-12-12T08:00:00Z")
        #expect(try await store.generateMobileKnowledgeReport() == expected)
        #expect(try await store.generateMobileKnowledgeReport(range: "7d") == MobileKnowledgeReportResult(ok: false))

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [
            ["id": "draft-1", "decision": "approve", "expectedRevision": 3], ["id": "draft-2", "decision": "reject", "expectedRevision": 7], ["range": "1d"], ["range": "7d"],
        ])
    }

    @Test func pluginsDecodeOptionalWorkerDetailsAndSendWorkerActions() async throws {
        let failed: JSONValue = [
            "id": "moshi.knowledge", "name": "Knowledge", "version": "1.0", "enabled": true, "hasWorker": true,
            "workerState": "error", "workerError": "Worker exited", "lastRestartAt": nil,
        ]
        let running: JSONValue = [
            "id": "moshi.knowledge", "name": "Knowledge", "version": "1.0", "enabled": true, "hasWorker": true,
            "workerState": "running", "workerError": nil, "lastRestartAt": "2026-12-12T08:00:00Z",
        ]
        let disabled: JSONValue = [
            "id": "theme", "name": "Theme", "version": nil, "enabled": false, "hasWorker": false, "workerState": "none",
            "workerError": nil, "lastRestartAt": nil,
        ]
        let commands = ["mobile:plugins-list", "mobile:plugin-restart-worker", "mobile:plugin-toggle"]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [
            ["plugins": [failed, disabled]], ["ok": true, "plugin": running], ["ok": true, "plugin": disabled],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let expectedFailed = MobilePluginStatus(id: "moshi.knowledge", name: "Knowledge", version: "1.0", enabled: true,
                                                hasWorker: true, workerState: "error", workerError: "Worker exited")
        let expectedRunning = MobilePluginStatus(id: "moshi.knowledge", name: "Knowledge", version: "1.0", enabled: true,
                                                 hasWorker: true, workerState: "running", lastRestartAt: "2026-12-12T08:00:00Z")
        let expectedDisabled = MobilePluginStatus(id: "theme", name: "Theme", enabled: false, hasWorker: false, workerState: "none")
        #expect(try await store.fetchMobilePlugins() == MobilePluginsSnapshot(plugins: [expectedFailed, expectedDisabled]))
        #expect(try await store.restartMobilePluginWorker(pluginID: "moshi.knowledge") == MobilePluginActionResult(ok: true, plugin: expectedRunning))
        #expect(try await store.toggleMobilePlugin(pluginID: "theme", enabled: false) == MobilePluginActionResult(ok: true, plugin: expectedDisabled))

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [[:], ["pluginId": "moshi.knowledge"], ["pluginId": "theme", "enabled": false]])
    }

    @Test func missingCapabilitiesReturnUpgradeErrorsBeforeSendingCommands() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        await expectUpgrade { try await store.fetchMobileBotControl() }
        await expectUpgrade { try await store.saveMobileBotControl() }
        await expectUpgrade { try await store.setMobileBotsPaused(true) }
        await expectUpgrade { try await store.fetchMobileGitDefaults() }
        await expectUpgrade { try await store.saveMobileGitDefaults() }
        await expectUpgrade { try await store.fetchMobileKnowledgeStatus() }
        await expectUpgrade { try await store.fetchMobileKnowledgePending() }
        await expectUpgrade { try await store.searchMobileKnowledge(query: "Swift") }
        await expectUpgrade { try await store.reviewMobileKnowledge(id: "draft", approve: true, expectedRevision: 1) }
        await expectUpgrade { try await store.generateMobileKnowledgeReport() }
        await expectUpgrade { try await store.fetchMobilePlugins() }
        await expectUpgrade { try await store.restartMobilePluginWorker(pluginID: "plugin") }
        await expectUpgrade { try await store.toggleMobilePlugin(pluginID: "plugin", enabled: true) }
        #expect(try bridge.commandRequests().isEmpty)
    }

    @Test(arguments: [
        "mobile:bot-control-get", "mobile:git-defaults-get", "mobile:knowledge-status",
        "mobile:knowledge-pending", "mobile:knowledge-search", "mobile:knowledge-entry", "mobile:plugins-list",
    ])
    func readsRetryAfterConnectionReset(_ command: String) async throws {
        let (client, first, fallback) = try resetFixture()
        _ = try await client.command(command, requestID: "same-request")
        #expect(first.sent.count == 1)
        #expect(fallback.sent == first.sent)
    }

    @Test(arguments: [
        "mobile:bot-control-save", "mobile:bot-pause-all", "mobile:git-defaults-save", "mobile:knowledge-review",
        "mobile:knowledge-generate-report", "mobile:plugin-restart-worker", "mobile:plugin-toggle",
    ])
    func mutationsDoNotRetryAfterConnectionReset(_ command: String) async throws {
        let (client, first, fallback) = try resetFixture()
        await #expect(throws: MacTransportError.self) { try await client.command(command, requestID: "same-request") }
        #expect(first.sent.count == 1)
        #expect(fallback.sent.isEmpty)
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

    private func resetFixture() throws -> (MacClient, TestPinnedConnection, TestPinnedConnection) {
        let body = #"{"result":{},"workspace":{"hosts":[],"stages":[],"tasks":[],"sessions":[],"bots":[],"messages":[]}}"#
        let first = TestPinnedConnection(.resetAfterRequest)
        let fallback = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(body.utf8))]))
        let url = try #require(URL(string: "https://127.0.0.1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "token", name: "Mac", deviceID: "test")
        let client = MacClient(credentials: credentials, transport: PinnedHTTPTransport(
            origin: url, fingerprint: pin, pool: PinnedConnectionPool(),
            makeConnection: { _, _, _ in first.sent.isEmpty ? first : fallback }
        ))
        return (client, first, fallback)
    }
}
