import Foundation
import Testing
@testable import MoshiCore

@MainActor struct MobileIssueTrackersTests {
    private static let sources = "mobile:tracker-sources"
    private static let items = "mobile:tracker-items"
    private static let launch = "mobile:issue-thread-launch"

    @Test func sourcesDecodeAllProvidersAndSendOptionalRepoContext() async throws {
        let configured: JSONValue = [
            "detectedProvider": "gitlab",
            "sources": [
                ["provider": "github", "label": "GitHub", "configured": true, "detail": "org/repo"],
                ["provider": "gitlab", "label": "GitLab", "configured": true, "detail": "group/project"],
                ["provider": "linear", "label": "Linear", "configured": false, "reason": "Missing API key"],
                ["provider": "jira", "label": "Jira", "configured": false],
            ],
        ]
        let bridge = try MobileBridgeFixture(capabilities: [Self.sources], replies: [["sources": []], configured])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.fetchTrackerSources() == TrackerSourcesResponse(sources: []))
        let result = try await store.fetchTrackerSources(hostID: "remote", repoPath: "/code/my repo")
        #expect(result.detectedProvider == .gitlab)
        #expect(result.sources.map(\.provider) == TrackerProvider.allCases)
        #expect(result.sources.map(\.id) == ["github", "gitlab", "linear", "jira"])
        #expect(TrackerProvider.allCases.map(\.id) == result.sources.map(\.id))
        #expect(TrackerProvider.allCases.map(\.displayName) == ["GitHub", "GitLab", "Linear", "Jira"])
        #expect(result.sources.map(\.label) == ["GitHub", "GitLab", "Linear", "Jira"])
        #expect(result.sources.map(\.configured) == [true, true, false, false])
        #expect(result.sources.map(\.detail) == ["org/repo", "group/project", nil, nil])
        #expect(result.sources.map(\.reason) == [nil, nil, "Missing API key", nil])

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == [Self.sources, Self.sources])
        #expect(requests.map { $0["input"] } == [[:], ["hostId": "remote", "repoPath": "/code/my repo"]])
    }

    @Test(arguments: TrackerProvider.allCases)
    func fetchItemsPreservesProviderIdentifiersAndSendsFilters(_ provider: TrackerProvider) async throws {
        let item = exampleItem(for: provider)
        let itemJSON = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(item))
        let replies: [JSONValue] = [
            ["provider": .string(provider.rawValue), "items": []],
            ["provider": .string(provider.rawValue), "sourceLabel": "Example project", "items": [itemJSON]],
        ]
        let bridge = try MobileBridgeFixture(capabilities: [Self.items], replies: replies)
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.fetchTrackerItems(provider: provider) == TrackerItemsResponse(provider: provider, items: []))
        let result = try await store.fetchTrackerItems(
            provider: provider, hostID: "remote", repoPath: "/code/my repo",
            kind: try #require(TrackerItemFilter(rawValue: item.kind.rawValue)),
            state: .all, query: item.identifier, limit: 7
        )
        #expect(result == TrackerItemsResponse(provider: provider, sourceLabel: "Example project", items: [item]))

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == [Self.items, Self.items])
        #expect(requests.map { $0["input"] } == [
            ["provider": .string(provider.rawValue), "kind": "all", "state": "open", "limit": 30],
            ["provider": .string(provider.rawValue), "hostId": "remote", "repoPath": "/code/my repo",
             "kind": .string(item.kind.rawValue), "state": "all", "query": .string(item.identifier), "limit": 7],
        ])
    }

    @Test func missingAndNullOptionalFieldsDecodeWithDefaults() throws {
        let linear = """
            {"id":"linear-1","provider":"linear","kind":"issue","identifier":"ENG-104","title":"Linear issue","state":"open"}
            """
        let jira = """
            {"id":"jira-1","provider":"jira","kind":"issue","identifier":"PROJ-22","title":"Jira issue","state":"open",
             "number":null,"body":null,"author":null,"labels":null,"branch":null,"url":null,"updatedAt":null,
             "commentCount":null,"comments":null}
            """
        let decoder = JSONDecoder()
        #expect(try decoder.decode(TrackerItem.self, from: Data(linear.utf8)) == TrackerItem(
            id: "linear-1", provider: .linear, kind: .issue, identifier: "ENG-104", title: "Linear issue"
        ))
        #expect(try decoder.decode(TrackerItem.self, from: Data(jira.utf8)) == TrackerItem(
            id: "jira-1", provider: .jira, kind: .issue, identifier: "PROJ-22", title: "Jira issue"
        ))
    }

    @Test func itemDecodesFullWirePayloadWithIndependentCommentCount() throws {
        let json = """
            {"id":"gitlab:mr:82","provider":"gitlab","kind":"mr","identifier":"!82","number":82,
             "title":"Repair startup","body":"Steps to reproduce","state":"merged","author":"alice",
             "labels":["bug","macOS"],"branch":"fix/startup","url":"https://gitlab.example/merge_requests/82",
             "updatedAt":"2026-12-12T08:00:00Z","commentCount":5,
             "comments":[{"author":"alice","body":"01234567890123456789012345678901 suffix","createdAt":"2026-12-12"},
                         {"body":"Verified"}]}
            """
        let expected = TrackerItem(
            id: "gitlab:mr:82", provider: .gitlab, kind: .mr, identifier: "!82", number: 82, title: "Repair startup",
            body: "Steps to reproduce", state: "merged", author: "alice", labels: ["bug", "macOS"], branch: "fix/startup",
            url: "https://gitlab.example/merge_requests/82", updatedAt: "2026-12-12T08:00:00Z", commentCount: 5,
            comments: [
                .init(author: "alice", body: "01234567890123456789012345678901 suffix", createdAt: "2026-12-12"),
                .init(body: "Verified"),
            ]
        )
        let decoded = try JSONDecoder().decode(TrackerItem.self, from: Data(json.utf8))
        #expect(decoded == expected)
        #expect(decoded.comments.map(\.id) == ["alice-2026-12-12-01234567890123456789012345678901", "--Verified"])
        let encoded = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(decoded))
        #expect(try encoded == JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
    }

    @Test(arguments: TrackerProvider.allCases)
    func launchSendsTrackerIdentityAndDecodesReceipt(_ provider: TrackerProvider) async throws {
        let item = exampleItem(for: provider)
        let reply: JSONValue = ["sessionId": "new-1", "hostId": "remote", "directory": "/code/repo",
                                "worktreeCreated": false, "branch": "", "prompt": "Review the item"]
        let bridge = try MobileBridgeFixture(capabilities: [Self.items, Self.launch], replies: [reply])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let result = try await store.launchTrackerThread(hostID: "remote", repoPath: "/code/repo", item: item, createWorktree: false)
        #expect(result == TrackerThreadLaunchResult(
            sessionId: "new-1", hostId: "remote", directory: "/code/repo", branch: "",
            worktreeCreated: false, prompt: "Review the item"
        ))

        var expected: [String: JSONValue] = [
            "hostId": "remote", "directory": "/code/repo", "provider": .string(provider.rawValue),
            "kind": .string(item.kind.rawValue), "identifier": .string(item.identifier),
            "title": "Repair startup", "createWorktree": false,
        ]
        if let number = item.number { expected["number"] = .number(Double(number)) }
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == [Self.launch])
        #expect(requests.map { $0["input"] } == [.object(expected)])
    }

    @Test func launchDefaultsToWorktreeAndIncludesCommentContext() async throws {
        let item = TrackerItem(
            id: "gitlab:mr:82", provider: .gitlab, kind: .mr, identifier: "!82", number: 82, title: "Repair startup",
            body: "Steps\nto reproduce", branch: "fix/startup", url: "https://gitlab.example/merge_requests/82",
            comments: [.init(author: "alice", body: "Confirmed", createdAt: "2026-12-12"), .init(body: "Verified")]
        )
        let reply: JSONValue = ["sessionId": "new-1", "hostId": "remote", "directory": "/code/worktree",
                                "branch": "fix/startup", "worktreeCreated": true, "prompt": "Review the MR",
                                "launchError": "First message could not be sent"]
        let bridge = try MobileBridgeFixture(capabilities: [Self.items, Self.launch], replies: [reply])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let result = try await store.launchTrackerThread(hostID: "remote", repoPath: "/code/repo", item: item, agent: "codex")
        #expect(result == TrackerThreadLaunchResult(
            sessionId: "new-1", hostId: "remote", directory: "/code/worktree", branch: "fix/startup",
            worktreeCreated: true, prompt: "Review the MR", launchError: "First message could not be sent"
        ))
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == [Self.launch])
        #expect(requests.map { $0["input"] } == [[
            "hostId": "remote", "directory": "/code/repo", "provider": "gitlab", "kind": "mr",
            "identifier": "!82", "number": 82, "title": "Repair startup", "createWorktree": true,
            "body": "Steps\nto reproduce", "branch": "fix/startup", "url": "https://gitlab.example/merge_requests/82",
            "agentType": "codex", "comments": [["author": "alice", "body": "Confirmed", "createdAt": "2026-12-12"], ["body": "Verified"]],
        ]])
    }

    @Test func missingCapabilitiesReturnUpgradeErrorsBeforeSendingCommands() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        await #expect(throws: MacError.server("请更新 Mac 端 ELO 以查看跟踪来源。")) {
            try await store.fetchTrackerSources()
        }
        await #expect(throws: MacError.server("请更新 Mac 端 ELO 以查看跟踪事项。")) {
            try await store.fetchTrackerItems(provider: .github)
        }
        await #expect(throws: MacError.server("请更新 Mac 端 ELO 以从跟踪事项启动会话。")) {
            try await store.launchTrackerThread(hostID: "remote", repoPath: "/code/repo", item: exampleItem(for: .linear))
        }
        #expect(try bridge.commandRequests().isEmpty)
    }

    @Test func legacyLaunchCapabilityReturnsUpgradeErrorBeforeCreatingSession() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [Self.launch], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        await #expect(throws: MacError.server("请更新 Mac 端 ELO 以从跟踪事项启动会话。")) {
            try await store.launchTrackerThread(hostID: "remote", repoPath: "/code/repo", item: exampleItem(for: .github))
        }
        #expect(try bridge.commandRequests().isEmpty)
    }

    @Test(arguments: ["mobile:tracker-sources", "mobile:tracker-items", "mobile:issue-thread-launch"])
    func onlyTrackerReadsRetryAfterFreshConnectionReset(_ command: String) async throws {
        let body = #"{"result":{},"workspace":{"hosts":[],"stages":[],"tasks":[],"sessions":[],"bots":[],"messages":[]}}"#
        let reset = TestPinnedConnection(.resetAfterRequest)
        let next = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(body.utf8))]))
        let url = try #require(URL(string: "https://127.0.0.1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "token", name: "Mac", deviceID: "test")
        let client = MacClient(credentials: credentials, transport: PinnedHTTPTransport(
            origin: url, fingerprint: pin, pool: PinnedConnectionPool(),
            makeConnection: { _, _, _ in reset.sent.isEmpty ? reset : next }
        ))

        if command == Self.launch {
            await #expect(throws: MacTransportError.self) { try await client.command(command, requestID: "same-request") }
            #expect(next.sent.isEmpty)
        } else {
            _ = try await client.command(command, requestID: "same-request")
            #expect(next.sent.count == 1)
            #expect(reset.sent.first == next.sent.first)
        }
        #expect(reset.sent.count == 1)
    }

    private func exampleItem(for provider: TrackerProvider) -> TrackerItem {
        let (kind, identifier, number): (TrackerItemKind, String, Int?) = switch provider {
        case .github: (.pr, "#42", 42)
        case .gitlab: (.mr, "!82", 82)
        case .linear: (.issue, "ENG-104", nil)
        case .jira: (.issue, "PROJ-22", nil)
        }
        return TrackerItem(
            id: "\(provider.rawValue):\(identifier)", provider: provider, kind: kind, identifier: identifier,
            number: number, title: "Repair startup"
        )
    }
}
