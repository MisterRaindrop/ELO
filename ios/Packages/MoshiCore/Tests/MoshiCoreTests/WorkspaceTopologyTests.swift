import Foundation
import Testing
@testable import MoshiCore

struct WorkspaceTopologyTests {
    @Test func liveActivityKeepsWorkingForChildrenAndDebouncesCompletionAfterResumption() {
        let start = ContinuousClock.now
        var completion = SessionActivityCompletion()
        var session = makeSession("agent", hostID: "online", directory: "~", state: "idle")
        session.subagentCount = 1
        #expect(completion.observe(session, online: true, now: start).state == "working")
        session.subagentCount = 0
        #expect(completion.observe(session, online: true, now: start).wakeAt == start.advanced(by: .seconds(8)))
        let resumed = start.advanced(by: .seconds(7))
        session.state = "waiting"
        #expect(completion.observe(session, online: true, now: resumed).state == "waiting")
        #expect(!completion.finished)

        session.state = "completed"
        #expect(completion.observe(session, online: true, now: resumed).wakeAt == resumed.advanced(by: .seconds(8)))
        #expect(completion.observe(session, online: true, now: resumed.advanced(by: .seconds(7))).state == "working")
        #expect(!completion.finished)
        #expect(completion.observe(session, online: true, now: resumed.advanced(by: .seconds(8))).state == "completed")
        #expect(completion.finished)
    }

    @Test func distinguishesAgentActivityFromHostConnectivityAndDecodesLegacyRows() throws {
        let old = try JSONDecoder().decode(TerminalSession.self, from: Data("""
        {"id":"legacy","hostID":"online","name":"Terminal","kind":"tmux","directory":"~"}
        """.utf8))
        #expect(old.agentType == nil && old.preview == nil && old.subagentCount == nil && old.lastActivityAt == nil)
        let updated = try JSONDecoder().decode(TerminalSession.self, from: Data("""
        {"id":"agent","hostID":"online","name":"Agent","kind":"tmux","directory":"~","state":"waiting",
         "agentType":"antigravity","attentionType":"question","pendingTool":"Ask","preview":"Ready for a decision",
         "lastActivityAt":"2026-12-01T10:00:00.000Z","subagentCount":2,"hookEvent":"Notification"}
        """.utf8))
        #expect(updated.subagentCount == 2 && updated.pendingTool == "Ask")
        let states: [(String, SessionListStatus)] = [
            ("working", .working), ("waiting_permission", .waiting("等批准")), ("completed", .completed),
            ("idle", .idle), ("failed", .failed), ("connecting", .connecting), ("ready", .ready), ("disconnected", .offline),
        ]
        var auth = makeSession("auth", hostID: "online", directory: "~", state: "waiting")
        auth.programStatusKind = "auth"
        auth.programStatusState = "blocked"
        let sessions = states.map { makeSession($0.0, hostID: "online", directory: "~", state: $0.0) }
        let topology = WorkspaceTopology(snapshot: makeSnapshot(hosts: [makeHost(id: "online")],
                                                                 sessions: sessions + [old, updated, auth]), preferences: Preferences())
        for (name, status) in states { #expect(topology.sessionsByID[name]?.status == status) }
        #expect(topology.sessionsByID["failed"]?.column == .failed)
        #expect(topology.sessionsByID["legacy"]?.status == .ready)
        #expect(topology.sessionsByID["agent"]?.status == .waiting("等回答"))
        #expect(topology.sessionsByID["auth"]?.status == .waiting("等登录"))
    }

    @Test func buildsFiveHostDirectoriesWithThirteenProjectsEach() throws {
        let topology = WorkspaceTopology(snapshot: fiveHostSnapshot(), preferences: Preferences())

        #expect(topology.hosts.map(\.id) == (1...5).map { "host-\($0)" })
        #expect(topology.hosts.map { topology.hostNumber(for: $0.id) } == ["01", "02", "03", "04", "05"])
        #expect(topology.projectsByID.count == 65)
        #expect(topology.worktreesByID.count == 70)

        for host in topology.hosts {
            let projects = topology.projects(for: host.id)
            #expect(projects.count == 13)
            #expect(projects.allSatisfy { $0.hostID == host.id })
            #expect(projects.flatMap(\.worktrees).allSatisfy { $0.hostID == host.id })
            let aurora = try #require(projects.first { $0.name == "Aurora" })
            #expect(aurora.worktrees.map(\.name) == ["主工作区", "vector-not-in"])
        }
    }

    @Test func filtersWaitingCountsAndResumeCandidatesByHostScope() {
        let topology = WorkspaceTopology(snapshot: fiveHostSnapshot(), preferences: Preferences())
        let selectedHosts: Set<String> = ["host-1", "host-3", "host-5"]
        let soloHost: Set<String> = ["host-3"]

        #expect(topology.waitingCount(hostIDs: nil) == 15)
        #expect(topology.waitingCount(hostIDs: Set(topology.hosts.map(\.id))) == 15)
        #expect(topology.waitingCount(hostIDs: selectedHosts) == 9)
        #expect(topology.waitingCount(hostIDs: soloHost) == 3)
        #expect(topology.waitingCount(for: "host-3") == 3)
        #expect(Set(topology.resolvedSessions(hostIDs: selectedHosts).map(\.session.hostID)) == selectedHosts)

        #expect(topology.resumeCandidate(hostIDs: nil, lastSessionID: "host-2-regression")?.id == "host-2-regression")
        #expect(topology.resumeCandidate(hostIDs: selectedHosts, lastSessionID: "host-2-regression") == nil)
        #expect(topology.resumeCandidate(hostIDs: selectedHosts, lastSessionID: "host-5-regression")?.id == "host-5-regression")
        #expect(topology.resumeCandidate(hostIDs: soloHost, lastSessionID: "host-5-regression") == nil)
        #expect(topology.resumeCandidate(hostIDs: soloHost, lastSessionID: "host-3-regression")?.id == "host-3-regression")
        #expect(topology.resumeCandidate(hostIDs: nil, lastSessionID: "removed") == nil)
    }

    @Test func resolvesIdenticalProjectWorktreeAndSessionNamesOnTheirOwnHosts() throws {
        let topology = WorkspaceTopology(snapshot: fiveHostSnapshot(), preferences: Preferences())
        let expectedHosts = ["host-1": "MacBook Pro", "host-3": "Linux 开发机", "host-5": "远程开发机"]
        var projectIDs = Set<String>()
        var worktreeIDs = Set<String>()
        var siblingIDs = Set<String>()

        for (hostID, hostName) in expectedHosts {
            let sessionID = "\(hostID)-regression"
            let resolved = try #require(topology.sessionsByID[sessionID])
            let project = try #require(resolved.project)
            let worktree = try #require(resolved.worktree)

            #expect(resolved.host?.id == hostID)
            #expect(resolved.host?.name == hostName)
            #expect(resolved.session.name == "回归测试")
            #expect(resolved.session.remoteSessionID == "\(hostID)-tmux-regression")
            #expect(resolved.locationLabel == "\(hostName) · Aurora / vector-not-in")
            #expect(project.hostID == hostID)
            #expect(worktree.hostID == hostID)
            #expect(worktree.projectID == project.id)
            #expect(worktree.path == "/work/Aurora/vector-not-in")
            #expect(worktree.branch == "feat/vector-not-in")
            #expect(topology.projectsByID[project.id] == project)
            #expect(topology.worktreesByID[worktree.id] == worktree)
            #expect(projectIDs.insert(project.id).inserted)
            #expect(worktreeIDs.insert(worktree.id).inserted)

            let siblings = topology.siblings(for: sessionID).map(\.id)
            #expect(siblings == [sessionID, "\(hostID)-logs"])
            #expect(siblingIDs.isDisjoint(with: siblings))
            siblingIDs.formUnion(siblings)
        }
    }

    @Test func surfacesAnomaliesAndPreservesDirectoryAfterSameHostManualLink() throws {
        let originalDirectory = "/scratch/agent-output"
        let snapshot = makeSnapshot(hosts: [makeHost(id: "mac"), makeHost(id: "offline", online: false)], sessions: [
            makeSession("unmatched", hostID: "mac", directory: originalDirectory),
            makeSession("no-directory", hostID: "mac", directory: ""),
            makeSession("no-host", hostID: "missing", directory: "/work/Aurora/main", state: "waiting"),
            makeSession("offline-session", hostID: "offline", directory: "/work/Aurora/main", state: "waiting"),
            makeSession("existing", hostID: "mac", directory: "/work/Aurora/main")
        ])
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: Preferences())
        let anomalies = Dictionary(uniqueKeysWithValues: topology.unlinkedSessions().map { ($0.id, $0.linkIssue) })
        #expect(anomalies == ["unmatched": .unmatchedWorktree, "no-directory": .missingDirectory,
                              "no-host": .missingHost, "offline-session": .hostOffline])

        let unmatched = try #require(topology.sessionsByID["unmatched"])
        let missingDirectory = try #require(topology.sessionsByID["no-directory"])
        let missingHost = try #require(topology.sessionsByID["no-host"])
        let offline = try #require(topology.sessionsByID["offline-session"])
        #expect(unmatched.isOpenable && unmatched.worktree == nil)
        #expect(missingDirectory.isOpenable && missingDirectory.worktree == nil)
        #expect(!missingHost.isOpenable && missingHost.host == nil && missingHost.worktree == nil)
        #expect(!offline.isOpenable && offline.worktree != nil)
        #expect(missingHost.column == .unavailable && offline.column == .unavailable)
        #expect(topology.waitingCount(hostIDs: nil) == 0)
        #expect(topology.resumeCandidate(hostIDs: nil, lastSessionID: "offline-session") == nil)
        #expect(topology.resumeCandidate(hostIDs: nil, lastSessionID: "no-host") == nil)
        #expect(topology.siblings(for: "unmatched").map(\.id) == ["unmatched"])

        let target = try #require(topology.sessionsByID["existing"]?.worktree)
        var preferences = Preferences()
        preferences.manualSessionWorktrees = [
            "unmatched": SessionWorktreeLink(hostID: target.hostID, projectName: target.projectName,
                                             worktreeName: target.name, branch: target.branch, path: target.path),
            "no-directory": SessionWorktreeLink(hostID: "offline", projectName: target.projectName,
                                                worktreeName: target.name, branch: target.branch, path: target.path)
        ]
        let updated = WorkspaceTopology(snapshot: snapshot, preferences: preferences)
        let linked = try #require(updated.sessionsByID["unmatched"])
        #expect(linked.isManualLink)
        #expect(linked.linkIssue == nil)
        #expect(linked.worktree == target)
        #expect(linked.originalDirectory == originalDirectory)
        #expect(linked.session.directory == originalDirectory)
        #expect(linked.worktree?.path != originalDirectory)
        #expect(Set(updated.siblings(for: linked.id).map(\.id)) == ["unmatched", "existing"])
        #expect(Set(updated.unlinkedSessions().map(\.id)) == ["no-directory", "no-host", "offline-session"])
        #expect(updated.sessionsByID["no-directory"]?.isManualLink == false)
        #expect(updated.sessionsByID["no-directory"]?.linkIssue == .missingDirectory)
    }

    @Test func decodesLegacyPreferencesWithoutServerSelectionOrWorktreeLinks() throws {
        let legacy = """
        {
          "appearance": "black",
          "terminalFont": "menlo",
          "terminalSize": 17,
          "focusedTaskIDs": ["task"],
          "selectedStageID": "review",
          "selectedHostID": "host-3",
          "mode": "Chat",
          "lastTerminalSessionID": "host-3-regression"
        }
        """
        let preferences = try JSONDecoder().decode(Preferences.self, from: Data(legacy.utf8))

        #expect(preferences.selectedServerIDs == nil)
        #expect(preferences.manualSessionWorktrees == nil)
        #expect(preferences.selectedHostID == "host-3")
        #expect(preferences.lastTerminalSessionID == "host-3-regression")
        #expect(preferences.focusedTaskIDs == ["task"])
        #expect(preferences.selectedStageID == "review")
        #expect(preferences.mode == .chat)
        #expect(preferences.appearance == .black)
        #expect(preferences.terminalFont == .menlo)
        #expect(preferences.terminalSize == 17)
    }

    @Test func appliesSavedOrdersAndAppendsUnlistedItems() {
        let hostID = "host-3"
        let snapshot = makeSnapshot(hosts: (1...4).map { makeHost(id: "host-\($0)") }, sessions: [
            makeSession("delta", hostID: hostID, directory: "/work/Delta/main"),
            makeSession("beta", hostID: hostID, directory: "/work/Beta/main"),
            makeSession("gamma", hostID: hostID, directory: "/work/Gamma/main"),
            makeSession("alpha-z", hostID: hostID, directory: "/work/Alpha/zulu"),
            makeSession("alpha-main", hostID: hostID, directory: "/work/Alpha/main"),
            makeSession("alpha-a", hostID: hostID, directory: "/work/Alpha/alpha"),
            makeSession("alpha-b", hostID: hostID, directory: "/work/Alpha/bravo")
        ])
        let alphaID = WorkspaceTopology.makeProjectID(hostID: hostID, projectName: "Alpha")
        let deltaID = WorkspaceTopology.makeProjectID(hostID: hostID, projectName: "Delta")
        let zuluID = WorkspaceTopology.makeWorktreeID(hostID: hostID, projectName: "Alpha",
                                                       worktreeName: "zulu", path: "/work/Alpha/zulu")
        let bravoID = WorkspaceTopology.makeWorktreeID(hostID: hostID, projectName: "Alpha",
                                                        worktreeName: "bravo", path: "/work/Alpha/bravo")
        var preferences = Preferences()
        preferences.hostOrder = ["host-3", "missing-host", "host-2"]
        preferences.folderOrderByHost = [hostID: [deltaID, "missing-project", alphaID]]
        preferences.worktreeOrderByProject = [alphaID: [zuluID, "missing-worktree", bravoID]]

        let topology = WorkspaceTopology(snapshot: snapshot, preferences: preferences)

        #expect(topology.hosts.map(\.id) == ["host-3", "host-2", "host-1", "host-4"])
        #expect(topology.hostNumber(for: hostID) == "01")
        #expect(topology.projects(for: hostID).map(\.name) == ["Delta", "Alpha", "Beta", "Gamma"])
        #expect(topology.projectsByID[alphaID]?.worktrees.map(\.name) == ["zulu", "bravo", "主工作区", "alpha"])
    }

    @Test func addsCustomFoldersAndWorktreesOnlyToTheirHost() throws {
        let snapshot = makeSnapshot(hosts: [makeHost(id: "mac"), makeHost(id: "linux")], sessions: [
            makeSession("mac-main", hostID: "mac", directory: "/work/Shared/main"),
            makeSession("linux-main", hostID: "linux", directory: "/work/Shared/main")
        ])
        let baseline = WorkspaceTopology(snapshot: snapshot, preferences: Preferences())
        var preferences = Preferences()
        preferences.customWorktrees = [
            SessionWorktreeLink(hostID: "mac", projectName: "Notes", worktreeName: "主工作区",
                                branch: "main", path: "/work/Notes"),
            SessionWorktreeLink(hostID: "mac", projectName: "Shared", worktreeName: "notes-review",
                                branch: "feat/notes-review", path: "/work/Shared/notes-review")
        ]

        let topology = WorkspaceTopology(snapshot: snapshot, preferences: preferences)

        let macProjects = topology.projects(for: "mac")
        #expect(macProjects.map(\.name) == ["Notes", "Shared"])
        let folder = try #require(macProjects.first { $0.name == "Notes" })
        #expect(folder.worktrees.map(\.path) == ["/work/Notes"])
        let shared = try #require(macProjects.first { $0.name == "Shared" })
        #expect(shared.worktrees.map(\.name) == ["主工作区", "notes-review"])
        let worktree = try #require(shared.worktrees.last)
        #expect(worktree.hostID == "mac")
        #expect(worktree.branch == "feat/notes-review")
        #expect(worktree.path == "/work/Shared/notes-review")
        #expect(topology.sessions(inWorktree: worktree.id, hostID: "mac").isEmpty)
        #expect(topology.projects(for: "linux") == baseline.projects(for: "linux"))
    }

    @Test func summarizesActiveIdleAndOfflineHosts() {
        let snapshot = makeSnapshot(hosts: [makeHost(id: "active"), makeHost(id: "idle"),
                                            makeHost(id: "offline", online: false)], sessions: [
            makeSession("running", hostID: "active", name: "构建日志", directory: "/work/Aurora/main", state: "running"),
            makeSession("waiting", hostID: "active", name: "回归测试", directory: "/work/Aurora/vector-not-in", state: "waiting"),
            makeSession("idle", hostID: "idle", directory: "/work/Aurora/main"),
            makeSession("offline-waiting", hostID: "offline", directory: "/work/Aurora/main", state: "waiting")
        ])
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: Preferences())

        #expect(topology.primarySummary(for: "active") == "在线 · 回归测试")
        #expect(topology.primarySummary(for: "idle") == "在线")
        #expect(topology.primarySummary(for: "offline") == "离线 · 等待重新连接")
    }

    @Test func decodesLegacyWorkspaceDocumentWithoutOrderOrCustomWorktrees() throws {
        let legacy = """
        {
          "version": 1,
          "snapshot": {
            "hosts": [{"id":"mac","name":"Mac","address":"mac.example","username":"dev","port":22,"online":true}],
            "stages": [], "tasks": [], "bots": [], "messages": [],
            "sessions": [{"id":"main","hostID":"mac","name":"Main","kind":"tmux","directory":"/work/Aurora/main"}]
          },
          "preferences": {
            "appearance": "glass", "terminalFont": "sfMono", "terminalSize": 12,
            "focusedTaskIDs": [], "selectedStageID": "verify", "mode": "Task"
          }
        }
        """
        let document = try JSONDecoder().decode(WorkspaceDocument.self, from: Data(legacy.utf8))

        #expect(document.preferences.hostOrder == nil)
        #expect(document.preferences.folderOrderByHost == nil)
        #expect(document.preferences.worktreeOrderByProject == nil)
        #expect(document.preferences.customWorktrees == nil)
        let topology = WorkspaceTopology(snapshot: document.snapshot, preferences: document.preferences)
        #expect(topology.hosts.map(\.id) == ["mac"])
        #expect(topology.projects(for: "mac").map(\.name) == ["Aurora"])
        #expect(topology.sessionsByID["main"]?.worktree?.name == "主工作区")
    }

    @Test func decodesSemanticSessionTitleAndUsesItForDisplayAndSearch() throws {
        let json = """
        {
          "id": "s1", "hostID": "mac", "name": "ELO-0b0ada9d", "kind": "tmux",
          "directory": "/Users/dev/.moshi/worktrees/ELO-0b0ada9d", "state": "running",
          "title": "  修复 iOS 侧边栏会话标题  "
        }
        """
        let decoded = try JSONDecoder().decode(TerminalSession.self, from: Data(json.utf8))
        #expect(decoded.displayTitle == "修复 iOS 侧边栏会话标题")

        let blankTitle = TerminalSession(
            id: "s2", hostID: "mac", name: "claude-main", kind: .tmux,
            directory: "/work/ELO/main", state: "idle", title: "   "
        )
        #expect(blankTitle.displayTitle == "claude-main")

        let placeholderTitle = TerminalSession(
            id: "s3", hostID: "mac", name: "codex-fix", kind: .tmux,
            directory: "/work/ELO/main", state: "idle", title: "Untitled"
        )
        #expect(placeholderTitle.displayTitle == "codex-fix")

        let host = makeHost(id: "mac", name: "Studio")
        let topology = WorkspaceTopology(snapshot: makeSnapshot(hosts: [host], sessions: [decoded, blankTitle]), preferences: Preferences())
        #expect(topology.primarySummary(for: "mac") == "在线 · 修复 iOS 侧边栏会话标题")
        #expect(topology.resolvedSessions(hostIDs: nil, query: "侧边栏").map(\.id) == ["s1"])
    }

    private func fiveHostSnapshot() -> WorkspaceSnapshot {
        let names = ["MacBook Pro", "构建主机", "Linux 开发机", "发布主机", "远程开发机"]
        let hosts = names.enumerated().map { makeHost(id: "host-\($0.offset + 1)", name: $0.element) }
        let sessions = hosts.enumerated().flatMap { index, host in
            let worktree = "/work/Aurora/vector-not-in"
            let aurora = [
                makeSession("\(host.id)-regression", hostID: host.id, name: "回归测试", directory: worktree,
                            state: "waiting", remoteSessionID: "\(host.id)-tmux-regression"),
                makeSession("\(host.id)-logs", hostID: host.id, name: "构建日志", directory: worktree, state: "running"),
                makeSession("\(host.id)-main", hostID: host.id, name: "回归测试", directory: "/work/Aurora/main")
            ]
            let additionalProjects = (1...12).map { project in
                makeSession("\(host.id)-repo-\(project)", hostID: host.id, directory: "/work/Repo-\(project)/main",
                            state: project <= index ? "waiting_permission" : "idle")
            }
            return aurora + additionalProjects
        }
        return makeSnapshot(hosts: hosts, sessions: sessions)
    }

    private func makeSnapshot(hosts: [MoshiCore.Host], sessions: [TerminalSession]) -> WorkspaceSnapshot {
        WorkspaceSnapshot(hosts: hosts, stages: [], tasks: [], sessions: sessions, bots: [], messages: [])
    }

    private func makeHost(id: String, name: String? = nil, online: Bool = true) -> MoshiCore.Host {
        MoshiCore.Host(id: id, name: name ?? id, address: "\(id).example", username: "dev", port: 22, online: online)
    }

    private func makeSession(_ id: String, hostID: String, name: String? = nil, directory: String,
                             state: String = "idle", remoteSessionID: String? = nil) -> TerminalSession {
        TerminalSession(id: id, hostID: hostID, name: name ?? id, kind: .tmux,
                        directory: directory, remoteSessionID: remoteSessionID, state: state)
    }
}
