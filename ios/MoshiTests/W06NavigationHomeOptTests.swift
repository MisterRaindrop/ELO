import Foundation
import Observation
import SwiftUI
import Synchronization
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class W06NavigationHomeOptTests: XCTestCase {
    func testIndependentTabPathsAndBoardReset() {
        let nav = NavigationCoordinator(compact: false)
        nav.openServer("a")
        nav.openProject("p", hostID: "a")
        nav.openWorkspaces()
        XCTAssertEqual(nav.currentHostID, "a")
        nav.openTerminal("s", messageID: "m", openChat: true)
        XCTAssertEqual(nav.feedPath.last, .terminal(sessionID: "s", siblingIDs: ["s"], messageID: "m", openChat: true))
        nav.selectTab(.bot)
        XCTAssertTrue(nav.showsBottomBar)
        XCTAssertNil(nav.currentHostID)
        nav.push(.chat(conversationID: "bot"))
        nav.push(.dailyChat(chatID: "day"))
        XCTAssertEqual(nav.selectedTab, .chat)
        XCTAssertFalse(nav.showsBottomBar)
        nav.selectTab(.system)
        nav.systemPath = [.usage]
        nav.openWorktree("wt", hostID: "b")
        XCTAssertEqual(nav.currentHostID, "b")
        nav.drawerOpen = true
        nav.openPendingBoard()
        XCTAssertTrue(nav.feedPath.isEmpty)
        XCTAssertTrue(nav.homeShowsBoard)
        XCTAssertTrue(nav.showsBottomBar)
        XCTAssertFalse(nav.drawerOpen)
        XCTAssertEqual(nav.chatPath, [.dailyChat(chatID: "day")])
        XCTAssertEqual(nav.botPath, [.chat(conversationID: "bot")])
        XCTAssertEqual(nav.systemPath, [.usage])
    }
    func testScopeIgnoresRemovedServersAndKeepsLastSelection() {
        let nav = NavigationCoordinator()
        let store = WorkspaceStore()
        let all = Set(store.snapshot.hosts.map(\.id))
        guard let only = all.first else { return XCTFail("Expected preview hosts") }
        store.preferences.selectedServerIDs = ["removed"]
        XCTAssertNil(nav.effectiveHostIDs(store: store))
        XCTAssertEqual(nav.selectedHostIDsForSheet(store: store), all)
        store.preferences.selectedServerIDs = [only]
        nav.toggleHostSelection(only, store: store)
        XCTAssertEqual(store.preferences.selectedServerIDs, [only])
        nav.setSoloHost(only)
        nav.toggleHostSelection("removed", store: store)
        XCTAssertEqual(nav.soloHostID, only)
        nav.selectAllHosts(store: store)
        XCTAssertNil(nav.soloHostID)
        XCTAssertNil(store.preferences.selectedServerIDs)
    }

    func testWaitingBadgeMatchesScopedTopology() {
        let topology = WorkspaceTopology(snapshot: snapshot(), preferences: Preferences())
        for scope: Set<String>? in [nil, [], ["a"], ["b"], ["a", "b"]] {
            XCTAssertEqual(HomeBadgeCounts.waiting(in: topology, hostIDs: scope), topology.waitingCount(hostIDs: scope))
        }
        XCTAssertEqual(HomeBadgeCounts.waiting(in: topology, hostIDs: nil), 1)
    }

    func testWorkInboxTimestampOnlyPollDoesNotInvalidateState() async throws {
        let stamps = ["2026-12-30T10:00:00Z", "2026-12-30T10:00:06Z"]
        let bridge = WorkCommandFixture()
        let store = try await bridge.connect(capabilities: ["mobile:inbox", "mobile:bot-snapshot"], replies: [
            .init(result: ["items": [], "badgeCount": 0, "updatedAt": .string(stamps[0])]),
            .init(result: ["snapshotVersion": "v1", "conversations": []]),
            .init(result: ["items": [], "badgeCount": 0, "updatedAt": .string(stamps[1])]),
            .init(result: ["snapshotVersion": "v1", "unchanged": true])
        ])
        let inbox = WorkInboxStore.shared
        let monitor = BotMonitor.shared
        let cache = WorkProjectionCache()
        inbox.syncClientIfNeeded(store)
        XCTAssertFalse(inbox.isLiveSnapshotReady(for: store))
        await inbox.refresh(store: store, silent: true)
        await monitor.poll(store)
        let initial = WorkInboxState(cache: cache, store: store)
        await cache.inbox.prepare(initial.key, cache: cache, store: store)
        XCTAssertEqual(WorkInboxState(cache: cache, store: store).phase, .empty)
        XCTAssertEqual(inbox.activeSnapshot(for: store)?.updatedAt, stamps[0])
        XCTAssertTrue(inbox.isLiveSnapshotReady(for: store))
        XCTAssertTrue(monitor.hasSynced)
        let firstSync = monitor.lastSyncedAt
        XCTAssertNotNil(firstSync)

        let invalidated = Mutex(false)
        withObservationTracking {
            _ = WorkInboxState(cache: cache, store: store)
            _ = inbox.isLiveSnapshotReady(for: store)
            _ = monitor.hasSynced
        } onChange: {
            invalidated.withLock { $0 = true }
        }
        await inbox.refresh(store: store, silent: true)
        await monitor.poll(store)
        XCTAssertEqual(bridge.commands.map { $0["command"].string },
                       ["mobile:inbox", "mobile:bot-snapshot", "mobile:inbox", "mobile:bot-snapshot"])
        XCTAssertEqual(inbox.activeSnapshot(for: store)?.updatedAt, stamps[1])
        XCTAssertNotEqual(monitor.lastSyncedAt, firstSync)
        XCTAssertEqual(WorkInboxState(cache: cache, store: store).key, initial.key)
        XCTAssertEqual(WorkInboxState(cache: cache, store: store).phase, .empty)
        XCTAssertFalse(invalidated.withLock { $0 })

        store.detach()
        inbox.syncClientIfNeeded(store)
        SessionTitleStore.shared.syncConnectionIfNeeded(store)
        await monitor.poll(store)
        XCTAssertTrue(invalidated.withLock { $0 })
        XCTAssertFalse(inbox.hasLiveSnapshot)
        XCTAssertFalse(monitor.hasSynced)
    }

    func testBotBadgeRespectsWaitingRunningReplyAndUnreadPriority() {
        let fixture: JSONValue = [
            "conversations": [["id": "a"], ["id": "b"], ["id": "c"], ["id": "d"], ["id": "e"],
                              ["id": "f", "unreadCount": 2], ["id": "g", "unread": true]],
            "executions": [
                ["conversationId": "a", "state": "running"], ["conversationId": "a", "state": "waiting_approval"],
                ["conversationId": "b", "state": "verifying"], ["conversationId": "c", "state": "waiting_user", "waitingFor": "paused"],
                ["conversationId": "g", "state": "waiting_user"]
            ],
            "replying": [["conversationId": "d"]],
            "threads": [["parentId": "b", "status": "waiting"], ["parentId": "d", "status": "waiting"],
                        ["parentId": "e", "status": "waiting"]]
        ]
        let expected = fixture["conversations"].array.count { chat in
            if chat["unread"].bool || (chat["unreadCount"].number ?? 0) > 0 { return true }
            if case .needsYou = BotMonitor.status(fixture, chat["id"].string ?? "") { return true }
            return false
        }
        XCTAssertEqual(expected, 4)
        XCTAssertEqual(HomeBadgeCounts.botUpdates(in: fixture), expected)
        XCTAssertEqual(HomeBadgeCounts.botUpdates(in: ["needsYou": [["kind": "session", "botId": "a"]]]), 0)
        XCTAssertEqual(HomeBadgeCounts.botUpdates(in: ["threads": [["unread": true]]]), 1)
    }

    func testBotOrderUsesLastMessageAndPinnedPriority() async {
        let bots = ["a", "b", "c", "d"].map { Bot(id: $0, name: $0, symbol: "cpu", responsibility: $0 == "d" ? "Audit" : "", hostIDs: []) }
        let messages = [("a", 20), ("c", 10), ("a", 1)].map { id, value in
            ChatMessage(id: String(value), botID: id, author: .bot, text: id, createdAt: Date(timeIntervalSince1970: Double(value)))
        }
        let rows = await LocalBotListInput(bots: bots, messages: messages, pinnedIDs: ["b"], query: "").rows()
        XCTAssertEqual(rows.map(\.id), ["b", "c", "a", "d"])
        XCTAssertEqual(rows[2].last?.id, "1")
        let filtered = await LocalBotListInput(bots: bots, messages: messages, pinnedIDs: [], query: " audit ").rows()
        XCTAssertEqual(filtered.map(\.id), ["d"])
    }

    func testWorkspaceGroupingKeepsRepoDirectoryAndPagerOrder() async throws {
        let tree = await WorkspaceTree.build(source())
        XCTAssertEqual(tree.hosts.map(\.id), ["a", "b"])
        let a = try XCTUnwrap(tree.hosts.first)
        XCTAssertEqual(a.repos.map(\.id), ["/repo", "~"])
        XCTAssertEqual(a.repos.first?.directories, ["/repo/.worktrees/topic", "/repo"])
        XCTAssertEqual(a.siblings, ["run", "wait", "plain", "idle"])
        let entries = try XCTUnwrap(a.repos.first?.entries["/repo/.worktrees/topic"])
        XCTAssertEqual(entries.map(\.id), ["run", "plain"])
        XCTAssertEqual(entries.first?.tasks.map(\.id), ["new", "old"])
        XCTAssertEqual(tree.unassigned.map(\.id), ["orphan"])
        XCTAssertEqual(tree.hosts.last?.siblings, ["remote"])
    }

    func testWorkspaceSearchByHostTaskAndUnassignedTitle() async {
        let host = await WorkspaceTree.build(source(" REMOTE.EXAMPLE "))
        XCTAssertEqual(host.hosts.map(\.id), ["b"])
        let task = await WorkspaceTree.build(source("codex"))
        XCTAssertEqual(task.hosts.first?.siblings, ["run"])
        XCTAssertEqual(task.hosts.first?.repos.first?.entries["/repo/.worktrees/topic"]?.first?.tasks.map(\.id), ["old"])
        let detached = await WorkspaceTree.build(source("独立"))
        XCTAssertTrue(detached.hosts.isEmpty)
        XCTAssertEqual(detached.unassigned.map(\.id), ["orphan"])
    }

    func testFeedSortsAndDoesNotReviveHiddenLinkedSessions() async {
        let all = await FeedListInput(source: source(), filter: .all, hostID: nil, focusIDs: []).sections()
        XCTAssertEqual(all.attention.map(\.id), ["approval"])
        XCTAssertEqual(all.active.map(\.id), ["task.orphan", "task.new", "task.old", "session.plain", "session.remote"])
        XCTAssertEqual(all.activeSessionIDs, ["run", "plain"])
        XCTAssertEqual(all.settled.map(\.id), ["task.done", "session.idle"])
        XCTAssertTrue(all.waitingSessions.isEmpty)
        let working = await FeedListInput(source: source(), filter: .working, hostID: "a", focusIDs: []).sections()
        XCTAssertEqual(working.active.map(\.id), ["task.new", "task.old", "session.plain"])
        let focus = await FeedListInput(source: source(), filter: .focused, hostID: nil, focusIDs: ["done", "approval", "old"]).sections()
        XCTAssertEqual(focus.active.map(\.id), ["task.old"])
        XCTAssertEqual(focus.attention.map(\.id), ["approval"])
        XCTAssertEqual(focus.settled.map(\.id), ["task.done"])
        let search = await FeedListInput(source: source("codex"), filter: .all, hostID: nil, focusIDs: []).sections()
        XCTAssertEqual(search.active.map(\.id), ["task.old"])
    }

    func testBoardStageCountsAndFocusPreserveStoreSemantics() async {
        let stage = await TaskBoardInput(source: source(), hostID: "a", stageID: "dev", focusIDs: nil).rows()
        XCTAssertEqual(stage.tasks.map(\.id), ["old", "new"])
        XCTAssertEqual(stage.stageCounts, ["dev": 2, "review": 1])
        XCTAssertEqual(stage.siblings, ["run"])
        let focus = await TaskBoardInput(source: source(), hostID: "a", stageID: "dev", focusIDs: ["done", "approval", "missing"]).rows()
        XCTAssertEqual(focus.tasks.map(\.id), ["done", "approval"])
        XCTAssertEqual(focus.siblings, ["wait"])
    }

    func testListSourceIgnoresBotMessagesAndTracksSessionEdits() {
        var value = snapshot()
        let connection = UUID()
        let original = WorkspaceListSource(snapshot: value, connection: connection)
        value.messages.append(ChatMessage(id: "x", botID: "a", author: .user, text: "hello", createdAt: .now))
        XCTAssertEqual(original, WorkspaceListSource(snapshot: value, connection: connection))
        XCTAssertNotEqual(original, WorkspaceListSource(snapshot: value, connection: UUID()))
        value.sessions[0].name = "renamed"
        XCTAssertNotEqual(original, WorkspaceListSource(snapshot: value, connection: connection))
    }

    private func source(_ query: String = "") -> WorkspaceListSource {
        WorkspaceListSource(snapshot: snapshot(), connection: UUID(), query: query)
    }

    private func snapshot() -> WorkspaceSnapshot {
        let hosts = [
            Host(id: "a", name: "Local", address: "mac", username: "dev", port: 22, online: true),
            Host(id: "b", name: "Other", address: "remote.example", username: "dev", port: 22, online: false)
        ]
        let sessions = [
            TerminalSession(id: "run", hostID: "a", name: "Compile", kind: .tmux, directory: "/repo/.worktrees/topic///",
                            state: "working", preview: "Embedded needle", lastActivityAt: "2026-01-02T09:00:00Z"),
            TerminalSession(id: "idle", hostID: "a", name: "Spare", kind: .tmux, directory: " ", state: "idle"),
            TerminalSession(id: "wait", hostID: "a", name: "Review", kind: .tmux, directory: "/repo/", state: "waiting_permission",
                            lastActivityAt: "2026-01-02T10:00:00.000Z"),
            TerminalSession(id: "plain", hostID: "a", name: "Logs", kind: .tmux, directory: "/repo/.worktrees/topic", state: "working"),
            TerminalSession(id: "remote", hostID: "b", name: "Compile", kind: .tmux, directory: "/repo", state: "working")
        ]
        func task(_ id: String, _ session: String?, _ seconds: Double) -> WorkTask {
            WorkTask(id: id, title: id == "orphan" ? "独立" : id, stageID: session == "run" ? "dev" : "review", sessionID: session,
                     assistant: id == "old" ? "Codex" : "", updatedAt: Date(timeIntervalSince1970: seconds), note: "",
                     completed: id == "done", repo: id == "new" ? " /repo/ " : nil)
        }
        let tasks = [task("old", "run", 1), task("new", "run", 2), task("approval", "wait", 3),
                     task("done", "remote", 4), task("orphan", nil, 5)]
        return WorkspaceSnapshot(hosts: hosts, stages: [], tasks: tasks, sessions: sessions, bots: [], messages: [])
    }

    func testCommandPaletteKeepsRecentIDsFirstAndFillsByActivity() async {
        let recent = await CommandPaletteResults.search(term: "", snapshot: snapshot(), recentIDs: ["idle", "missing", "idle"])
        XCTAssertEqual(recent.recent.map(\.id), ["idle", "wait", "run", "plain", "remote"])
        let hits = await CommandPaletteResults.search(term: "comPILE", snapshot: snapshot(), recentIDs: [])
        XCTAssertEqual(Set(hits.hits.map(\.id)), ["session:run", "session:remote"])
        let projects = await CommandPaletteResults.search(term: "repo", snapshot: snapshot(), recentIDs: [])
        XCTAssertTrue(projects.hits.contains { $0.kind == "project" && $0.hostId == "b" })
    }

    func testPaletteMergesOutOfOrderResponsesAndRejectsOldSources() async throws {
        var results = CommandPaletteResults()
        let key = CommandPaletteResults.Key(term: "Compile", connection: UUID(), instance: nil)
        results.begin(key)
        let page = await CommandPaletteResults.search(term: key.term, snapshot: snapshot(), recentIDs: [])
        let remote = GlobalSearchHit(id: "session:run", kind: "session", title: "From Mac", subtitle: "", score: 1)
        let message = GlobalSearchHit(id: "message:1", kind: "message", title: "Found", subtitle: "", score: 10)
        results.updateRemote([remote, message], for: key)
        results.updateLocal(page, for: key)
        XCTAssertEqual(results.groups["session"]?.count, 2)
        XCTAssertTrue(results.groups["session"]?.contains(remote) == true)
        XCTAssertEqual(results.groups["message"], [message])
        let next = CommandPaletteResults.Key(term: key.term, connection: UUID(), instance: nil)
        results.begin(next)
        results.updateRemote([message], for: key)
        results.updateLocal(page, for: key)
        XCTAssertTrue(results.groups.isEmpty)
        XCTAssertFalse(results.localReady)
        results.updateLocal(page, for: next)
        results.updateRemote([], for: next, failed: true)
        XCTAssertTrue(results.remoteFailed)
        XCTAssertEqual(results.groups["session"]?.count, 2)
    }

    func testArchiveSearchScopesByIDAndAcceptsPreviewAndDirectory() async {
        let sessions = snapshot().sessions
        for query in ["NEEDLE", "topic", "compile", ""] {
            let rows = await ArchivedSessionsSheet.Search(connection: UUID(), query: query,
                                                         archivedIDs: ["run", "deleted"], sessions: sessions).matches()
            XCTAssertEqual(rows.map(\.id), ["run"])
        }
    }

    func testSplitRatioClampsAtBothEnds() {
        XCTAssertEqual(SplitDivider.ratio(start: 0.5, translation: 80, available: 800), 0.6, accuracy: 1e-6)
        XCTAssertEqual(SplitDivider.ratio(start: 0.5, translation: -800, available: 800), SplitWorkspaceLayoutPrefs.minRatio)
        XCTAssertEqual(SplitDivider.ratio(start: 0.5, translation: 800, available: 0), SplitWorkspaceLayoutPrefs.maxRatio)
    }

    func testThemeTerminalIndependenceAgentAndProjectTints() {
        let light = Palette(dark: false, terminalDark: true)
        XCTAssertEqual(light.background, Color(hex: 0xffffff))
        XCTAssertEqual(light.terminalBackground, Color(hex: 0x000000))
        XCTAssertEqual(light.toolbarIcon, Palette(dark: true).ink2)
        XCTAssertNotEqual(light, Palette(dark: false))
        for palette in [light, Palette(dark: true)] {
            XCTAssertEqual(palette.accent, palette.ink)
            XCTAssertEqual(palette.link, palette.ink)
            XCTAssertEqual(palette.bubble, palette.fill)
            XCTAssertEqual(ProjectIconColor.purple.swiftUIColor(palette: palette), palette.diffBadge)
            XCTAssertEqual(ProjectIconColor.orange.swiftUIColor(palette: palette), palette.working)
            XCTAssertEqual(MoshiAgentBrandIcon.spec(for: " Claude-Code\n", palette: palette).glyph, .asset("agent-claude"))
            XCTAssertEqual(MoshiAgentBrandIcon.spec(for: "OpenAI", palette: palette).color, palette.ink)
            XCTAssertEqual(MoshiAgentBrandIcon.spec(for: nil, palette: palette).glyph, .system("terminal"))
            XCTAssertEqual(MoshiAgentBrandIcon.spec(for: "AGY", palette: palette).glyph,
                           .colorAsset("agent-antigravity-color", fallbackAsset: "agent-antigravity-outline"))
        }
        XCTAssertTrue(AgentActivity("waiting_permission").isActive)
        XCTAssertTrue(AgentActivity("connecting").isActive)
        XCTAssertFalse(AgentActivity("disconnected").isActive)
        XCTAssertTrue(snapshot().hosts[0].isMac(macName: "local"))
        XCTAssertFalse(snapshot().hosts[1].isMac(macName: "local"))
        var environment = EnvironmentValues()
        environment.eloLanguage = .en
        XCTAssertEqual(AppLanguage.system.localizedTitle(in: environment.eloLanguage), "System")
        environment.eloLanguage = .zhHans
        XCTAssertEqual(AppLanguage.system.localizedTitle(in: environment.eloLanguage), "跟随系统")
    }

    func testSessionDatesDetailFallbackAndModelLabels() throws {
        let date = try XCTUnwrap(SessionTimestamp.parse("2026-01-02T09:00:00.000Z"))
        XCTAssertEqual(SessionTimestamp.parse("2026-01-02T09:00:00Z"), date)
        XCTAssertNil(SessionTimestamp.parse("invalid"))
        XCTAssertEqual(SessionTimestamp.relativeTime(date, now: date.addingTimeInterval(-60)), "刚刚")
        XCTAssertEqual(SessionTimestamp.relativeTime(date, now: date.addingTimeInterval(3600)), "1h")
        XCTAssertEqual(SessionTimestamp.relativeTime(date, now: date.addingTimeInterval(86400)), "1d")
        let item = try XCTUnwrap(WorkspaceTopology(snapshot: snapshot(), preferences: Preferences()).sessionsByID["run"])
        XCTAssertTrue(item.detailLine(request: " \n Need   approval ").hasSuffix("Need approval"))
        XCTAssertTrue(item.detailLine(request: "Compile").hasSuffix("Embedded needle"))
        XCTAssertEqual(InboxSummaryCardRow.formatModelLabel(" claude-sonnet-4-6-20260101 "), "Sonnet 4.6")
        XCTAssertEqual(InboxSummaryCardRow.formatModelLabel("gemini-2.5-pro-preview"), "Gemini 2.5 Pro")
        XCTAssertNil(InboxSummaryCardRow.formatModelLabel("   "))
    }
}

extension W06NavigationHomeOptTests {
    private func item(_ id: String, host: String = "a", session: String = "s",
                      source: String? = nil, state: String = "completed") throws -> MobileInboxItem {
        var object: [String: Any] = [
            "threadKey": "thread", "eventId": id, "bucket": "inbox", "source": "session",
            "sessionId": session, "hostId": host, "title": "Session", "agentType": " Codex ",
            "state": state, "priority": 0, "timestamp": 1, "unread": true, "bell": false,
            "archived": false, "actions": ["open"]
        ]
        if let source {
            object["summarySource"] = source
            object["summaryTitle"] = " inline "
        }
        return try JSONDecoder().decode(MobileInboxItem.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func testInlinePreviewHonorsAIAndEligibilityWithoutFetching() async throws {
        let store = WorkspaceStore()
        let loader = InboxPreviewLoader()
        let ai = try item("1", source: "llm")
        let rule = try item("2", source: "rule", state: "waiting")
        XCTAssertTrue(InboxPreviewLoader.isPreviewable(ai))
        XCTAssertFalse(InboxPreviewLoader.isAiEligible(rule))
        XCTAssertFalse(InboxPreviewLoader.isPreviewable(try item("3", host: "")))
        XCTAssertEqual(loader.resolvedPreview(for: ai, useAiSummary: true)?.title, "inline")
        XCTAssertNil(loader.resolvedPreview(for: ai, useAiSummary: false))
        for row in [ai, rule] {
            await loader.loadIfNeeded(item: row, store: store, useAiSummary: true) { _ in
                XCTFail("Matching inline summary should avoid a request")
                return MobileActivityPreview(available: false)
            }
        }
    }

    func testPreviewObserverDoesNotInvalidateAnotherEvent() async throws {
        let store = WorkspaceStore()
        let loader = InboxPreviewLoader()
        let first = try item("one")
        let second = try item("two")
        let changes = Mutex(0)
        withObservationTracking {
            _ = loader.resolvedPreview(for: first, useAiSummary: false)
            _ = loader.isLoading(for: first, useAiSummary: false)
        } onChange: {
            changes.withLock { $0 += 1 }
        }
        for row in [second, first] {
            await loader.loadIfNeeded(item: row, store: store, useAiSummary: false) { _ in
                MobileActivityPreview(available: true, title: row.eventId)
            }
            XCTAssertEqual(changes.withLock { $0 }, row.eventId == "one" ? 1 : 0)
        }
    }

    func testCancelledViewportWaiterSharesPreviewWithReappearingRow() async throws {
        let store = WorkspaceStore()
        let loader = InboxPreviewLoader()
        let row = try item("one")
        let gate = PreviewGate()
        let first = Task {
            await loader.loadIfNeeded(item: row, store: store, useAiSummary: false) { _ in
                await gate.pause()
                return MobileActivityPreview(available: true, title: "shared")
            }
        }
        await gate.waitUntilPaused()
        XCTAssertTrue(loader.isLoading(for: row, useAiSummary: true))
        first.cancel()
        let second = Task {
            await loader.loadIfNeeded(item: row, store: store, useAiSummary: false) { _ in
                XCTFail("Must join the in-flight request")
                return MobileActivityPreview(available: false)
            }
        }
        await Task.yield()
        gate.release()
        await second.value
        await first.value
        XCTAssertFalse(loader.isLoading(for: row, useAiSummary: false))
        XCTAssertEqual(loader.resolvedPreview(for: row, useAiSummary: false)?.title, "shared")
    }

    func testPreviewClearRejectsLateCompletionAndDetachHidesCache() async throws {
        let loader = InboxPreviewLoader()
        let store = WorkspaceStore()
        let row = try item("same")
        let gate = PreviewGate()
        let old = Task {
            await loader.loadIfNeeded(item: row, store: store, useAiSummary: false) { _ in
                await gate.pause()
                return MobileActivityPreview(available: true, title: "stale")
            }
        }
        await gate.waitUntilPaused()
        loader.clear()
        await loader.loadIfNeeded(item: row, store: store, useAiSummary: false) { _ in
            MobileActivityPreview(available: true, title: "fresh")
        }
        gate.release()
        await old.value
        XCTAssertEqual(loader.resolvedPreview(for: row, useAiSummary: false)?.title, "fresh")
        store.detach()
        XCTAssertNil(loader.resolvedPreview(for: row, useAiSummary: false))
    }

    func testPreviewLRUAndIsolationAcrossHostsAndSessions() async throws {
        let loader = InboxPreviewLoader(maxEntries: 2)
        let store = WorkspaceStore()
        let a = try item("same")
        let b = try item("same", host: "b")
        let other = try item("same", session: "other")
        for row in [a, b, a, other] {
            await loader.loadIfNeeded(item: row, store: store, useAiSummary: false) { _ in
                MobileActivityPreview(available: true, title: row.sessionId)
            }
        }
        XCTAssertEqual(loader.resolvedPreview(for: a, useAiSummary: false)?.title, "s")
        XCTAssertNil(loader.resolvedPreview(for: b, useAiSummary: false))
        XCTAssertEqual(loader.resolvedPreview(for: other, useAiSummary: false)?.title, "other")
    }

    func testPreviewFallbackCooldownResetAndUnavailableSuppression() async throws {
        let store = WorkspaceStore()
        let loader = InboxPreviewLoader(maxAiFallbackRetries: 1, aiFallbackRetryCooldown: .zero)
        let row = try item("one")
        let unavailable = try item("unavailable")
        var attempts = 0
        for _ in 0..<10 {
            await loader.loadIfNeeded(item: row, store: store, useAiSummary: true) { wantAI in
                XCTAssertTrue(wantAI)
                attempts += 1
                return MobileActivityPreview(available: true, title: "fallback", summarySource: .rule)
            }
            await loader.loadIfNeeded(item: unavailable, store: store, useAiSummary: false) { _ in
                attempts += 1
                return MobileActivityPreview(available: false)
            }
        }
        XCTAssertEqual(attempts, 2)
        XCTAssertEqual(loader.resolvedPreview(for: row, useAiSummary: true)?.title, "fallback")
        loader.resetAiFallbackCooldowns()
        await loader.loadIfNeeded(item: row, store: store, useAiSummary: true) { _ in
            MobileActivityPreview(available: true, title: "ai", summarySource: .llm)
        }
        XCTAssertEqual(loader.resolvedPreview(for: row, useAiSummary: true)?.title, "ai")
        XCTAssertEqual(loader.resolvedPreview(for: row, useAiSummary: false)?.title, "fallback")
    }
}

@MainActor private final class PreviewGate {
    private var started: CheckedContinuation<Void, Never>?
    private var paused: CheckedContinuation<Void, Never>?

    func pause() async {
        await withCheckedContinuation { continuation in
            paused = continuation
            started?.resume()
            started = nil
        }
    }

    func waitUntilPaused() async {
        if paused == nil { await withCheckedContinuation { started = $0 } }
    }

    func release() {
        paused?.resume()
        paused = nil
    }
}

/// Script Mac replies while exercising the real inbox, bot and session command paths.
final class WorkCommandFixture: Sendable {
    struct Reply: Encodable {
        var workspace: WorkspaceSnapshot = .empty
        let result: JSONValue
    }

    private final class EmptyDisk: WorkspacePersistence {
        func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
        func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
    }

    private let received = Mutex<[JSONValue]>([])
    var commands: [JSONValue] { received.withLock { $0 } }

    @MainActor func connect(workspace: WorkspaceSnapshot = .empty, capabilities: [String],
                            replies: [Reply]) async throws -> WorkspaceStore {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let responses = try replies.map { reply in
            let body = try encoder.encode(reply)
            return Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
        }
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "phone")
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection { request in
                guard let end = request.range(of: Data("\r\n\r\n".utf8)),
                      let body = try? JSONDecoder().decode(JSONValue.self, from: request[end.upperBound...])
                else { return Data() }
                return self.received.withLock { commands in
                    let index = commands.count
                    commands.append(body)
                    return responses.indices.contains(index) ? responses[index] : Data()
                }
            }
        }
        let store = WorkspaceStore()
        try await store.connect(to: MacClient(credentials: credentials, requestTimeout: 1, transport: transport),
                                persistence: EmptyDisk())
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Fixture", version: "test", protocol: 1,
                                capabilities: capabilities)
        })
        return store
    }
}
