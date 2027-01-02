import Testing
@testable import MoshiCore

@MainActor struct RemoteActionsTests {
    private let daemon: JSONValue = [
        "id": "saved", "hostID": "mac", "name": "keeper", "kind": "tmux",
        "directory": "/project", "remoteSessionID": "d123",
    ]
    private let other: JSONValue = [
        "id": "other", "hostID": "mac", "name": "keeper", "kind": "tmux",
        "directory": "/project", "remoteSessionID": "d456",
    ]

    @Test func openSessionUsesCreatedKeeperAndIdEvenWithAnotherNewSessionOfTheSameName() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [
            ["name": "keeper", "backend": "moshi", "terminalId": "d123"],
            ["createdSessionId": "saved"],
        ], sessions: [other, daemon])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let session = try await store.openSession(
            hostID: "mac", name: "requested", directory: "/project", kind: .tmux, backend: "tmux", target: "old"
        )
        #expect(session.id == "saved")
        #expect(session.remoteSessionID == "d123")
        #expect(bridge.snapshotRequestCount == 1)
        let requests = try bridge.commandRequests()
        try #require(requests.map { $0["command"].string } == ["tmux:create", "session:create"])
        #expect(requests[1]["input"] == [
            "hostId": "mac", "kind": "moshi", "name": "keeper", "tmuxTarget": "d123", "cwd": "/project",
        ])
    }

    @Test(arguments: [true, false])
    func openSessionRefreshesOnceForMissingCreatedIdWithoutSelectingAnotherSession(sessionAppears: Bool) async throws {
        // Even an exact legacy target is not the session identified by this receipt.
        let wrongID: JSONValue = [
            "id": "different", "hostID": "mac", "name": "keeper", "kind": "tmux",
            "directory": "/project", "remoteSessionID": "d123",
        ]
        let bridge = try MobileBridgeFixture(
            capabilities: [], replies: [["name": "keeper", "backend": "moshi", "terminalId": "d123"], ["createdSessionId": "saved"]],
            sessions: [other], refreshedSessions: [other, sessionAppears ? daemon : wrongID]
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        if sessionAppears {
            let session = try await store.openSession(hostID: "mac", name: "keeper", directory: "", kind: .tmux)
            #expect(session.id == "saved")
        } else {
            await #expect(throws: WorkspaceError.missingSession) {
                try await store.openSession(hostID: "mac", name: "keeper", directory: "", kind: .tmux)
            }
        }
        #expect(bridge.snapshotRequestCount == 2)
        #expect(try bridge.commandRequests().map { $0["command"].string } == ["tmux:create", "session:create"])
    }

    @Test(arguments: [true, false])
    func legacyDaemonRequiresExactTerminalIdDespiteStaleAndConcurrentSessions(hasTarget: Bool) async throws {
        let stale: JSONValue = [
            "id": "stale", "hostID": "mac", "name": "keeper", "kind": "tmux",
            "directory": "/project", "remoteSessionID": "keeper",
        ]
        let bridge = try MobileBridgeFixture(
            capabilities: [], replies: [["name": "keeper", "backend": "moshi", "terminalId": "d123"], [:]],
            initialSessions: [stale], sessions: hasTarget ? [stale, other, daemon] : [stale, other]
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        if hasTarget {
            let session = try await store.openSession(hostID: "mac", name: "keeper", directory: "", kind: .tmux)
            #expect(session.id == "saved")
        } else {
            await #expect(throws: WorkspaceError.missingSession) {
                try await store.openSession(hostID: "mac", name: "keeper", directory: "", kind: .tmux)
            }
        }
        #expect(bridge.snapshotRequestCount == 1)
    }

    @Test func openExistingDaemonSessionMatchesTheTerminalIdWithoutCreatingAnotherKeeper() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [[:]], initialSessions: [daemon], sessions: [daemon])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let session = try await store.openSession(
            hostID: "mac", name: "alias", directory: "", kind: .tmux, existing: true, backend: "moshi", target: "d123"
        )
        #expect(session.id == "saved")
        let requests = try bridge.commandRequests()
        try #require(requests.map { $0["command"].string } == ["session:create"])
        #expect(requests[0]["input"] == ["hostId": "mac", "name": "alias", "kind": "moshi", "tmuxTarget": "d123"])
    }

    @Test func openSessionPreservesLegacyTmuxWhenTheKeeperOnlyReturnsAName() async throws {
        let tmux: JSONValue = ["id": "legacy", "hostID": "mac", "name": "named", "kind": "tmux", "directory": "~"]
        let old: JSONValue = ["id": "old", "hostID": "mac", "name": "named", "kind": "tmux", "directory": "~"]
        let bridge = try MobileBridgeFixture(
            capabilities: [], replies: [["name": "named"], ["createdSessionId": ""]],
            initialSessions: [old], sessions: [other, old, tmux]
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let session = try await store.openSession(hostID: "mac", name: "requested", directory: "", kind: .tmux)
        #expect(session.id == "legacy")
        let request = try #require(bridge.commandRequests().last)
        #expect(request["input"] == ["hostId": "mac", "name": "named", "kind": "tmux", "tmuxTarget": "named"])
    }

    @Test func legacyTmuxPrefersAnExistingExactTargetOverANewNameMatch() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [[:]], initialSessions: [daemon], sessions: [other, daemon])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let session = try await store.openSession(
            hostID: "mac", name: "keeper", directory: "", kind: .tmux, existing: true, target: "d123"
        )
        #expect(session.id == "saved")
    }

    @Test func legacyShellRejectsAnExistingSameNameSession() async throws {
        let old: JSONValue = ["id": "old", "hostID": "mac", "name": "shell", "kind": "shell", "directory": "~"]
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [[:]], initialSessions: [old], sessions: [old, other])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        await #expect(throws: WorkspaceError.missingSession) {
            try await store.openSession(hostID: "mac", name: "shell", directory: "", kind: .shell)
        }
    }

    @Test func startSessionOmitsEmptyNameAndWorktreeOptionsForCurrentCheckout() async throws {
        let bridge = try MobileBridgeFixture(
            capabilities: ["mobile:session-start"], replies: [["sessionId": "saved"]], sessions: [daemon]
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        try await store.startSession(
            hostID: "mac", directory: "/project", name: "", agent: "codex", createWorktree: false,
            worktreeTask: "fix tests", worktreeBranch: "main", worktreeBase: "stable", permission: "auto"
        )
        let requests = try bridge.commandRequests()
        try #require(requests.map { $0["command"].string } == ["mobile:session-start"])
        #expect(requests[0]["input"] == [
            "hostId": "mac", "directory": "/project", "agent": "codex", "checkout": "current", "permission": "auto",
        ])
    }

    @Test func startSessionSendsPhotosWithoutRequiringAPrompt() async throws {
        let bridge = try MobileBridgeFixture(
            capabilities: ["mobile:session-start"], replies: [["sessionId": "saved"]], sessions: [daemon]
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let images = [
            DailyChatImage(name: "one.jpg", mimeType: "image/jpeg", data: "/9j/"),
            DailyChatImage(name: "two.png", mimeType: "image/png", data: "iVBORw0KGgo=")
        ]
        try await store.startSession(hostID: "mac", agent: "codex", images: images)
        let requests = try bridge.commandRequests()
        try #require(requests.count == 1)
        #expect(requests[0]["input"] == [
            "hostId": "mac", "agent": "codex", "checkout": "current", "images": .array(images.map(\.payload))
        ])
    }

    @Test(arguments: ["", "keeper"])
    func startSessionSendsWorktreeOptionsAndDecodesLaunchDetails(name: String) async throws {
        let reply: JSONValue = [
            "sessionId": "saved", "hostId": "mac", "directory": "/project",
            "worktree": ["path": "/project", "branch": "feature/tests", "repo": "/repo", "base": "abc1234"],
            "launch": "failed", "launchError": "Agent unavailable",
        ]
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:session-start"], replies: [reply], sessions: [daemon])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let (session, result) = try await store.startSession(
            hostID: "mac", directory: "/repo", name: name, agent: "codex", createWorktree: true,
            worktreeTask: "fix tests", worktreeBranch: "feature/tests", worktreeBase: "stable", prompt: "Run the tests"
        )
        #expect(session.id == "saved")
        #expect(result == MobileSessionStartResult(
            sessionId: session.id, hostId: "mac", directory: "/project",
            worktree: .init(path: "/project", branch: "feature/tests", repo: "/repo", base: "abc1234"),
            launch: "failed", launchError: "Agent unavailable"
        ))
        let requests = try bridge.commandRequests()
        try #require(requests.map { $0["command"].string } == ["mobile:session-start"])
        var expected: [String: JSONValue] = [
            "hostId": "mac", "directory": "/repo", "agent": "codex", "checkout": "worktree",
            "worktreeTask": "fix tests", "worktreeBranch": "feature/tests", "worktreeBase": "stable", "prompt": "Run the tests",
        ]
        if !name.isEmpty { expected["name"] = .string(name) }
        #expect(requests[0]["input"] == .object(expected))
        #expect(bridge.snapshotRequestCount == 1)
    }

    @Test(arguments: [true, false])
    func startSessionRefreshesOnceWithoutReissuingTheWrite(sessionAppears: Bool) async throws {
        let bridge = try MobileBridgeFixture(
            capabilities: ["mobile:session-start"], replies: [["sessionId": "saved"]],
            refreshedSessions: sessionAppears ? [daemon] : []
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        if sessionAppears {
            let (session, result) = try await store.startSession(hostID: "mac")
            #expect(session.id == "saved")
            #expect(result == MobileSessionStartResult(sessionId: session.id))
        } else {
            await #expect(throws: WorkspaceError.missingSession) { try await store.startSession(hostID: "mac") }
        }
        #expect(bridge.snapshotRequestCount == 2)
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["input"] } == [["hostId": "mac", "agent": "shell", "checkout": "current"]])
    }

    @Test func startSessionRequiresCapabilityBeforeSending() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        await #expect(throws: MacError.server("当前 Mac 的手机连接服务不支持此操作，请更新 ELO。")) {
            try await store.startSession(hostID: "mac")
        }
        #expect(try bridge.commandRequests().isEmpty)
    }

    @Test func startSessionInPreviewCreatesALocalKeptSession() async throws {
        let store = WorkspaceStore()
        let (session, result) = try await store.startSession(hostID: "mac")
        #expect(store.session(result.sessionId) == session)
        #expect(session.kind == .tmux)
        #expect(result.hostId == "mac")
        #expect(result.directory == session.directory)
        #expect(result.worktree == nil)
    }
}
