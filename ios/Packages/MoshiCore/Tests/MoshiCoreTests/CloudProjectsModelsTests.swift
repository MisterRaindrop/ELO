import Foundation
import Testing
@testable import MoshiCore

@MainActor struct CloudProjectsModelsTests {
    private let project: JSONValue = [
        "id": "cp_elo", "name": "ELO", "repo": "owner/ELO",
        "codexEnvId": "asenvcfg_1", "agyProject": "elo-remote", "localDirectory": "/src/ELO",
        "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-02T00:00:00Z",
    ]
    private let session: JSONValue = [
        "id": "desktop", "hostID": "mac", "name": "Review", "kind": "tmux", "directory": "",
        "cloudProvider": "codex", "cloudEnvId": "asenvcfg_1",
        "cloudProjectId": "cp_elo", "cloudProjectName": "ELO", "cloudRepo": "owner/ELO",
    ]

    private func decode<T: Codable>(_ type: T.Type, from value: JSONValue) throws -> T {
        let decoded = try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
        let encoded = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(decoded))
        #expect(encoded == value)
        return decoded
    }

    @Test func cloudProjectAndOptionalSnapshotListRoundTrip() throws {
        let record = try decode(CloudProjectRecord.self, from: project)
        #expect(record == CloudProjectRecord(
            id: "cp_elo", name: "ELO", repo: "owner/ELO", codexEnvId: "asenvcfg_1",
            agyProject: "elo-remote", localDirectory: "/src/ELO",
            createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z"
        ))
        var snapshot: [String: JSONValue] = [
            "hosts": [], "stages": [], "tasks": [], "sessions": [session], "bots": [], "messages": [],
        ]
        let legacy = try decode(WorkspaceSnapshot.self, from: .object(snapshot))
        #expect(legacy.cloudProjects == nil)
        snapshot["cloudProjects"] = [project]
        let current = try decode(WorkspaceSnapshot.self, from: .object(snapshot))
        #expect(current.cloudProjects == [record])
        #expect(WorkspaceStore(initialSnapshot: current).cloudProjects == [record])
    }

    @Test func cloudAndLegacySessionsRoundTrip() throws {
        let current = try decode(TerminalSession.self, from: session)
        #expect(current.cloudProjectId == "cp_elo")
        #expect(current.cloudProjectName == "ELO")
        #expect(current.cloudRepo == "owner/ELO")
        #expect(current.cloudProvider == "codex" && current.cloudEnvId == "asenvcfg_1")
        #expect(current.environmentKind == nil)
        let legacy = try decode(TerminalSession.self, from: [
            "id": "agy", "hostID": "mac", "name": "Build", "kind": "tmux", "directory": "~",
            "cloudProvider": "agy", "cloudProject": "remote",
        ])
        #expect(legacy.cloudProject == "remote")
        #expect(legacy.cloudProjectId == nil && legacy.cloudProjectName == nil && legacy.cloudRepo == nil)
        let vm = try decode(TerminalSession.self, from: [
            "id": "vm", "hostID": "vm", "name": "VM", "kind": "tmux", "directory": "/repo",
            "environmentKind": "cloud",
        ])
        #expect(vm.cloudProvider == nil && vm.environmentKind == "cloud")
    }

    @Test func cloudProjectUnifiesProvidersAndKeepsHostAndLocalProjectsSeparate() throws {
        let hosts = ["mac", "other"].map { Host(id: $0, name: $0, address: "localhost", username: "me", port: 22, online: true) }
        let desktop = try decode(TerminalSession.self, from: session)
        let phone = TerminalSession(id: "phone", hostID: "mac", name: "Build", kind: .tmux, directory: "/src/ELO",
                                    cloudProvider: "agy", cloudProject: "remote", cloudProjectId: "cp_elo")
        let vm = TerminalSession(id: "vm", hostID: "mac", name: "VM", kind: .tmux,
                                 directory: "/src/ELO", environmentKind: "cloud")
        var other = desktop
        other.id = "other-session"
        other.hostID = "other"
        let snapshot = WorkspaceSnapshot(hosts: hosts, stages: [], tasks: [],
                                         sessions: [phone, desktop, other, vm], bots: [], messages: [])
        var preferences = Preferences()
        preferences.manualSessionWorktrees = [
            phone.id: .init(hostID: "mac", projectName: "stale", worktreeName: "old", branch: "dev", path: "/old"),
        ]
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: preferences)
        let item = try #require(topology.sessionsByID[phone.id])
        let group = try #require(item.project)
        #expect(group.name == "ELO" && group.isCloudProject)
        #expect(item.linkIssue == nil && item.isOpenable && !item.isManualLink)
        #expect(topology.sessionsByID[desktop.id]?.project == group)
        #expect(topology.sessionsByID[desktop.id]?.linkIssue == nil)
        #expect(topology.sessionsByID[other.id]?.project?.id != group.id)
        #expect(topology.sessionsByID[vm.id]?.project?.isCloudProject == false)
        #expect(topology.projects(for: "mac").count == 2)
        #expect(Set(topology.siblings(for: desktop.id).map(\.id)) == [desktop.id, phone.id])
        #expect(Set(topology.sessions(inProject: group).map(\.id)) == [desktop.id, phone.id])
        #expect(item.worktree?.name == CloudSessionLabel.agy.rawValue)
        #expect(topology.sessionsByID[desktop.id]?.worktree?.name == CloudSessionLabel.codex.rawValue)
    }

    @Test func sameNamedCloudProjectsStayDistinctInNameBasedDrawers() throws {
        let host = Host(id: "mac", name: "Mac", address: "localhost", username: "me", port: 22, online: true)
        let sessions = [
            try decode(TerminalSession.self, from: session),
            TerminalSession(id: "fork", hostID: "mac", name: "Build", kind: .tmux, directory: "",
                            cloudProvider: "agy", cloudProjectId: "cp_fork", cloudProjectName: "ELO", cloudRepo: "fork/ELO"),
        ]
        let snapshot = WorkspaceSnapshot(hosts: [host], stages: [], tasks: [], sessions: sessions, bots: [], messages: [])
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: Preferences())
        #expect(Set(topology.projects(for: host.id).map(\.name)) == ["owner/ELO", "fork/ELO"])
        #expect(topology.siblings(for: "fork").map(\.id) == ["fork"])
    }

    @Test func legacyProjectsUseMetadataEvenWithoutADirectory() {
        let host = Host(id: "mac", name: "Mac", address: "localhost", username: "me", port: 22, online: true)
        let sessions = [
            TerminalSession(id: "a", hostID: "mac", name: "A", kind: .tmux, directory: "", cloudProvider: "agy",
                            cloudProject: "remote", cloudRepo: "owner/repo"),
            TerminalSession(id: "b", hostID: "mac", name: "B", kind: .tmux, directory: "~", cloudProvider: "agy",
                            cloudProject: "remote"),
            TerminalSession(id: "c", hostID: "mac", name: "C", kind: .tmux, directory: "/src", cloudProvider: "unknown"),
        ]
        let snapshot = WorkspaceSnapshot(hosts: [host], stages: [], tasks: [], sessions: sessions, bots: [], messages: [])
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: Preferences())
        #expect(topology.sessionsByID["a"]?.project?.name == "owner/repo")
        #expect(topology.sessionsByID["b"]?.project?.name == "remote")
        #expect(topology.sessionsByID["c"]?.project?.name == "Cloud")
        #expect(topology.unlinkedSessions().isEmpty)
    }

    @Test func listSaveAndDeleteUseBridgeReceiptsWhenSnapshotsOmitProjects() async throws {
        let added: JSONValue = [
            "id": "cp_new", "name": "New", "repo": "owner/new", "createdAt": "t1", "updatedAt": "t2",
        ]
        let bridge = try MobileBridgeFixture(
            capabilities: ["cloud-projects:list", "cloud-projects:save", "cloud-projects:delete"],
            replies: [[project], added, project, ["removed": true]]
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        try await store.refreshCloudProjects()
        #expect(store.cloudProjects.map(\.id) == ["cp_elo"])
        let saved = try await store.saveCloudProject(name: "New", repo: "owner/new")
        #expect(saved.id == "cp_new" && saved.codexEnvId == nil)
        try await store.saveCloudProject(name: "ELO", repo: "owner/ELO", codexEnvId: "asenvcfg_1",
                                         agyProject: "elo-remote", localDirectory: "/src/ELO", id: "cp_elo")
        #expect(store.cloudProjects.map(\.id) == ["cp_elo", "cp_new"])
        let removed = try await store.deleteCloudProject(id: "cp_elo")
        #expect(removed && store.cloudProjects == [saved])
        let requests = try bridge.commandRequests()
        try #require(requests.map { $0["command"].string } == [
            "cloud-projects:list", "cloud-projects:save", "cloud-projects:save", "cloud-projects:delete",
        ])
        #expect(requests[0]["input"] == [:])
        #expect(requests[1]["input"] == ["name": "New", "repo": "owner/new"])
        #expect(requests[2]["input"] == [
            "name": "ELO", "repo": "owner/ELO", "id": "cp_elo", "codexEnvId": "asenvcfg_1",
            "agyProject": "elo-remote", "localDirectory": "/src/ELO",
        ])
        #expect(requests[3]["input"] == ["id": "cp_elo"])
        store.detach()
        #expect(store.cloudProjects.isEmpty)
    }

    @Test func projectOnlySnapshotUpdatesRefreshTheCacheAndAnOmissionKeepsIt() async throws {
        let bridge = try MobileBridgeFixture(capabilities: [], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        var workspace = WorkspaceSnapshot.empty
        let record = try decode(CloudProjectRecord.self, from: project)
        workspace.cloudProjects = [record]
        try await store.performRemoteCommand { MacCommandResponse(result: [:], workspace: workspace) }
        #expect(store.cloudProjects == [record])
        workspace.cloudProjects = nil
        try await store.performRemoteCommand { MacCommandResponse(result: [:], workspace: workspace) }
        #expect(store.cloudProjects == [record])
        workspace.cloudProjects = []
        try await store.performRemoteCommand { MacCommandResponse(result: [:], workspace: workspace) }
        #expect(store.cloudProjects.isEmpty)
    }

    @Test func legacyMacWithoutCloudCapabilityRejectsCloudLaunch() async throws {
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:session-start"], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)
        #expect(!store.supportsCloudSessionStart)
        await #expect(throws: MacError.self) {
            try await store.startSession(hostID: "mac", cloud: CloudLaunchTarget(provider: "codex"))
        }
        #expect(try bridge.commandRequests().isEmpty)
    }

    @Test func unknownCloudTargetNeverFallsBackToLocalLaunch() async throws {
        let bridge = try MobileBridgeFixture(
            capabilities: ["mobile:session-start", "mobile:cloud-session-start"],
            replies: []
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        await #expect(throws: MacError.self) {
            try await store.startSession(hostID: "mac", cloud: CloudLaunchTarget(provider: "unknown"))
        }
        #expect(try bridge.commandRequests().isEmpty)
    }

    @Test(arguments: ["codex", "agy"])
    func cloudLaunchOverridesLocalOptionsAndNeverSendsAccountOrWorktree(provider: String) async throws {
        let created: JSONValue = [
            "id": "phone", "hostID": "mac", "name": "Review", "kind": "tmux", "directory": "",
            "cloudProvider": .string(provider), "cloudProjectId": "cp_elo",
        ]
        let bridge = try MobileBridgeFixture(
            capabilities: ["mobile:session-start", "mobile:cloud-session-start"],
            replies: [["sessionId": "phone", "launch": "sent"]],
            sessions: [created]
        )
        let store = WorkspaceStore()
        try await bridge.connect(store)
        let target = CloudLaunchTarget(provider: provider, projectId: "cp_elo", envId: "asenvcfg_1", project: "elo-remote")
        let started = try await store.startSession(
            hostID: "mac", agent: "claude", createWorktree: true, worktreeTask: "task", worktreeBranch: "dev",
            worktreeBase: "main", permission: "full", prompt: "Review", cloud: target
        )
        #expect(started.session.id == "phone" && started.session.cloudProvider == provider)
        let requests = try bridge.commandRequests()
        try #require(requests.map { $0["command"].string } == ["mobile:session-start"])
        let cloud: JSONValue = provider == "codex"
            ? ["provider": "codex", "projectId": "cp_elo", "envId": "asenvcfg_1"]
            : ["provider": "agy", "projectId": "cp_elo", "project": "elo-remote"]
        #expect(requests[0]["input"] == [
            "hostId": "mac", "checkout": "current", "agent": provider == "codex" ? "codex" : "antigravity",
            "cloud": cloud, "prompt": "Review",
        ])
    }
}
