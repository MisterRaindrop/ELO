import Foundation
import MoshiCore
import XCTest
@testable import Moshi

@MainActor final class NavigationCoordinatorTests: XCTestCase {
    func testHostSelectionPersistsAndSoloTemporarilyOverridesIt() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let disk = try await seededPersistence(in: directory)
        let store = await WorkspaceStore(persistence: disk)
        let coordinator = NavigationCoordinator()
        let selected = ["host-1", "host-3", "host-5"]

        XCTAssertNil(coordinator.effectiveHostIDs(store: store))
        coordinator.toggleHostSelection("host-2", store: store)
        coordinator.toggleHostSelection("host-4", store: store)
        XCTAssertEqual(store.preferences.selectedServerIDs, selected)
        XCTAssertEqual(coordinator.effectiveHostIDs(store: store), Set(selected))

        coordinator.setSoloHost("host-3")
        XCTAssertEqual(coordinator.effectiveHostIDs(store: store), ["host-3"])
        XCTAssertEqual(coordinator.selectedHostIDsForSheet(store: store), Set(selected))
        XCTAssertEqual(store.preferences.selectedServerIDs, selected)

        coordinator.clearSoloHost()
        XCTAssertEqual(coordinator.effectiveHostIDs(store: store), Set(selected))
        await store.flushPersistence()
        let reloadedStore = await WorkspaceStore(persistence: disk)
        let reloadedCoordinator = NavigationCoordinator()
        XCTAssertEqual(reloadedStore.preferences.selectedServerIDs, selected)
        XCTAssertEqual(reloadedCoordinator.effectiveHostIDs(store: reloadedStore), Set(selected))
    }

    func testPendingBoardSelectsWaitingOnFeedAndKeepsHostScope() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = await WorkspaceStore(persistence: try await seededPersistence(in: directory))
        let coordinator = NavigationCoordinator()
        let selected = ["host-1", "host-3", "host-5"]
        store.preferences.selectedServerIDs = selected

        coordinator.openServer("host-2")
        coordinator.selectTab(.bot)
        coordinator.push(.chat(conversationID: "conversation"))
        coordinator.boardColumn = .running
        coordinator.drawerOpen = true
        coordinator.setSoloHost("host-3")

        coordinator.openPendingBoard()

        XCTAssertEqual(coordinator.selectedTab, .feed)
        XCTAssertTrue(coordinator.feedPath.isEmpty)
        XCTAssertEqual(coordinator.botPath, [.chat(conversationID: "conversation")])
        XCTAssertTrue(coordinator.homeShowsBoard)
        XCTAssertEqual(coordinator.boardColumn, .waiting)
        XCTAssertFalse(coordinator.drawerOpen)
        XCTAssertEqual(coordinator.soloHostID, "host-3")
        XCTAssertEqual(store.preferences.selectedServerIDs, selected)
        let topology = WorkspaceTopology(snapshot: store.snapshot, preferences: store.preferences)
        XCTAssertEqual(coordinator.effectiveHostIDs(store: store), ["host-3"])
        XCTAssertEqual(topology.waitingCount(hostIDs: coordinator.effectiveHostIDs(store: store)), 1)

        coordinator.clearSoloHost()
        coordinator.openPendingBoard()
        XCTAssertEqual(coordinator.effectiveHostIDs(store: store), Set(selected))
        XCTAssertEqual(topology.waitingCount(hostIDs: coordinator.effectiveHostIDs(store: store)), 2)
    }

    private func seededPersistence(in directory: URL) async throws -> FileWorkspacePersistence {
        let disk = FileWorkspacePersistence(url: directory.appending(path: "workspace.json"))
        try await disk.save(WorkspaceDocument(snapshot: snapshot()))
        return disk
    }

    func testOpenSessionRoutesLinkedTerminalsWithSameWorktreeSiblingsAndShowsAnomalies() throws {
        let topology = WorkspaceTopology(snapshot: try snapshot(), preferences: Preferences())
        let coordinator = NavigationCoordinator()

        let linked = try XCTUnwrap(topology.sessionsByID["regression"])
        coordinator.openSession(linked, topology: topology)
        XCTAssertEqual(coordinator.feedPath, [.terminal(sessionID: "regression", siblingIDs: ["regression", "logs"])])

        let otherHost = try XCTUnwrap(topology.sessionsByID["remote-regression"])
        coordinator.openSession(otherHost, topology: topology)
        XCTAssertEqual(coordinator.feedPath.last, .terminal(sessionID: "remote-regression", siblingIDs: ["remote-regression"]))

        for id in ["unmatched", "no-directory", "no-host", "offline"] {
            let anomaly = try XCTUnwrap(topology.sessionsByID[id])
            coordinator.openSession(anomaly, topology: topology)
            XCTAssertEqual(coordinator.feedPath.last, .sessionDetail(sessionID: id))
        }
    }

    func testGlobalSearchRoutesProjectsAndPreservesMessageTargets() throws {
        let topology = WorkspaceTopology(snapshot: try snapshot(), preferences: Preferences())
        let coordinator = NavigationCoordinator()
        let item = try XCTUnwrap(topology.sessionsByID["regression"])
        let project = try XCTUnwrap(item.project)
        let projectHit = GlobalSearchHit(id: "project", kind: "project", title: "Repo", subtitle: "",
                                         hostId: item.session.hostID, directory: item.session.directory, score: 80)
        XCTAssertEqual(coordinator.searchDestination(for: projectHit, topology: topology),
                       .project(projectID: project.id, hostID: item.session.hostID))
        let hostFallback = GlobalSearchHit(id: "new-project", kind: "project", title: "New", subtitle: "",
                                           hostId: item.session.hostID, directory: "/new", score: 80)
        XCTAssertEqual(coordinator.searchDestination(for: hostFallback, topology: topology), .server(hostID: item.session.hostID))
        let message = GlobalSearchHit(id: "message", kind: "message", title: "Session", subtitle: "",
                                       sessionId: item.id, messageId: "match", score: 40)
        XCTAssertEqual(coordinator.searchDestination(for: message, topology: topology),
                       .terminal(sessionID: item.id, siblingIDs: ["regression", "logs"], messageID: "match"))
    }

    func testMoveHostPersistsOrderAndRetainsHostsOutsideTheVisibleScope() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let disk = try await seededPersistence(in: directory)
        let store = await WorkspaceStore(persistence: disk)
        let coordinator = NavigationCoordinator()
        let visible = ["host-1", "host-3", "host-5"]

        coordinator.moveHost("host-1", relativeTo: "host-5", placeAfter: true, visibleHostIDs: visible, store: store)

        let expected = ["host-3", "host-5", "host-1", "host-2", "host-4"]
        XCTAssertEqual(store.preferences.hostOrder, expected)
        await store.flushPersistence()
        let restored = await WorkspaceStore(persistence: disk)
        XCTAssertEqual(restored.preferences.hostOrder, expected)
    }

    func testMoveFolderReordersOnlyTheTargetHostsProjects() {
        let store = WorkspaceStore()
        let coordinator = NavigationCoordinator()
        store.preferences.folderOrderByHost = ["host-1": ["hidden", "alpha", "beta", "gamma"], "host-2": ["other"]]

        coordinator.moveFolder(hostID: "host-1", projectID: "gamma", relativeTo: "alpha", placeAfter: false,
                               visibleProjectIDs: ["alpha", "beta", "gamma"], store: store)

        XCTAssertEqual(store.preferences.folderOrderByHost, [
            "host-1": ["gamma", "alpha", "beta", "hidden"], "host-2": ["other"]
        ])
    }

    func testMoveWorktreeReordersOnlyTheTargetProjectsWorktrees() {
        let store = WorkspaceStore()
        let coordinator = NavigationCoordinator()
        store.preferences.worktreeOrderByProject = ["alpha": ["hidden", "main", "review", "fix"], "beta": ["other"]]

        coordinator.moveWorktree(projectID: "alpha", worktreeID: "main", relativeTo: "review", placeAfter: true,
                                 visibleWorktreeIDs: ["main", "review", "fix"], store: store)

        XCTAssertEqual(store.preferences.worktreeOrderByProject, [
            "alpha": ["review", "main", "fix", "hidden"], "beta": ["other"]
        ])
    }

    func testOpenCreateWorkspaceRoutesFolderCreationToFeedAndClosesDrawer() {
        let coordinator = NavigationCoordinator()
        coordinator.openServer("host-1")
        coordinator.selectTab(.bot)
        coordinator.push(.chat(conversationID: "conversation"))
        coordinator.drawerOpen = true

        coordinator.openCreateWorkspace(.folder)

        XCTAssertEqual(coordinator.selectedTab, .feed)
        XCTAssertEqual(coordinator.feedPath, [.server(hostID: "host-1"), .createWorkspace(kind: .folder)])
        XCTAssertEqual(coordinator.botPath, [.chat(conversationID: "conversation")])
        XCTAssertFalse(coordinator.drawerOpen)
        XCTAssertFalse(coordinator.showsBottomBar)
    }

    private func snapshot() throws -> WorkspaceSnapshot {
        let hosts = (1...5).map { number in
            #"{"id":"host-\#(number)","name":"Host \#(number)","address":"host-\#(number).example","username":"dev","port":22,"online":\#(number != 4)}"#
        }.joined(separator: ",")
        let json = """
        {
          "hosts": [\(hosts)], "stages": [], "tasks": [], "bots": [], "messages": [],
          "sessions": [
            {"id":"regression","hostID":"host-3","name":"回归测试","kind":"tmux","directory":"/work/Aurora/vector-not-in","state":"waiting"},
            {"id":"logs","hostID":"host-3","name":"构建日志","kind":"tmux","directory":"/work/Aurora/vector-not-in","state":"running"},
            {"id":"main","hostID":"host-3","name":"主工作区","kind":"tmux","directory":"/work/Aurora/main"},
            {"id":"remote-regression","hostID":"host-5","name":"回归测试","kind":"tmux","directory":"/work/Aurora/vector-not-in","state":"waiting"},
            {"id":"unmatched","hostID":"host-3","name":"临时目录","kind":"tmux","directory":"/scratch/session"},
            {"id":"no-directory","hostID":"host-3","name":"缺少目录","kind":"tmux","directory":""},
            {"id":"no-host","hostID":"unknown","name":"缺少主机","kind":"tmux","directory":"/work/Aurora/vector-not-in"},
            {"id":"offline","hostID":"host-4","name":"离线会话","kind":"tmux","directory":"/work/Aurora/vector-not-in"}
          ]
        }
        """
        return try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
    }
}

extension NavigationCoordinatorTests {
    func testComposerIntentsAreScopedAndConsumedOnceOnPhoneAndPad() {
        for compact in [true, false] {
            let store = WorkspaceStore()
            let coordinator = NavigationCoordinator(compact: compact)
            coordinator.openComposer(nil, intent: .beginVoice, store: store)
            XCTAssertEqual(coordinator.selectedTab, .chat)
            XCTAssertNil(coordinator.takeComposerIntent(for: store.dailyScope("other"), store: store))
            XCTAssertEqual(coordinator.takeComposerIntent(for: store.dailyScope(nil), store: store), .beginVoice)
            XCTAssertNil(coordinator.takeComposerIntent(for: store.dailyScope(nil), store: store))
            coordinator.openComposer("chat", intent: .text("新问题"), store: store)
            let intent = coordinator.takeComposerIntent(for: store.dailyScope("chat"), store: store)
            XCTAssertEqual(intent?.appending(to: "已存草稿"), "已存草稿\n新问题")
            XCTAssertEqual(intent?.appending(to: ""), "新问题")
            coordinator.openComposer("chat", intent: .text("old"), store: store)
            store.detach()
            XCTAssertNil(coordinator.takeComposerIntent(for: store.dailyScope("chat"), store: store))
        }
    }
}

extension NavigationCoordinatorTests {
    func testLeavingChatCancelsAnUnconsumedComposerIntentWithoutErasingNewRequests() {
        let store = WorkspaceStore()
        let nav = NavigationCoordinator(compact: true)
        nav.openComposer(nil, intent: .beginVoice, store: store)
        nav.switchWorld(.work)
        nav.switchWorld(.chat)
        XCTAssertNil(nav.takeComposerIntent(for: store.dailyScope(nil), store: store))

        let pad = NavigationCoordinator(compact: false)
        pad.openComposer("one", intent: .text("old"), store: store)
        pad.chatPath = []
        pad.push(.dailyChat(chatID: "one"))
        XCTAssertNil(pad.takeComposerIntent(for: store.dailyScope("one"), store: store))
        pad.openComposer("two", intent: .text("current"), store: store)
        pad.workspaceChanged(to: store.connectionGeneration)
        XCTAssertEqual(pad.takeComposerIntent(for: store.dailyScope("two"), store: store), .text("current"))
    }

    func testProjectedRoutesValidateHostAndConnectionAndResetOnWorkspaceSwitch() throws {
        let store = WorkspaceStore(initialSnapshot: try snapshot())
        let connection = store.connectionGeneration
        let nav = NavigationCoordinator(compact: true)
        nav.openProjectedSession("regression", hostID: "host-5", connection: connection, store: store)
        nav.openProjectedSession("regression", hostID: "host-3", connection: UUID(), store: store)
        XCTAssertTrue(nav.feedPath.isEmpty)
        nav.openProjectedSession("regression", hostID: "host-3", connection: connection, store: store)
        XCTAssertEqual(nav.feedPath.last, .terminal(sessionID: "regression", siblingIDs: ["regression", "logs"]))
        nav.openProjectedSession("offline", hostID: "host-4", connection: connection, store: store)
        XCTAssertEqual(nav.feedPath.last, .sessionDetail(sessionID: "offline"))

        nav.openBotConversation("previous")
        nav.openComposer("daily", intent: .beginVoice, store: store)
        nav.openNewWork(prefill: .init(hostID: "host-3", directory: "/work/Aurora", prompt: "old"))
        nav.setSoloHost("host-3")
        nav.openFullSettings(initialRoute: .connection)
        store.detach()
        nav.workspaceChanged(to: store.connectionGeneration)
        XCTAssertTrue(nav.feedPath.isEmpty && nav.chatPath.isEmpty && nav.botPath.isEmpty)
        XCTAssertNil(nav.activeDailyChatID)
        XCTAssertNil(nav.soloHostID)
        XCTAssertNil(nav.newWorkPrefill)
        XCTAssertFalse(nav.showNewWork)
        XCTAssertTrue(nav.showFullSettings)
        XCTAssertEqual(nav.fullSettingsPath, [.connection])
        XCTAssertNil(nav.takeComposerIntent(for: store.dailyScope("daily"), store: store))
    }
}
