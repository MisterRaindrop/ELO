import CryptoKit
import Foundation
import os
import Testing
@testable import MoshiCore

@MainActor private final class FederationDisk: WorkspacePersistence {
    var document: WorkspaceDocument?
    func load(defaultSnapshot: WorkspaceSnapshot) async throws -> WorkspaceDocument? { document }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) async throws { self.document = document }
}

private func node(_ uid: String, name: String? = nil, alwaysOn: Bool = true) throws -> PairedNode {
    let key = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    return try PairedNode(spaceID: "space", host: DeviceRoster.Host(
        hostID: uid, noisePubKey: key.base64EncodedString(), sshUser: "dev", sshLoopbackPort: 22,
        sshHostKeys: [], hostKeyRevision: 1, alwaysOn: alwaysOn, hostname: name))
}

private func discovery(_ nodes: [PairedNode]) -> SpaceDiscoverySnapshot {
    var state = SpaceDiscoverySnapshot()
    state.apply(.hostsSnapshot(nodes.compactMap { node in
        node.uplinkHostID.map { RelayDiscoveredHost(hostID: $0, name: "live-\($0)", online: true, capabilities: ["core"]) }
    }, snapshotSeq: 1))
    return state
}

private func client(_ uid: String) -> MacClient {
    MacClient(credentials: .init(baseURL: URL(string: "https://example.test")!, fingerprint: String(repeating: "a", count: 64),
                                 token: "test", name: uid, deviceID: uid))
}

private func response(_ id: String, caps: [String] = [], raw: String = "tmux:main") -> MacSnapshotResponse {
    var space = WorkspaceSnapshot.empty
    space.hosts = [Host(id: id, name: "reported-\(id)", address: "localhost", username: "dev", port: 22, online: true, isLocal: true)]
    space.sessions = [.init(id: raw, hostID: id, name: "Main", kind: .tmux, directory: "/repo", state: "working", agentType: "codex")]
    return .init(workspace: space, name: id, version: "1.5", protocol: 1, capabilities: caps)
}

private func task(_ id: String, at: Double, session: String?, repo: String? = nil) -> WorkTask {
    WorkTask(id: id, title: "\(id)-\(Int(at))", stageID: "todo", sessionID: session, assistant: "codex",
             updatedAt: Date(timeIntervalSince1970: at), note: "", repo: repo)
}

private func liveInbox(raw: String = "tmux:main", archived: Bool = false) throws -> MobileInboxSnapshot {
    let item: JSONValue = [
        "threadKey": "same", "eventId": "event", "bucket": .string(archived ? "settled" : "inbox"),
        "source": "session", "sessionId": .string(raw), "hostId": "local", "hostName": "本机",
        "title": "Update", "state": "waiting", "priority": 0, "unread": true, "bell": true,
        "archived": .bool(archived), "timestamp": 100, "actions": ["archive"]
    ]
    return try .parse(["items": [item], "badgeCount": .number(archived ? 0 : 1), "updatedAt": "2026-12-31T00:00:00Z"])
}

private func richInbox(archived: Bool = false, unread: Bool = true, ai: Bool = true) -> JSONValue {
    let actions: [InboxActionKind] = [.open, archived ? .unarchive : .archive, unread ? .markRead : .markUnread]
    let item: JSONValue = [
        "threadKey": "same", "eventId": "event", "bucket": .string(archived ? "settled" : "inbox"),
        "source": "session", "sessionId": "tmux:main", "hostId": "local", "title": "Main",
        "summaryTitle": "Review plan", "summaryText": "Checked the API", "summaryProgress": "2/3",
        "summarySource": .string(ai ? "llm" : "rule"), "state": "completed", "priority": 1,
        "timestamp": 100, "unread": .bool(unread), "bell": false, "archived": .bool(archived),
        "actions": .array(actions.map { .string($0.rawValue) })
    ]
    return ["items": [item], "badgeCount": .number(unread && !archived ? 1 : 0),
            "aiSummaryEnabled": .bool(ai), "updatedAt": "2026-12-31T00:00:00Z"]
}

private func commandReply(_ result: JSONValue, workspace: WorkspaceSnapshot) throws -> Data {
    let encoder = JSONEncoder()
    let space = try JSONDecoder().decode(JSONValue.self, from: encoder.encode(workspace))
    return try scriptedHTTPResponse(body: encoder.encode(["result": result, "workspace": space]))
}

private func sentCommands(_ connection: TestPinnedConnection) throws -> [JSONValue] {
    try connection.sent.map { message in
        let split = try #require(message.range(of: Data("\r\n\r\n".utf8)))
        return try JSONDecoder().decode(JSONValue.self, from: message[split.upperBound...])
    }
}

private actor Calls {
    var count: [String: Int] = [:]
    func increment(_ key: String) { count[key, default: 0] += 1 }
    func total(_ key: String) -> Int { count[key, default: 0] }
}

@MainActor struct MultiHostFederationTests {
    private func waitUntil(_ check: () async -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(3)
        while !(await check()) {
            guard ContinuousClock.now < end else { throw URLError(.timedOut) }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    @Test func stableHostsTitlesTaskReconciliationAndScopedInbox() throws {
        let a = try node("a", name: "test-10.13.9.228")
        let b = try node("b")
        let sleeping = try node("laptop", alwaysOn: false)
        var presence = discovery([a, b])
        presence.apply(.hostOffline(.init(hostID: "laptop", name: "MacBook", online: false), snapshotSeq: 2))
        var hub = WorkspaceSnapshot.empty
        hub.hosts = [
            Host(id: "mac", name: "MacBook-Pro.local", address: "local", username: "", port: 22, online: true, isLocal: true),
            Host(id: "hub-a", name: "alias", address: "a", username: "", port: 22, online: true, uplinkHostID: "a"),
            Host(id: "hub-l", name: "Laptop", address: "l", username: "", port: 22, online: true, uplinkHostID: "laptop")
        ]
        hub.sessions = [
            .init(id: "hub-session", hostID: "hub-a", name: "", kind: .tmux, directory: "/repo", remoteSessionID: "main"),
            .init(id: "stale", hostID: "hub-a", name: "", kind: .tmux, directory: "/repo"),
            .init(id: "gone", hostID: "hub-l", name: "", kind: .tmux, directory: "/repo")
        ]
        hub.tasks = [task("serverWins", at: 1, session: "hub-session"), task("cacheWins", at: 5, session: "stale"),
                     task("offline", at: 3, session: "gone")]
        hub.stages = [.init(id: "todo", title: "Old")]
        var cache = FederatedTopologyCache()
        cache.recordHub(hub, name: "Mac", titles: ["hub-session": "Helpful summary"])
        #expect(cache.uplinkHostID(for: "hub-a") == "a")
        var live = response("a").workspace
        live.tasks = [task("serverWins", at: 6, session: "tmux:main"), task("cacheWins", at: 2, session: nil),
                      task("repo", at: 2, session: nil, repo: "org/repo")]
        live.stages = [.init(id: "todo", title: "Today")]
        let first = MacSnapshotResponse(workspace: live, name: "a", version: "1", protocol: 1, capabilities: [])
        let output = FederatedSnapshotBuilder.build(primaryName: "Mac", nodes: [a,b,sleeping], discovery: presence,
            snapshots: ["a": first, "b": response("b")], inboxes: ["a": try liveInbox(), "b": try liveInbox(archived: true)], cache: &cache)
        let space = output.workspace
        #expect(space.hosts.map(\.name) == ["MacBook-Pro.local", "test-10.13.9.228", "live-b", "MacBook"])
        #expect(space.hosts.map(\.online) == [false, true, true, false])
        #expect(space.hosts.first?.alwaysOn == false && space.hosts.last?.alwaysOn == false)
        #expect(space.hosts.dropFirst().allSatisfy { $0.isLocal == false })
        #expect(space.sessions.map(\.hostID) == ["hub-a", "uplink:b"])
        #expect(space.sessions.first?.title == "Helpful summary")
        #expect(space.sessions.first?.id == "hub-session")
        #expect(space.stages.first?.title == "Today")
        #expect(space.tasks.count == 4)
        #expect(space.tasks.filter { $0.hostID == "hub-a" }.allSatisfy { $0.sessionID == "hub-session" })
        #expect(space.tasks.contains { $0.title == "serverWins-6" })
        #expect(space.tasks.contains { $0.title == "cacheWins-5" })
        #expect(space.tasks.contains { $0.id == "offline" && $0.sessionID == nil && $0.hostID == "hub-l" })
        let inbox = try #require(output.inbox)
        #expect(inbox.badgeCount == 1 && inbox.items.count == 2)
        #expect(Set(inbox.items.map(\.id)).count == 2)
        #expect(inbox.items.first?.hostName == "test-10.13.9.228")
        #expect(inbox.items.first?.sessionId == "hub-session")
        #expect(inbox.items.last?.hostId == "uplink:b")
        let restored = try JSONDecoder().decode(FederatedTopologyCache.self, from: JSONEncoder().encode(cache))
        #expect(restored == cache)
    }

    @Test func conversationTitlesSurviveDifferentHubAndCoreIDsAndPreferAuthoritativeUpdates() throws {
        let nodes = try [node("a"), node("b")]
        let native = "AEDF9D5E-3299-4072-8B42-2B3AC2A1D018"
        let key = "claude:\(native)"
        var hub = WorkspaceSnapshot.empty
        hub.hosts = [.init(id: "hub-a", name: "A", address: "a", username: "", port: 22,
                           online: true, isLocal: false, uplinkHostID: "a")]
        var row = TerminalSession(id: "hub-record", hostID: "hub-a", name: "main", kind: .tmux, directory: "/repo",
                                  agentType: " Claude ", agentSessionID: " \(native)\n", title: "Hub title")
        #expect(row.conversationKey == key)
        hub.sessions = [row]
        row.agentType = "Antigravity"
        #expect(row.conversationKey == "antigravity:\(native)")
        row.agentType = " "
        #expect(row.conversationKey == nil)
        row.agentType = "codex"
        row.agentSessionID = "\n"
        #expect(row.conversationKey == nil)

        var cache = FederatedTopologyCache()
        cache.recordHub(hub, name: "Mac")
        #expect(cache.hosts["a"]?.titles["hub-record"] == "Hub title")
        #expect(cache.hosts["a"]?.titlesByConversationKey[key] == "Hub title")
        cache.recordTitles(["hub-record": "Inbox title"], sessions: hub.sessions)
        cache = try JSONDecoder().decode(FederatedTopologyCache.self, from: JSONEncoder().encode(cache))
        #expect(cache.hosts["a"]?.titles["hub-record"] == "Inbox title")
        #expect(cache.hosts["a"]?.titlesByConversationKey[key] == "Inbox title")

        func direct(_ title: String?) -> [TerminalSession] {
            var a = response("a", raw: "direct")
            a.workspace.sessions[0].agentType = "CLAUDE"
            a.workspace.sessions[0].agentSessionID = native
            var b = response("b", raw: "other")
            b.workspace.sessions[0].agentType = "claude"
            b.workspace.sessions[0].agentSessionID = native
            a.workspace.sessions[0].title = title
            return FederatedSnapshotBuilder.build(primaryName: "Mac", nodes: nodes, discovery: discovery(nodes),
                snapshots: ["a": a, "b": b], inboxes: [:], cache: &cache).workspace.sessions
        }
        for fallback in [nil, " ", "Untitled", "claude · \(native)"] {
            let rows = direct(fallback)
            #expect(rows.first?.id == "direct" && rows.first?.title == "Inbox title")
            #expect(rows.last?.title == nil)
        }
        #expect(direct("Remote custom title").first?.title == "Remote custom title")
        #expect(direct(nil).first?.title == "Remote custom title")
        hub.sessions[0].title = nil
        cache.recordHub(hub, name: "Mac")
        #expect(cache.hosts["a"]?.titles["hub-record"] == "Remote custom title")
        hub.sessions[0].title = "Back on Hub"
        cache.recordHub(hub, name: "Mac")
        #expect(direct(nil).first?.title == "Back on Hub")
    }

    @Test func legacyProjectionDecodesWithoutConversationIndex() throws {
        let legacy = """
        {"hosts":{"a":{"canonicalID":"hub-a","name":"A","stages":[],"tasks":[],
        "titles":{"s":"Prior title"},"sessionIDs":{"tmux:main":"s"},"directories":{"s":"/repo"}}},
        "hubStages":[],"otherTasks":[]}
        """
        let cache = try JSONDecoder().decode(FederatedTopologyCache.self, from: Data(legacy.utf8))
        let host = try #require(cache.hosts["a"])
        #expect(host.titlesByConversationKey.isEmpty && host.titles["s"] == "Prior title")
        #expect(host.sessionIDs["tmux:main"] == "s" && host.directories["s"] == "/repo")
        #expect(try JSONDecoder().decode(FederatedTopologyCache.self, from: JSONEncoder().encode(cache)) == cache)
    }

    @Test func federatedInboxKeepsRichMetadataAndUsesOnlineHostFlags() throws {
        let nodes = try [node("a"), node("b")]
        let inboxes: [String: MobileInboxSnapshot] = [
            "a": try .parse(richInbox(ai: false)), "b": try .parse(richInbox(archived: true, unread: false))
        ]
        var cache = FederatedTopologyCache()
        func build(_ snapshots: [String: MacSnapshotResponse]) -> MobileInboxSnapshot? {
            FederatedSnapshotBuilder.build(primaryName: "Mac", nodes: nodes, discovery: discovery(nodes),
                snapshots: snapshots, inboxes: inboxes, cache: &cache).inbox
        }
        #expect(build(["a": response("a")])?.aiSummaryEnabled == false)
        let inbox = try #require(build(["a": response("a"), "b": response("b")]))
        #expect(inbox.aiSummaryEnabled == true && inbox.badgeCount == 1)
        #expect(inbox.items.count == 2 && inbox.items.first?.summarySource == .rule)
        let archived = try #require(inbox.items.last)
        #expect(archived.hostId == "uplink:b" && archived.archived && !archived.unread)
        #expect(archived.summaryTitle == "Review plan" && archived.summaryText == "Checked the API")
        #expect(archived.summaryProgress == "2/3" && archived.summarySource == .llm)
        #expect(archived.actions == [.open, .unarchive, .markUnread])
    }

    @Test func collisionMappingSurvivesLateArrivalAndNoAmbiguousRelink() throws {
        let nodes = try [node("a"), node("b")]
        var cache = FederatedTopologyCache()
        var a = response("a").workspace
        a.sessions.append(.init(id: "other", hostID: "a", name: "other", kind: .tmux, directory: "/repo"))
        a.tasks = [task("ambiguous", at: 5, session: "absent", repo: "/repo")]
        let first = MacSnapshotResponse(workspace: a, name: "a", version: "1", protocol: 1, capabilities: [])
        func build(_ snapshots: [String: MacSnapshotResponse]) -> FederatedSnapshotBuilder.Output {
            FederatedSnapshotBuilder.build(primaryName: nil, nodes: nodes, discovery: discovery(nodes), snapshots: snapshots, inboxes: [:], cache: &cache)
        }
        let original = build(["b": response("b")])
        let both = build(["a": first, "b": response("b")])
        #expect(both.sessionIDs["uplink:b"] == original.sessionIDs["uplink:b"])
        #expect(Set(both.workspace.sessions.map(\.id)).count == 3)
        #expect(both.workspace.tasks.first?.sessionID == nil)
        let remaining = build(["a": first])
        #expect(remaining.sessionIDs["uplink:a"] == both.sessionIDs["uplink:a"])
        #expect(remaining.inbox?.isFallback == true)
    }

    @Test func stallSpillsToNextReadyHostAndPresenceRestoresIt() async throws {
        let nodes = try [node("bad"), node("a"), node("b"), node("ssh"), node("sleep", alwaysOn: false)]
        var presence = discovery(nodes)
        presence.apply(.hostOnline(.init(hostID: "ssh", name: "SSH", online: true, capabilities: ["ssh"]), snapshotSeq: 2))
        presence.apply(.hostOffline(.init(hostID: "sleep", name: "", online: false), snapshotSeq: 3))
        let pool = HostClientPool(maxConcurrentAutoConnect: 1)
        defer { pool.deactivate() }
        pool.transport.snapshot = { client in
            if client.credentials.name == "bad" { throw NoiseIKError.unauthorized }
            return response(client.credentials.name)
        }
        pool.configure(scope: "one", nodes: nodes, discovery: presence) { client($0.name) }
        pool.activate()
        #expect(pool.uplinkClients.count == 1 && pool.uplinkClients["bad"] != nil)
        try await waitUntil { pool.verdict(for: "b") == .connected }
        #expect(pool.verdict(for: "bad") == .credentialRefused)
        #expect(pool.verdict(for: "ssh") == .coreUnavailable)
        #expect(pool.verdict(for: "sleep") == .hostOffline)
        #expect(pool.verdict(for: "a") == .connected)
        pool.transport.snapshot = { response($0.credentials.name) }
        pool.updatePresence(presence, returned: "bad")
        #expect(pool.stalled.isEmpty)
        try await waitUntil { pool.verdict(for: "bad") == .connected }
        pool.networkChanged(offline: true)
        #expect(pool.uplinkClients.isEmpty && pool.verdict(for: "bad") == .phoneOffline)
        pool.networkChanged(offline: false)
        try await waitUntil { pool.verdict(for: "b") == .connected }
        presence.apply(.hostRevoked(hostID: "b", snapshotSeq: 4))
        pool.updatePresence(presence)
        #expect(pool.uplinkClients["b"] == nil)
    }

    @Test func independentDeadlinesPermitPartialWorkspaceAndInbox() async throws {
        let nodes = try [node("slow"), node("slowInbox"), node("ok")]
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        store.federation.transport.deadline = .milliseconds(200)
        store.federation.transport.snapshot = { c in
            if c.credentials.name == "slow" { try await Task.sleep(for: .seconds(8)) }
            return response(c.credentials.name, caps: ["mobile:inbox", "mobile:session-resume"])
        }
        store.federation.transport.inbox = { c in
            if c.credentials.name == "slowInbox" { try await Task.sleep(for: .seconds(8)) }
            return try liveInbox()
        }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) { client($0.name) }
        try await waitUntil { store.federatedInbox?.badgeCount == 1 && store.sessions.count == 2 }
        #expect(store.connectionError == nil)
        #expect(store.federation.stalled.isEmpty)
        #expect(store.capabilities.contains("mobile:session-resume"))
        #expect(store.client(forHostID: "uplink:slow") == nil)
        try await waitUntil { store.federation.stalled["slow"] != nil }
        #expect(store.federatedClientsByHostID.count == 2)
        #expect(store.federatedInbox?.items.count == 2)
        store.federation.transport.snapshot = { response($0.credentials.name) }
        store.federation.networkChanged(offline: false)
        try await waitUntil { store.federatedClientsByHostID.count == 3 }
    }

    @Test func scopedEventsDebounceAndLegacyPoll() async throws {
        let nodes = try [node("stream"), node("legacy")]
        let pool = HostClientPool()
        let calls = Calls()
        let (events, emit) = AsyncThrowingStream.makeStream(of: MacPushEvent.self)
        defer { pool.deactivate(); emit.finish() }
        pool.transport.poll = .milliseconds(110)
        pool.transport.debounce = .milliseconds(20)
        pool.transport.snapshot = { c in
            await calls.increment(c.credentials.name)
            return response(c.credentials.name, caps: ["mobile:inbox", c.credentials.name == "legacy" ? "mobile:events" : "/v1/events"])
        }
        pool.transport.inbox = { c in
            await calls.increment("inbox-" + c.credentials.name)
            return try liveInbox()
        }
        let notFound = TestPinnedConnection(.scripted([scriptedHTTPResponse(status: 404)]))
        pool.transport.events = { c in
            await calls.increment("events-" + c.credentials.name)
            if c.credentials.name == "legacy" {
                return try await scriptedMacClient(using: notFound).openEventStream()
            }
            return events
        }
        pool.configure(scope: "events", nodes: nodes, discovery: discovery(nodes)) { client($0.name) }
        pool.activate()
        try await waitUntil { pool.workers["stream"]?.streaming == true && pool.workers["legacy"]?.unsupported == true }
        for type in ["heartbeat", "workspace.changed", "approvals.changed", "workspace"] {
            emit.yield(.init(type: type, chatId: nil, revision: nil, ts: nil))
        }
        try await waitUntil { await calls.total("inbox-stream") == 2 }
        try await waitUntil { await calls.total("legacy") >= 2 }
        #expect(await calls.total("events-legacy") == 1)
        #expect(notFound.sent.count == 1)
        #expect(await calls.total("stream") == 2)
        #expect(await calls.total("inbox-stream") == 2)
    }

    @Test func hubGraceRejoinsWhileActiveTerminalAndChatKeepTheirClient() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        let mac = client("My Mac")
        let disk = FederationDisk()
        let a = try node("a")
        let direct = client("a")
        try await store.connect(to: mac, persistence: disk)
        defer { store.detach() }
        let generation = store.connectionGeneration
        store.federation.transport.snapshot = { _ in response("a", caps: ["mobile:session-chat"]) }
        store.configureFederation(scope: UUID().uuidString, nodes: [a], discovery: discovery([a])) { _ in direct }
        #expect(!store.isFederated && store.federation.uplinkClients.isEmpty)
        store.beginFederation()
        try await waitUntil { store.sessions.count == 1 }
        let id = try #require(store.sessions.first?.id)
        store.setActiveSession(id)
        let scope = store.conversationScope(id)
        #expect(scope?.pairingKey == direct.pairingCacheKey)
        let hub = response("mac", caps: ["mobile:bot-snapshot", "mobile:events"], raw: "hub")
        await store.refreshRemote(using: { hub })
        #expect(!store.isFederated && store.primaryMacClient === mac)
        #expect(store.snapshot == hub.workspace && store.capabilities == hub.capabilities)
        #expect(store.connectionGeneration == generation)
        #expect(store.client(forSessionID: id) === direct)
        #expect(store.conversationScope(id) == scope)
        #expect(store.supports(command: "mobile:session-chat", forSessionID: id))
        #expect(store.session(id)?.hostID == "uplink:a")
        #expect(store.host("uplink:a")?.name == "live-a")
        #expect(store.client(forHostID: "uplink:a") === direct)
        store.setActiveSession(nil)
        #expect(store.session(id) == nil)
        #expect(store.client(forSessionID: "hub") === mac)
        store.beginFederation()
        #expect(!store.isFederated)
        await store.refreshRemote(using: { throw RelaySessionError.macOffline })
        try await waitUntil { store.isFederated && store.sessions.count == 1 }
        await store.flushPersistence()
        #expect(disk.document?.snapshot == hub.workspace)
        #expect(store.connectionError == nil)
    }

    @Test func hostCommandsTranslateIDsAndNeverReplaceSiblings() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        let hub = client("Mac")
        let nodes = try [node("a"),node("b")]
        let disk = FederationDisk()
        try await store.connect(to: hub, persistence: disk)
        defer { store.detach() }
        var old = response("mac", raw: "hub-record").workspace
        old.hosts.append(.init(id: "cached-a", name: "Old A", address: "localhost", username: "x", port: 22,
                               online: true, isLocal: false, uplinkHostID: "a"))
        old.sessions[0].hostID = "cached-a"
        old.sessions[0].remoteSessionID = "main"
        disk.document = .init(snapshot: old)
        await store.refreshRemote(using: { .init(workspace: old, name: "Mac", version: "1", protocol: 1, capabilities: []) })
        let a = response("a", caps: ["mobile:session-start", "mobile:session-chat", "remote-directory:list",
                                     "mobile:session-chat-send", "mobile:session-approval-decide",
                                     "remote-git:branches", "mobile:session-resume"])
        var after = a.workspace
        after.sessions.append(.init(id: "new", hostID: "a", name: "new", kind: .tmux, directory: "/feature"))
        let encoder = JSONEncoder()
        let body = String(decoding: try encoder.encode(after), as: UTF8.self)
        let replies = [#"{"available":true}"#, #"{"sent":true}"#, #"{"ok":true}"#, #"{"path":"/repo"}"#,
                       #"{"current":"main","branches":[]}"#, #"{"sessionId":"new","hostId":"a","resumed":true}"#,
                       #"{"sessionId":"new","hostId":"a","directory":"/feature","launch":"sent"}"#]
        let channel = TestPinnedConnection(.scripted(replies.map {
            scriptedHTTPResponse(body: Data("{\"result\":\($0),\"workspace\":\(body)}".utf8))
        }))
        let target = scriptedMacClient(using: channel)
        let sibling = client("b")
        store.federation.transport.snapshot = { $0 === target ? a : response("b", caps: ["mobile:session-resume"]) }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) { $0.name == "a" ? target : sibling }
        #expect(store.federation.verdict(for: "a") == .macHubManaged)
        await store.refreshRemote(using: { throw URLError(.cannotConnectToHost) })
        try await waitUntil { store.sessions.count == 2 }
        #expect(store.client(forSessionID: "hub-record") === target)
        #expect(store.client(forHostID: "uplink:b") === sibling)
        #expect(store.supports(command: "mobile:session-resume", forHostID: "uplink:b"))
        #expect(!store.supports(command: "mobile:session-start", forHostID: "uplink:b"))
        let wire = store.wireSession(try #require(store.session("hub-record")))
        #expect(wire.hostID == "a" && wire.id == "tmux:main")
        try await store.command("mobile:session-chat", input: ["hostId": "cached-a", "sessionId": "hub-record"])
        try await store.command("mobile:session-chat-send", input: ["sessionId": "hub-record", "hostId": "cached-a", "text": "hi"])
        try await store.command("mobile:session-approval-decide", input: ["sessionId": "hub-record", "hostId": "cached-a"])
        try await store.command("remote-directory:list", input: ["hostId": "cached-a"])
        try await store.command("remote-git:branches", input: ["hostId": "cached-a", "path": "/repo"])
        let resumed = try await store.resumeDirectSession(hostID: "cached-a", transcriptID: "codex:native-ID", agent: "codex")
        #expect(resumed.hostId == "cached-a" && resumed.sessionId == "new")
        let created = try await store.startSession(hostID: "cached-a", directory: "/repo", agent: "codex",
                                                   createWorktree: true, worktreeTask: "feature", prompt: "hi")
        #expect(created.session.hostID == "cached-a" && created.result.hostId == "cached-a")
        #expect(store.sessions.count == 3 && store.host("uplink:b")?.online == true)
        let sent = try channel.sent.map { message in
            let data = try #require(message.range(of: Data("\r\n\r\n".utf8)))
            return try JSONDecoder().decode(JSONValue.self, from: message[data.upperBound...])
        }
        #expect(sent.count == 7 && sent.allSatisfy { $0["input"]["hostId"].string == "a" })
        #expect(sent.prefix(3).allSatisfy { $0["input"]["sessionId"].string == "tmux:main" })
        #expect(sent.first { $0["command"].string == "mobile:session-resume" }?["input"]["sessionId"].string == "codex:native-ID")
        await #expect(throws: WorkspaceError.invalidSession) {
            try await store.command("mobile:session-chat-send", input: ["hostId": "uplink:b", "sessionId": "hub-record"])
        }
        #expect(sent.last?["input"]["checkout"].string == "worktree")
        #expect(sent.last?["input"]["createWorktree"].bool == true)
        await #expect(throws: WorkspaceError.offlineHost) {
            try await store.command("remote-directory:list", input: ["hostId": "missing"])
        }
    }

    @Test func historicalRowsNeverOpenAPTYAndBoundAgentsUseQualifiedResumeIDs() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        let nodes = try [node("a"), node("b")]
        store.federation.transport.snapshot = { c in
            let uid = c.credentials.name
            var space = response(uid, raw: "codex:history").workspace
            space.sessions[0].remoteSessionID = "codex:history"
            var live = TerminalSession(id: "tmux:main", hostID: uid, name: "Main", kind: .tmux,
                                       directory: "/repo", agentType: "claude")
            live.agentSessionID = "native"
            space.sessions.append(live)
            return .init(workspace: space, name: uid, version: "1", protocol: 1,
                         capabilities: ["mobile:session-resume", "mobile:session-chat"])
        }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) { client($0.name) }
        try await waitUntil { store.sessions.count == 4 }
        for row in store.sessions {
            let historical = row.remoteSessionID == "codex:history"
            #expect(store.isTranscriptOnly(row.id) == historical)
            #expect(store.directTranscriptID(for: row) == (historical ? "codex:history" : "claude:native"))
            #expect(store.client(forSessionID: row.id) === store.client(forHostID: row.hostID))
        }
    }

    @Test func mixedHubAndCoreTimestampFormatsDecodeOverHTTP() async throws {
        let json = """
        {"name":"Core","version":"1","protocol":1,"capabilities":[],"workspace":{
          "hosts":[],"stages":[],"sessions":[],"bots":[],"messages":[],"tasks":[
            {"id":"1","title":"one","stageID":"s","assistant":"","note":"","needsAttention":false,"updatedAt":100},
            {"id":"2","title":"two","stageID":"s","assistant":"","note":"","needsAttention":false,
             "directory":"/repo","sessionIds":["a","b"],"updatedAt":"1970-01-01T00:01:40.000Z"}
          ]}}
        """
        let channel = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(json.utf8))]))
        let tasks = try await scriptedMacClient(using: channel).snapshot().workspace.tasks
        #expect(tasks.first?.updatedAt == tasks.last?.updatedAt)
        #expect(tasks.last?.directory == "/repo" && tasks.last?.sessionIds == ["a","b"])
    }

    @Test func diagnosticsPreserveHubAndClassifyFailureScope() async throws {
        let host = try node("a")
        let pool = HostClientPool()
        defer { pool.deactivate() }
        let hub = client("mac")
        pool.reset(primary: hub)
        pool.transport.snapshot = { response($0.credentials.name, caps: ["mobile:inbox"]) }
        pool.configure(scope: "probe", nodes: [host], discovery: discovery([host])) { client($0.name) }
        let result = try await pool.testConnection(to: host)
        #expect(result.version == "1.5" && result.capabilities == ["mobile:inbox"])
        #expect(pool.uplinkClients.isEmpty && pool.primaryMacClient === hub)
        #expect(!pool.isDirect && pool.verdict(for: "a") == .macHubManaged)
        #expect(HostConnectionVerdict.failure(RelaySessionError.macOffline) == .hostOffline)
        #expect(HostConnectionVerdict.failure(RelaySessionError.relayConnectTimedOut) == .relayUnreachable)
        #expect(HostConnectionVerdict.failure(URLError(.notConnectedToInternet)) == .phoneOffline)
        #expect(HostConnectionVerdict.failure(MacError.http(statusCode: 403, code: nil, message: "")) == .credentialRefused)
        #expect(HostConnectionVerdict.failure(NoiseIKError.coreNotEnabled) == .coreUnavailable)
    }

    @Test func coldTopologyKeepsNewerProjectionAndSurvivesLateRoster() async throws {
        let disk = FederationDisk()
        let suite = "test.elo.federation." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let node = try node("a", name: "server")
        var hub = response("mac", raw: "mac-only").workspace
        hub.hosts.append(.init(id: "known", name: "server", address: "a", username: "", port: 22, online: true,
                               isLocal: false, uplinkHostID: "a"))
        hub.sessions.append(.init(id: "mapped", hostID: "known", name: "Main", kind: .tmux,
                                  directory: "/repo", remoteSessionID: "main"))
        hub.tasks = [task("t", at: 1, session: "mapped")]
        disk.document = .init(snapshot: hub)
        let store = WorkspaceStore(initialSnapshot: .empty)
        try await store.connect(to: client("Mac"), persistence: disk)
        defer { store.detach() }
        store.configureFederation(scope: "scope", nodes: [], discovery: .init(), defaults: defaults) { client($0.name) }
        await store.flushPersistence()
        store.federation.transport.snapshot = { _ in
            var live = response("a").workspace
            live.tasks = [task("t", at: 2, session: "tmux:main")]
            return .init(workspace: live, name: "a", version: "1", protocol: 1, capabilities: [])
        }
        store.configureFederation(scope: "scope", nodes: [node], discovery: discovery([node]), defaults: defaults) { client($0.name) }
        store.beginFederation()
        try await waitUntil { store.sessions.count == 1 }
        #expect(store.session("mapped")?.hostID == "known")
        store.cacheSessionTitles(["mapped": "Cached summary"])
        await store.flushPersistence()
        store.detach()
        try await store.connect(to: client("Mac"), persistence: disk)
        store.federation.transport.snapshot = { _ in response("a") }
        store.configureFederation(scope: "scope", nodes: [node], discovery: .init(), defaults: defaults) { client($0.name) }
        store.beginFederation()
        #expect(store.host("known")?.online == false && store.sessions.isEmpty)
        #expect(store.workTasks.first?.title == "t-2" && store.workTasks.first?.sessionID == nil)
        store.updateFederationPresence(discovery([node]))
        try await waitUntil { store.session("mapped") != nil }
        #expect(store.session("mapped")?.title == "Cached summary")
        #expect(store.workTasks.first?.sessionID == "mapped")
        #expect(disk.document?.snapshot == hub)
    }

    @Test func sameHubRevisionPreservesInflightDirectReceipt() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        try await store.connect(to: client("mac"), persistence: FederationDisk())
        defer { store.detach() }
        let node = try node("a")
        let direct = client("a")
        store.federation.transport.snapshot = { _ in response("a", caps: ["mobile:session-chat-send"]) }
        store.configureFederation(scope: UUID().uuidString, nodes: [node], discovery: discovery([node])) { _ in direct }
        var hub = response("mac", caps: ["mobile:events"], raw: "hub")
        hub.sync = .init(instanceID: "hub", revision: 1)
        await store.refreshRemote(using: { hub })
        await store.refreshRemote(using: { throw RelaySessionError.macOffline })
        try await waitUntil { store.sessions.count == 1 && store.isFederated }
        let session = try #require(store.sessions.first)
        store.setActiveSession(session.id)
        let receipt = try await store.routedCommand("mobile:session-chat-send", input: ["sessionId": .string(session.id)]) { selected, _ in
            #expect(selected === direct)
            await store.refreshRemote(using: { hub })
            return MacCommandResponse(result: ["sent": true], workspace: .empty)
        }
        #expect(receipt.result["sent"].bool && store.snapshot == hub.workspace && !store.isFederated)
        #expect(store.client(forSessionID: session.id) === direct)
        #expect(store.capabilities == ["mobile:events"])
        store.setActiveSession(nil)
        #expect(store.session(session.id) == nil)
    }

    @Test func duplicateInboxReferencesAffectOnlyTheirOwningHost() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        let nodes = try [node("a"), node("b")]
        let body = try JSONEncoder().encode(response("a").workspace)
        let payload = #"{"items":[],"badgeCount":0,"updatedAt":"2026-12-31T00:00:00Z"}"#
        let reply = "{\"result\":\(payload),\"workspace\":\(String(decoding: body, as: UTF8.self))}"
        let channel = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(reply.utf8))]))
        let target = scriptedMacClient(using: channel)
        let sibling = client("b")
        store.federation.transport.snapshot = { client in
            response(client === target ? "a" : "b", caps: ["mobile:inbox", "mobile:inbox-action"])
        }
        store.federation.transport.inbox = { _ in try liveInbox() }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) { $0.name == "a" ? target : sibling }
        try await waitUntil { store.federatedInbox?.badgeCount == 2 }
        let item = try #require(store.federatedInbox?.items.first { $0.hostId == "uplink:a" })
        let after = try await store.performInboxAction(.archive, event: item.event)
        #expect(after.items.count == 1 && after.items.first?.hostId == "uplink:b" && after.badgeCount == 1)
        let sent = try #require(channel.sent.first)
        let split = try #require(sent.range(of: Data("\r\n\r\n".utf8)))
        let json = try JSONDecoder().decode(JSONValue.self, from: sent[split.upperBound...])
        #expect(json["input"]["threadKey"].string == "same" && json["input"]["hostId"].string == "a")
        await #expect(throws: MacError.invalidResponse) { try await store.performInboxAction(.archive, event: item.event) }
        #expect(channel.sent.count == 1)
    }

    @Test func inboxMutationsUseOnlyTheOwningCoreAndReconcileItsFullReply() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        let nodes = try [node("a"), node("b")]
        let steps: [(InboxActionKind, Bool, Bool)] = [
            (.archive, true, true), (.unarchive, false, true), (.markRead, false, false), (.markUnread, false, true)
        ]
        let ownerChannel = TestPinnedConnection(.scripted(try steps.map { _, archived, unread in
            try commandReply(richInbox(archived: archived, unread: unread), workspace: response("b").workspace)
        }))
        let otherChannel = TestPinnedConnection(.failed)
        let owner = scriptedMacClient(using: ownerChannel)
        let other = scriptedMacClient(using: otherChannel)
        store.federation.transport.snapshot = {
            response($0 === owner ? "b" : "a", caps: ["mobile:inbox", "mobile:inbox-action"])
        }
        store.federation.transport.inbox = { _ in try .parse(richInbox()) }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) {
            $0.name == "b" ? owner : other
        }
        try await waitUntil { store.federatedInbox?.badgeCount == 2 }
        let initial = try await store.mobileInbox()
        let sibling = try #require(initial.items.first { $0.hostId == "uplink:a" })
        let target = try #require(initial.items.first { $0.hostId == "uplink:b" })
        for (action, archived, unread) in steps {
            let next = try await store.performInboxAction(action, event: target.event)
            #expect(next == store.federatedInbox)
            #expect(next.items.contains(sibling) && next.aiSummaryEnabled == true)
            let changed = try #require(next.items.first { $0.event == target.event })
            #expect(changed.unread == unread && changed.archived == archived)
            #expect(changed.summaryText == target.summaryText && changed.summaryProgress == target.summaryProgress)
            #expect(changed.actions.contains(archived ? .unarchive : .archive))
            #expect(changed.actions.contains(unread ? .markRead : .markUnread))
            #expect(next.badgeCount == (unread && !archived ? 2 : 1))
        }
        let sent = try sentCommands(ownerChannel)
        #expect(sent.map { $0["input"]["action"].string } == steps.map { Optional($0.0.rawValue) })
        #expect(sent.allSatisfy { $0["command"].string == "mobile:inbox-action" && $0["input"]["hostId"].string == "b"
            && $0["input"]["threadKey"].string == "same" && $0["input"]["eventId"].string == "event" })
        #expect(otherChannel.sent.isEmpty)
    }

    @Test func delayedInboxPollCannotUndoADirectActionReceipt() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        let nodes = try [node("a")]
        let connection = TestPinnedConnection(.scripted([
            try commandReply(richInbox(unread: false), workspace: response("a").workspace)
        ]))
        store.federation.transport.snapshot = { _ in response("a", caps: ["mobile:inbox", "mobile:inbox-action"]) }
        store.federation.transport.inbox = { _ in try .parse(richInbox()) }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) { _ in
            scriptedMacClient(using: connection)
        }
        let (stream, poll) = AsyncStream.makeStream(of: MobileInboxSnapshot.self)
        defer { poll.finish(); store.detach() }
        try await waitUntil { store.federatedInbox?.badgeCount == 1 }
        let event = try #require(store.federatedInbox?.items.first?.event)
        let calls = Calls()
        store.federation.transport.inbox = { _ in
            await calls.increment("poll")
            for await value in stream { return value }
            throw CancellationError()
        }
        store.refreshFederatedHost("a")
        try await waitUntil { await calls.total("poll") == 1 }
        _ = try await store.performInboxAction(.markRead, event: event)
        poll.yield(try .parse(richInbox()))
        await store.federation.workers["a"]?.refresh?.value
        #expect(store.federatedInbox?.items.first?.unread == false)
        #expect(store.federatedInbox?.badgeCount == 0)
    }

    @Test func cancelledDirectActionsRollBackOptimisticChanges() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        let nodes = try [node("a")]
        let channel = TestPinnedConnection(.stallAfterReady)
        let target = scriptedMacClient(using: channel)
        store.federation.transport.snapshot = { _ in
            response("a", caps: ["mobile:inbox", "mobile:inbox-action", "mobile:session-title-set"])
        }
        store.federation.transport.inbox = { _ in try .parse(richInbox()) }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) { _ in target }
        try await waitUntil { store.federatedInbox?.badgeCount == 1 }
        let before = try #require(store.federatedInbox)
        let item = try #require(before.items.first)
        let read = Task { try await store.performInboxAction(.markRead, event: item.event) }
        try await waitUntil { !channel.sent.isEmpty }
        #expect(store.federatedInbox?.items.first?.unread == false && store.federatedInbox?.badgeCount == 0)
        read.cancel()
        await #expect(throws: (any Error).self) { try await read.value }
        #expect(store.federatedInbox == before)

        let rename = Task { try await store.setSessionTitle(sessionID: "tmux:main", hostID: nil, title: "Pending") }
        try await waitUntil { store.session("tmux:main")?.title == "Pending" }
        rename.cancel()
        await #expect(throws: (any Error).self) { try await rename.value }
        #expect(store.session("tmux:main")?.title == nil)
    }

    @Test func renameTranslatesTheHubIDAndClearsBothTitleIndexesOnTheOwningCore() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        let nodes = try [node("a"), node("b")]
        let scope = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: scope))
        defer { defaults.removePersistentDomain(forName: scope) }
        try await store.connect(to: client("Mac"), persistence: FederationDisk())
        var hub = response("mac", raw: "hub-record")
        hub.workspace.hosts.append(.init(id: "hub-a", name: "A", address: "a", username: "", port: 22, online: true,
                                        isLocal: false, uplinkHostID: "a"))
        hub.workspace.sessions[0].hostID = "hub-a"
        hub.workspace.sessions[0].remoteSessionID = "main"
        hub.workspace.sessions[0].agentSessionID = "native"
        hub.workspace.sessions[0].title = "Before"
        await store.refreshRemote(using: { hub })

        var core = response("a", caps: ["mobile:session-title-set"])
        core.workspace.sessions[0].agentSessionID = "native"
        let live = core
        let channel = TestPinnedConnection(.scripted([
            try commandReply(["title": "Updated"], workspace: live.workspace),
            try commandReply(["title": nil], workspace: live.workspace)
        ]))
        let owner = scriptedMacClient(using: channel)
        let otherChannel = TestPinnedConnection(.failed)
        let other = scriptedMacClient(using: otherChannel)
        store.federation.transport.snapshot = { $0 === owner ? live : response("b") }
        store.configureFederation(scope: scope, nodes: nodes, discovery: discovery(nodes), defaults: defaults) {
            $0.name == "a" ? owner : other
        }
        await store.refreshRemote(using: { throw RelaySessionError.macOffline })
        try await waitUntil { store.isFederated && store.sessions.count == 2 }
        let sibling = try #require(store.sessions.first { $0.hostID == "uplink:b" })
        #expect(store.session("hub-record")?.title == "Before")
        await #expect(throws: WorkspaceError.invalidSession) {
            try await store.setSessionTitle(sessionID: "hub-record", hostID: sibling.hostID, title: "Wrong host")
        }
        await #expect(throws: MacError.self) {
            try await store.setSessionTitle(sessionID: sibling.id, hostID: nil, title: "Unsupported")
        }
        func saved() throws -> FederatedTopologyCache.Projection {
            let data = try #require(defaults.data(forKey: "elo.hostTopology.v1." + scope))
            let cache = try JSONDecoder().decode(FederatedTopologyCache.self, from: data)
            return try #require(cache.hosts["a"])
        }
        let title = try await store.setSessionTitle(sessionID: "hub-record", hostID: "hub-a", title: "  Updated \n")
        store.federation.onUpdate?()
        #expect(title == "Updated" && store.session("hub-record")?.title == title)
        await store.flushPersistence()
        let renamed = try saved()
        #expect(renamed.titles["hub-record"] == title && renamed.titlesByConversationKey["codex:native"] == title)

        let cleared = try await store.setSessionTitle(sessionID: "hub-record", hostID: nil, title: " \n ")
        store.federation.onUpdate?()
        #expect(cleared == nil && store.session("hub-record")?.title == nil)
        await store.flushPersistence()
        let reset = try saved()
        #expect(reset.titles["hub-record"] == nil && reset.titlesByConversationKey["codex:native"] == nil)
        let sent = try sentCommands(channel)
        #expect(sent.count == 2 && sent.allSatisfy { $0["command"].string == "mobile:session-title-set"
            && $0["input"]["sessionId"].string == "tmux:main" })
        #expect(sent.first?["input"]["title"].string == "Updated" && sent.last?["input"]["title"] == .null)
        #expect(otherChannel.sent.isEmpty && store.session(sibling.id) == sibling)
    }

    @Test func hubRenameKeepsTheHubRecordIDAndAcceptsTheResolvedTitle() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        let hub = response("mac", caps: ["mobile:session-title-set"], raw: "hub-record")
        let channel = TestPinnedConnection(.scripted([
            try commandReply(["title": "Final"], workspace: hub.workspace)
        ]))
        let disk = FederationDisk()
        try await store.connect(to: scriptedMacClient(using: channel), persistence: disk)
        await store.refreshRemote(using: { hub })
        let title = try await store.setSessionTitle(sessionID: "hub-record", hostID: nil, title: " Requested ")
        #expect(title == "Final" && store.session("hub-record")?.title == "Final")
        await store.flushPersistence()
        #expect(disk.document?.snapshot.sessions.first?.title == "Final")
        let sent = try #require(sentCommands(channel).first)
        #expect(sent["input"]["sessionId"].string == "hub-record" && sent["input"]["title"].string == "Requested")
    }

    @Test func clearingAfterFailoverDoesNotResurrectATaskReferencedHubAlias() async throws {
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        try await store.connect(to: client("Mac"), persistence: FederationDisk())
        let nodes = try [node("a")]
        var hub = response("mac", raw: "hub-record")
        hub.workspace.hosts.append(.init(id: "hub-a", name: "A", address: "a", username: "", port: 22, online: true,
                                        isLocal: false, uplinkHostID: "a"))
        hub.workspace.sessions[0].hostID = "hub-a"
        hub.workspace.sessions[0].agentSessionID = "native"
        hub.workspace.sessions[0].title = "Old custom title"
        hub.workspace.tasks = [task("task", at: 1, session: "hub-record")]
        await store.refreshRemote(using: { hub })
        var core = response("a", caps: ["mobile:session-title-set"])
        core.workspace.sessions[0].agentSessionID = "native"
        let direct = core
        let connection = TestPinnedConnection(.scripted([try commandReply(["title": nil], workspace: direct.workspace)]))
        store.federation.transport.snapshot = { _ in direct }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery(nodes)) { _ in
            scriptedMacClient(using: connection)
        }
        await store.refreshRemote(using: { throw RelaySessionError.macOffline })
        try await waitUntil { store.session("tmux:main")?.title == "Old custom title" }
        await store.flushPersistence()
        try await store.setSessionTitle(sessionID: "tmux:main", hostID: nil, title: nil)
        hub.workspace.sessions[0].title = nil
        await store.refreshRemote(using: { hub })
        await store.refreshRemote(using: { throw RelaySessionError.macOffline })
        try await waitUntil { store.isFederated && store.session("tmux:main") != nil }
        #expect(store.session("tmux:main")?.title == nil)
    }

    @Test func terminalLifecycleKeepsTheSameWireTargetAcrossHubRecovery() async throws {
        let replies = [
            (#"{"connectionId":"pty-b","transport":"tmux"}"#, "application/json"),
            ("", "application/octet-stream"),
            (#"{"cursor":7,"data":"hello"}"#, "application/json"),
            (#"{"ok":true}"#, "application/json"),
            (#"{"ok":true}"#, "application/json"),
            (#"{"ok":true}"#, "application/json")
        ]
        let connections = replies.map { body, type in
            TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(body.utf8),
                headers: "Connection: close\r\nContent-Type: \(type)\r\n")]))
        }
        let remaining = OSAllocatedUnfairLock(initialState: connections)
        let target = phase2Client(using: { _, _, _ in
            remaining.withLock { $0.isEmpty ? TestPinnedConnection(.failed) : $0.removeFirst() }
        })
        let nodes = try [node("a"), node("b")]
        let store = WorkspaceStore(initialSnapshot: .empty)
        try await store.connect(to: client("Mac"), persistence: FederationDisk())
        defer { store.detach() }
        store.federation.transport.snapshot = { response($0 === target ? "b" : "a", caps: ["mobile:terminal-stream"]) }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery([nodes[0]])) {
            $0.name == "b" ? target : client("a")
        }
        store.beginFederation()
        try await waitUntil { store.sessions.count == 1 }
        store.updateFederationPresence(discovery(nodes))
        try await waitUntil { store.sessions.count == 2 }
        let b = try #require(store.sessions.first { $0.hostID == "uplink:b" })
        #expect(b.id != "tmux:main")
        store.setActiveSession(b.id)
        let routed = try #require(store.client(forSessionID: b.id))
        let wire = store.wireSession(b)
        let opened = try await routed.openTerminal(hostID: wire.hostID, sessionID: wire.id, columns: 80, rows: 24)
        _ = try await routed.openTerminalStream(opened.connectionId, cursor: 0)
        await store.refreshRemote(using: { response("mac", raw: "mac-only") })
        let retained = try #require(store.client(forSessionID: b.id))
        #expect(retained === target && routed === target && !store.isFederated)
        let poll = try await retained.pollTerminal(opened.connectionId, cursor: 0)
        #expect(poll.data == "hello")
        try await retained.writeTerminal(opened.connectionId, data: "ok")
        try await retained.resizeTerminal(opened.connectionId, columns: 91, rows: 25)
        await retained.closeTerminal(opened.connectionId)
        let requests = try connections.map { try #require($0.sent.first) }
        let paths = requests.map { String(decoding: $0, as: UTF8.self).split(separator: " ").dropFirst().first ?? "" }
        #expect(paths.map { String($0.prefix { $0 != "?" }) } ==
                ["open","stream","poll","write","resize","close"].map { "/v1/terminal/" + $0 })
        #expect(paths[1].contains("connectionID=pty-b"))
        for (offset, data) in requests.enumerated() where offset != 1 {
            let split = try #require(data.range(of: Data("\r\n\r\n".utf8)))
            let body = try JSONDecoder().decode(JSONValue.self, from: data[split.upperBound...])
            if offset == 0 { #expect(body["hostID"].string == "b" && body["sessionID"].string == "tmux:main") }
            else { #expect(body["connectionID"].string == "pty-b") }
        }
    }
}
