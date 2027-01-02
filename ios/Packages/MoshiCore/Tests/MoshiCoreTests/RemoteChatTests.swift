import CryptoKit
import Foundation
import Testing
@testable import MoshiCore

private let chatJSON = #"""
{
  "id":"abc","hostId":"wire","cwd":"/repo","agent":"codex","agentSessionId":"native",
  "title":"Investigate retries","status":"waiting","preview":"Continue?",
  "createdAt":"2026-12-30T19:32:00Z","updatedAt":"2026-12-31T11:45:00Z",
  "prompt":{"id":"p1","kind":"permission","title":"Run tests?"},"archived":false,"pinned":true
}
"""#

struct RemoteChatTests {
    @Test func sessionIdentityAndFutureKinds() throws {
        let decoder = JSONDecoder()
        for kind: SessionKind in [.structuredChat, .shell, .tmux] {
            let data = try JSONEncoder().encode(kind)
            #expect(try decoder.decode(SessionKind.self, from: data) == kind)
        }
        #expect(try decoder.decode(SessionKind.self, from: Data(#""structured_chat""#.utf8)) == .structuredChat)
        #expect(try decoder.decode(SessionKind.self, from: Data(#""future_backend""#.utf8)) == .tmux)
        var session = TerminalSession(id: "main", hostID: "a", name: "A", kind: .tmux, directory: "/")
        #expect(!session.isStructuredChat && session.resolvedChatID == nil)
        session.kind = .structuredChat
        #expect(session.isStructuredChat && session.resolvedChatID == nil)
        session.kind = .tmux
        session.id = "chat:prefix"
        #expect(session.isStructuredChat && session.resolvedChatID == "prefix")
        session.chatID = ""
        #expect(session.resolvedChatID == "prefix")
        session.chatID = "explicit"
        session.id = "uplink:a:chat:prefix"
        #expect(session.isStructuredChat && session.resolvedChatID == "explicit")
        let data = try JSONEncoder().encode(session)
        #expect(try decoder.decode(TerminalSession.self, from: data) == session)
    }

    @Test func summaryProjectsToCanonicalHostAndFoldsTranscript() throws {
        let summary = try JSONDecoder().decode(RemoteChatSummary.self, from: Data(chatJSON.utf8))
        let chat = summary.asTerminalSession(hostID: "uplink:a")
        #expect(chat.kind == .structuredChat && chat.id == "chat:abc" && chat.chatID == "abc")
        #expect(chat.hostID == "uplink:a" && chat.directory == "/repo")
        #expect(chat.displayTitle == "Investigate retries" && chat.conversationKey == "codex:native")
        #expect(chat.lastActivityAt == summary.updatedAt && chat.preview == summary.preview)
        #expect(chat.state == "waiting" && chat.attentionType == "permission" && chat.pendingTool == "Run tests?")
        var snapshot = WorkspaceSnapshot.empty
        var alias = TerminalSession(id: "codex:native", hostID: "uplink:a", name: "Alias", kind: .tmux,
                                    directory: "/repo", agentType: "codex", agentSessionID: "native")
        snapshot.sessions = [alias, chat, chat]
        alias.hostID = "uplink:b"
        alias.id = "other"
        snapshot.sessions.append(alias)
        #expect(snapshot.projectingStructuredChats().sessions == [chat, alias])
        var older = chat
        older.id = "chat:old"
        older.chatID = "old"
        older.lastActivityAt = summary.createdAt
        snapshot.sessions.append(older)
        snapshot.tasks = [WorkTask(id: "linked", title: "Linked task", stageID: "working", sessionID: "codex:native",
                                   assistant: "", updatedAt: .now, note: "", sessionIds: [older.id, chat.id, alias.id])]
        let projected = snapshot.projectingStructuredChats()
        #expect(projected.sessions == [chat, alias])
        #expect(projected.tasks.first?.sessionID == chat.id)
        #expect(projected.tasks.first?.sessionIds == [chat.id, alias.id])
    }

    @Test func conditionalAndFullSnapshot() throws {
        let decoder = JSONDecoder()
        let unchanged = try decoder.decode(RemoteChatSnapshotResponse.self,
            from: Data(#"{"unchanged":true,"chatId":"abc","version":9}"#.utf8))
        #expect(unchanged.unchanged == true && unchanged.snapshot == nil && unchanged.chat == nil)
        let json = """
        {"unchanged":false,"chatId":"abc","version":10,"chat":\(chatJSON),"snapshot":{
          "agent":"codex","model":"m","permission":"auto","effort":"high","status":"waiting",
          "liveOptions":{"models":[{"id":"m","label":"M","supportedEfforts":["high"]}]},
          "optionState":{"effort":"next_turn"},"contextUsage":{"usedTokens":234},
          "plan":[{"title":"Test","status":"in_progress"}],"activeTurn":{"id":"t1","startedAt":250},
          "lastTurn":{"status":"failed","endedAt":"2026-12-31T11:45:00Z"},
          "recovery":{"kind":"failed","text":"retry","action":"retry"},
          "events":[{"id":"u","kind":"user","text":"Hello"},{"id":"tool","kind":"tool","text":"ls","callID":"call-1"},
                    {"id":"a","kind":"assistant","text":"Hi","artifacts":[{"id":"f","revision":"v2","title":"Plan","mimeType":"text/plain","kind":"text"}]}],
          "hasEarlier":true,"prompt":{"id":"p1","kind":"permission","title":"Run?","options":[]},
          "pendingPromptCount":1,"queuePaused":true,"queuePauseReason":"interrupted",
          "queuedMessages":[{"id":"q","text":"Next","imageCount":1,"createdAt":"2026-12-31T11:45:00Z"}]}}
        """
        let response = try decoder.decode(RemoteChatSnapshotResponse.self, from: Data(json.utf8))
        let page = try #require(response.snapshot)
        #expect(page.hasEarlier && page.activeTurn?.id == "t1" && page.prompt?.id == "p1")
        #expect(page.events[1].callID == "call-1" && page.events.last?.artifacts?.first?.revision == "v2")
        #expect(page.queuedMessages?.first?.imageCount == 1 && page.queuePaused == true)
        #expect(page.liveOptions?.models?.first?.supportedEfforts == ["high"])
        #expect(try decoder.decode(RemoteChatSnapshotResponse.self, from: JSONEncoder().encode(response)) == response)
    }

    @Test func optionalServerInfoAndModelCatalog() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode(ServerInfo.self, from: Data("{}".utf8))
        #expect(old.chatHost == nil)
        let health = try decoder.decode(ServerInfo.self, from: Data(#"""
        {"chatHost":{"available":true,"running":true,"scriptPresent":true,"nodeVersion":"v25.9.0",
                     "version":"1","chatCount":3,"busyCount":1}}
        """#.utf8)).chatHost
        #expect(health?.nodeVersion == "v25.9.0" && health?.chatCount == 3 && health?.running == true)
        let models = try decoder.decode(RemoteChatModelsResponse.self, from: Data(#"""
        {"agents":[{"id":"codex","available":true,"label":"Codex","defaultModel":"m","models":[{"id":"m","label":"M"}]}]}
        """#.utf8))
        #expect(models.agents.first?.defaultModel == "m")
        #expect(models.agents.first?.models?.first?.variants == nil)
    }

    @Test func remoteModelCatalogDecodesEffortVariantsAndEmptyDefaults() throws {
        let response = try JSONDecoder().decode(RemoteChatModelsResponse.self, from: Data(#"""
        {"agents":[{"id":"antigravity","available":true,"label":"Antigravity","models":[
          {"id":"","label":"Antigravity（默认）"},
          {"id":"gemini-4-neon","label":"Gemini 4 Neon","supportedEfforts":["high"],"variants":{"high":"gemini-4-neon-high"}}
        ]}]}
        """#.utf8))
        let options = try #require(response.agents.first?.models)
        #expect(options == [
            RemoteChatModelOption(id: "", label: "Antigravity（默认）"),
            RemoteChatModelOption(id: "gemini-4-neon", label: "Gemini 4 Neon", supportedEfforts: ["high"],
                                  variants: ["high": "gemini-4-neon-high"])
        ])
    }
}

@MainActor private final class RemoteChatDisk: WorkspacePersistence {
    func load(defaultSnapshot: WorkspaceSnapshot) async throws -> WorkspaceDocument? { nil }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) async throws {}
}

@MainActor struct RemoteChatRoutingTests {
    @Test func terminalAPIsRejectChatBeforeOpeningAPTY() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        let kind: SessionKind = .structuredChat
        #expect(throws: WorkspaceError.invalidSession) {
            try store.createSession(hostID: "local", name: "chat", directory: "/", kind: kind)
        }
        await #expect(throws: WorkspaceError.invalidSession) {
            try await store.openSession(hostID: "local", name: "chat", directory: "/", kind: .structuredChat)
        }
        let connection = TestPinnedConnection(.scripted([]))
        let client = scriptedMacClient(using: connection)
        await #expect(throws: WorkspaceError.invalidSession) {
            try await client.openTerminal(hostID: "local", sessionID: "chat:abc", columns: 80, rows: 24)
        }
        #expect(connection.sent.isEmpty)
        #expect(store.sessions.isEmpty)
    }

    private func node(_ id: String) throws -> PairedNode {
        let key = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
        return try PairedNode(spaceID: "space", host: .init(
            hostID: id, noisePubKey: key.base64EncodedString(), sshUser: "dev", sshLoopbackPort: 22,
            sshHostKeys: [], hostKeyRevision: 1, alwaysOn: true, hostname: id))
    }

    @Test func directProjectionPreservesEachHostWhenWireIDsCollide() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        var workspace = WorkspaceSnapshot.empty
        workspace.hosts = [.init(id: "wire", name: "Host", address: "localhost", username: "", port: 22, online: true)]
        let summary = try JSONDecoder().decode(RemoteChatSummary.self, from: Data(chatJSON.utf8))
        var chat = summary.asTerminalSession(hostID: "wire")
        // A legacy workspace may only identify the chat by prefix. Resolve it
        // before the second Core's canonical ID gets an uplink namespace.
        chat.chatID = nil
        let alias = TerminalSession(id: "codex:native", hostID: "wire", name: "Transcript", kind: .tmux,
                                    directory: "/repo", agentType: "codex", agentSessionID: "native")
        workspace.sessions = [alias, chat, chat]
        let snapshot = MacSnapshotResponse(workspace: workspace, name: "Host", version: "1", protocol: 1, capabilities: [])
        let nodes = try [node("a"), node("b")]
        var discovery = SpaceDiscoverySnapshot()
        discovery.apply(.hostsSnapshot(["a", "b"].map {
            RelayDiscoveredHost(hostID: $0, name: $0, online: true, capabilities: ["core"])
        }, snapshotSeq: 1))
        store.federation.transport.snapshot = { _ in snapshot }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery) { _ in
            scriptedMacClient(using: TestPinnedConnection(.scripted([])))
        }
        let deadline = ContinuousClock.now + .seconds(3)
        while store.federatedClientsByHostID.count != 2 {
            guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(store.sessions.count == 2)
        #expect(Set(store.sessions.map(\.hostID)) == ["uplink:a", "uplink:b"])
        #expect(Set(store.sessions.map(\.id)).count == 2)
        for row in store.sessions {
            #expect(row.kind == .structuredChat && row.chatID == "abc")
            #expect(store.wireSession(row).id == "chat:abc")
        }
    }

    @Test func hubAndDirectPeersUseTheirOwnCapabilitiesHealthAndWireIDs() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        var workspace = WorkspaceSnapshot.empty
        workspace.hosts = [.init(id: "wire", name: "A", address: "localhost", username: "", port: 22, online: true, isLocal: true)]
        let capabilities = ["remote-chat:create", "mobile:server-info", "remote-chat:snapshot", "remote-chat:models",
                            "remote-chat:rename", "remote-chat:archive"]
        let primary = MacSnapshotResponse(workspace: workspace, name: "Mac", version: "1", protocol: 1, capabilities: capabilities)
        let encoded = String(decoding: try JSONEncoder().encode(workspace), as: UTF8.self)
        func reply(_ result: String) -> Data {
            scriptedHTTPResponse(body: Data("{\"workspace\":\(encoded),\"result\":\(result)}".utf8))
        }
        let hub = TestPinnedConnection(.scripted([reply(#"{"chatHost":{"available":true,"chatCount":9}}"#)]))
        try await store.connect(to: scriptedMacClient(using: hub), persistence: RemoteChatDisk())
        await store.refreshRemote(using: { primary })
        #expect(store.supports(command: "remote-chat:create", forHostID: "wire"))
        await store.refreshChatHostHealth(forHostID: "wire")
        #expect(store.chatHostHealth(forHostID: "wire")?.chatCount == 9)
        let sent = try #require(hub.sent.first)
        let end = try #require(sent.range(of: Data("\r\n\r\n".utf8)))
        let body = try JSONDecoder().decode(JSONValue.self, from: sent[end.upperBound...])
        #expect(body["responseMode"] == "result-only" && body["input"]["hostId"] == "wire")

        let channel = TestPinnedConnection(.scripted([
            reply(#"{"chatHost":{"available":true,"chatCount":2}}"#),
            reply(#"{"agents":[],"discoveryPending":true}"#),
            reply(#"{"agents":[{"id":"codex","label":"Codex","available":true}]}"#),
            reply("{\"chat\":\(chatJSON),\"deliveryPending\":true}"),
            scriptedHTTPResponse(body: Data(#"{"result":{"chatId":"abc","version":7,"unchanged":true}}"#.utf8)),
            reply(#"{"chat":{"id":"abc","title":"Updated"}}"#),
            scriptedHTTPResponse(status: 400, body: Data(#"{"error":"rename refused"}"#.utf8)),
            reply("{}")
        ]))
        let peer = scriptedMacClient(using: channel)
        let other = scriptedMacClient(using: TestPinnedConnection(.scripted([])))
        let nodes = try [node("a"), node("b")]
        var discovery = SpaceDiscoverySnapshot()
        discovery.apply(.hostsSnapshot(["a", "b"].map {
            RelayDiscoveredHost(hostID: $0, name: $0, online: true, capabilities: ["core"])
        }, snapshotSeq: 1))
        store.federation.transport.snapshot = { client in
            client === peer ? primary : .init(workspace: primary.workspace, name: "B", version: "1", protocol: 1, capabilities: [])
        }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery) {
            $0.uplinkHostID == "a" ? peer : other
        }
        await store.refreshRemote(using: { throw URLError(.cannotConnectToHost) })
        let deadline = ContinuousClock.now + .seconds(3)
        while store.federatedClientsByHostID.count != 2 {
            guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(store.supports(command: "remote-chat:create", forHostID: "uplink:a"))
        #expect(!store.supports(command: "remote-chat:create", forHostID: "uplink:b"))
        #expect(!store.supports(command: "remote-chat:create", forHostID: "wire"))
        await store.refreshChatHostHealth(forHostID: "uplink:a")
        #expect(store.chatHostHealth(forHostID: "uplink:a")?.chatCount == 2)
        var snapshots: [[String]] = []
        try await store.readRemoteChatModelSnapshots(targetHostID: "uplink:a", refresh: true) { value in
            snapshots.append(value.agents.map(\.id))
        }
        #expect(snapshots == [[], ["codex"]])
        #expect(store.chatHostHealth(forHostID: "uplink:b") == nil)
        #expect(store.chatHostHealth(forHostID: "wire") == nil)
        let (chat, result) = try await store.createRemoteChat(hostID: "uplink:a", input: ["prompt":"Hi","agent":"codex"])
        #expect(chat.hostID == "uplink:a" && chat.id == "chat:abc" && result.deliveryPending == true)
        #expect(store.takeRemoteChatCreation(for: "other") == nil)
        #expect(store.takeRemoteChatCreation(for: chat.id) == result)
        #expect(store.takeRemoteChatCreation(for: chat.id) == nil)
        let poll = try await store.command("remote-chat:snapshot", input: ["chatId":"abc","afterVersion":7],
                                           targetHostID: chat.hostID, as: RemoteChatSnapshotResponse.self)
        #expect(poll.unchanged == true && store.session(chat.id)?.kind == .structuredChat)
        try await store.renameRemoteChat(chat, title: "  Updated  ")
        let renamed = try #require(store.session(chat.id))
        #expect(renamed.displayTitle == "Updated")
        do {
            try await store.renameRemoteChat(renamed, title: "Rejected")
            Issue.record("A rejected rename must throw")
        } catch {
            #expect(store.session(chat.id)?.displayTitle == "Updated")
        }
        try await store.removeRemoteChat(renamed, delete: false)
        #expect(store.session(chat.id) == nil)
        #expect(store.host("uplink:b")?.online == true)
        var refreshes: [Bool] = []
        for request in channel.sent {
            let header = try #require(request.range(of: Data("\r\n\r\n".utf8)))
            let body = try JSONDecoder().decode(JSONValue.self, from: request[header.upperBound...])
            #expect(body["input"]["hostId"].string == "wire")
            if body["command"] == "remote-chat:snapshot" {
                #expect(body["resultOnly"].bool && body["input"]["afterVersion"] == 7)
            } else if body["command"] == "remote-chat:models" {
                refreshes.append(body["input"]["refresh"].bool)
            } else if body["command"] == "remote-chat:create" {
                #expect(body["resultOnly"] == .null)
            } else if body["command"] == "remote-chat:archive" {
                #expect(body["input"]["chatId"] == "abc" && body["input"]["archived"].bool)
            }
        }
        #expect(refreshes == [true, false])
        #expect(channel.sent.count == 8 && hub.sent.count == 1)
    }
}
