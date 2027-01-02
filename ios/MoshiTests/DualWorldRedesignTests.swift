import CryptoKit
import Foundation
import Observation
import SwiftUI
import Synchronization
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class DualWorldRedesignTests: XCTestCase {
    // MARK: - Navigation

    func testSwitchWorldResetsRootsAndOverlaysAndRespectsDrawerPolicy() {
        let nav = NavigationCoordinator()
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.workRootPage, .home)
        nav.openWorkBoard(column: .running)
        nav.openFullSettings(initialRoute: .usage)
        nav.showQuotaSheet = true
        nav.drawerOpen = true

        nav.switchWorld(.chat)
        XCTAssertEqual(nav.world, .chat)
        XCTAssertEqual(nav.selectedTab, .chat)
        XCTAssertEqual(nav.workRootPage, .home)
        XCTAssertFalse(nav.homeShowsBoard)
        XCTAssertFalse(nav.showFullSettings)
        XCTAssertTrue(nav.fullSettingsPath.isEmpty)
        XCTAssertFalse(nav.showQuotaSheet)
        XCTAssertTrue(nav.drawerOpen)

        nav.openDailyChat("day")
        nav.openFullSearch()
        nav.drawerOpen = true
        nav.switchWorld(.work, keepDrawer: false)
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.selectedTab, .feed)
        XCTAssertNil(nav.activeDailyChatID)
        XCTAssertFalse(nav.showFullSearch)
        XCTAssertFalse(nav.drawerOpen)
    }

    func testReselectingWorldPopsOnlyItsOwnStack() {
        let nav = NavigationCoordinator(compact: false)
        nav.openServer("local")
        nav.push(.dailyChat(chatID: "day"))
        nav.drawerOpen = true
        nav.switchWorld(.chat)
        XCTAssertNil(nav.activeDailyChatID)
        XCTAssertTrue(nav.chatPath.isEmpty)
        XCTAssertEqual(nav.feedPath, [.server(hostID: "local")])
        XCTAssertFalse(nav.drawerOpen)

        nav.push(.dailyChat(chatID: "next"))
        nav.switchWorld(.work)
        XCTAssertEqual(nav.feedPath, [.server(hostID: "local")])
        nav.drawerOpen = true
        nav.switchWorld(.work)
        XCTAssertTrue(nav.feedPath.isEmpty)
        XCTAssertEqual(nav.chatPath, [.dailyChat(chatID: "next")])
        XCTAssertFalse(nav.drawerOpen)
    }

    func testWorkRootsAndLegacyPendingBoardPreserveHostScope() {
        let nav = NavigationCoordinator()
        nav.setSoloHost("cloud")
        nav.openServer("cloud")
        nav.openDailyChat("day")
        nav.drawerOpen = true
        nav.openWorkBoard(column: .running)
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.workRootPage, .board)
        XCTAssertEqual(nav.selectedTab, .feed)
        XCTAssertTrue(nav.feedPath.isEmpty)
        XCTAssertTrue(nav.homeShowsBoard)
        XCTAssertFalse(nav.drawerOpen)
        XCTAssertEqual(nav.boardColumn, .running)

        nav.openDailyChat("day")
        nav.openWorkHome()
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.selectedTab, .feed)
        XCTAssertEqual(nav.workRootPage, .home)
        XCTAssertFalse(nav.homeShowsBoard)
        nav.openWorkBoard()
        XCTAssertEqual(nav.boardColumn, .running)

        nav.openBotConversation("review")
        nav.openDailyChat("day")
        nav.openFullSearch()
        nav.openPendingBoard()
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.workRootPage, .board)
        XCTAssertTrue(nav.homeShowsBoard)
        XCTAssertEqual(nav.boardColumn, .waiting)
        XCTAssertEqual(nav.selectedTab, .feed)
        XCTAssertEqual(nav.soloHostID, "cloud")
        XCTAssertEqual(nav.botPath, [.chat(conversationID: "review")])
        XCTAssertFalse(nav.showFullSearch)
    }

    func testFullScreenOverlaysAndSeparateDailyChatAndBotRoutes() {
        let nav = NavigationCoordinator()
        nav.push(.dailyChat(chatID: "old"))
        nav.drawerOpen = true
        nav.openFullSearch()
        XCTAssertTrue(nav.showFullSearch)
        XCTAssertFalse(nav.drawerOpen)
        XCTAssertEqual(nav.world, .chat)
        nav.openDailyChat("day")
        XCTAssertEqual(nav.activeDailyChatID, "day")
        XCTAssertEqual(nav.selectedTab, .chat)
        XCTAssertTrue(nav.chatPath.isEmpty)
        XCTAssertFalse(nav.showFullSearch)

        nav.drawerOpen = true
        nav.openFullSettings(initialRoute: .hosts)
        XCTAssertTrue(nav.showFullSettings)
        XCTAssertEqual(nav.fullSettingsPath, [.hosts])
        XCTAssertFalse(nav.drawerOpen)
        XCTAssertEqual(nav.world, .chat)
        nav.closeFullSettings()
        XCTAssertTrue(nav.fullSettingsPath.isEmpty)
        XCTAssertFalse(nav.showFullSettings)

        nav.openFullSearch()
        nav.openBotConversation("review")
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.workRootPage, .bots)
        XCTAssertEqual(nav.botPath, [.chat(conversationID: "review")])
        XCTAssertFalse(nav.showFullSearch)
        nav.openDailyChat(nil)
        XCTAssertEqual(nav.world, .chat)
        XCTAssertNil(nav.activeDailyChatID)
        nav.drawerOpen = true
        nav.openBotsList()
        XCTAssertEqual(nav.world, .work)
        XCTAssertEqual(nav.workRootPage, .bots)
        XCTAssertTrue(nav.botPath.isEmpty)
        XCTAssertFalse(nav.drawerOpen)
    }

    func testCreationFlowsEnterWorkAndClearStalePresentationState() {
        let nav = NavigationCoordinator()
        nav.openDailyChat("day")
        nav.drawerOpen = true
        let seed = SessionCreationPrefill(hostID: "cloud", directory: "/repo", prompt: "Review")
        nav.openNewWork(prefill: seed)
        XCTAssertEqual(nav.world, .work)
        XCTAssertTrue(nav.showNewWork)
        XCTAssertEqual(nav.newWorkPrefill, seed)
        XCTAssertFalse(nav.drawerOpen)
        nav.openWorkHome()
        XCTAssertFalse(nav.showNewWork)
        nav.openNewWork()
        XCTAssertNil(nav.newWorkPrefill)
        nav.switchWorld(.chat)
        XCTAssertFalse(nav.showNewWork)

        nav.drawerOpen = true
        nav.openNewBot()
        XCTAssertEqual(nav.world, .work)
        XCTAssertTrue(nav.showNewBot)
        XCTAssertFalse(nav.drawerOpen)
        nav.openBotConversation("created")
        XCTAssertFalse(nav.showNewBot)
        XCTAssertEqual(nav.botPath, [.chat(conversationID: "created")])
    }

    // MARK: - Sidebar

    func testProjectGroupsKeepHostIdentityAndCollapseIndependently() throws {
        let store = makeStore()
        let groups = SidebarGroupingEngine.buildGroups(
            topology: store.topology, macName: store.macName, groupBy: .project, sortBy: .recent, hideIdle: false
        )
        XCTAssertEqual(groups.map(\.id), ["ELO@local", "ELO@cloud", "Notes@ssh", "Docs@local"])
        XCTAssertEqual(groups.map(\.title), ["ELO", "ELO", "Notes", "Docs"])
        XCTAssertEqual(groups.map(\.hostKind), [.local, .cloud, .ssh, .local])
        XCTAssertEqual(groups.map(\.hostLabel), ["本机", "Build Cloud", "Atlas", "本机"])
        XCTAssertEqual(groups.map { $0.items.map(\.id) }, [["approval", "check"], ["publish"], ["notes"], ["docs"]])
        XCTAssertEqual(groups.map(\.hasWaiting), [true, false, false, false])
        XCTAssertEqual(groups.map(\.hasRunning), [true, true, false, false])
        for group in groups {
            for row in group.items {
                XCTAssertEqual("\(row.projectName)@\(row.hostID)", group.id)
                XCTAssertEqual(row.hostLabel, group.hostLabel)
                XCTAssertEqual(row.hostKind, group.hostKind)
            }
        }

        let defaults = try isolatedDefaults()
        let prefs = SidebarPreferencesStore(defaults: defaults)
        XCTAssertEqual(prefs.groupBy, .project)
        XCTAssertEqual(prefs.sortBy, .recent)
        XCTAssertFalse(prefs.hideIdle)
        prefs.toggleCollapsed("ELO@local")
        XCTAssertTrue(prefs.isCollapsed("ELO@local"))
        XCTAssertFalse(prefs.isCollapsed("ELO@cloud"))
        XCTAssertFalse(prefs.areAllCollapsed(in: groups))
        prefs.setGroupBy(.project)
        XCTAssertEqual(SidebarPreferencesStore(defaults: defaults).collapsedGroupIDs, ["ELO@local"])
        prefs.setAllCollapsed(true, in: groups)
        XCTAssertTrue(prefs.areAllCollapsed(in: groups))
        XCTAssertEqual(prefs.collapsedGroupIDs, Set(groups.map(\.id)))
        prefs.setAllCollapsed(false, in: groups)
        XCTAssertTrue(prefs.collapsedGroupIDs.isEmpty)
    }

    func testGroupingSortAndVisibilityPreferencesDriveTheDrawerAndPersist() throws {
        let defaults = try isolatedDefaults()
        let prefs = SidebarPreferencesStore(defaults: defaults)
        let store = makeStore()
        func groups(archived: Set<String> = []) -> [SidebarGroupModel] {
            SidebarGroupingEngine.buildGroups(
                topology: store.topology, macName: store.macName, groupBy: prefs.groupBy,
                sortBy: prefs.sortBy, hideIdle: prefs.hideIdle, archivedIDs: archived
            )
        }

        prefs.toggleCollapsed("ELO@local")
        prefs.setGroupBy(.host)
        XCTAssertTrue(prefs.collapsedGroupIDs.isEmpty)
        let hosts = groups()
        XCTAssertEqual(hosts.map(\.id), ["host:local", "host:cloud", "host:ssh"])
        XCTAssertEqual(hosts.map(\.title), ["此计算机", "Build Cloud", "Atlas"])
        XCTAssertEqual(hosts.map { $0.items.map(\.id) }, [["approval", "check", "docs"], ["publish"], ["notes"]])

        prefs.setAllCollapsed(true, in: hosts)
        prefs.setGroupBy(.status)
        XCTAssertTrue(SidebarPreferencesStore(defaults: defaults).collapsedGroupIDs.isEmpty)
        let statuses = groups()
        XCTAssertEqual(statuses.map(\.id), ["status:active", "status:idle"])
        XCTAssertTrue(statuses.allSatisfy { $0.hostKind == nil && $0.hostLabel.isEmpty })
        XCTAssertEqual(statuses.map { $0.items.map(\.id) }, [["approval", "publish", "check"], ["notes", "docs"]])

        prefs.hideIdle = true
        XCTAssertEqual(groups().map(\.id), ["status:active"])
        prefs.sortBy = .name
        XCTAssertEqual(groups().flatMap(\.items).map(\.title), ["approval", "check", "publish"])
        XCTAssertEqual(groups(archived: ["approval"]).flatMap(\.items).map(\.id), ["check", "publish"])
        prefs.toggleCollapsed("status:active")
        let restored = SidebarPreferencesStore(defaults: defaults)
        XCTAssertEqual(restored.groupBy, .status)
        XCTAssertEqual(restored.sortBy, .name)
        XCTAssertTrue(restored.hideIdle)
        XCTAssertEqual(restored.collapsedGroupIDs, ["status:active"])
        restored.setGroupBy(.project)
        XCTAssertTrue(restored.collapsedGroupIDs.isEmpty)
    }

    func testSidebarRowsUseSemanticSessionSummaryTitleInsteadOfWorktreeBranchName() throws {
        let host = MoshiCore.Host(id: "local", name: "Studio", address: "localhost", username: "dev", port: 22, online: true)
        let sessions = [
            TerminalSession(
                id: "s-summary", hostID: "local", name: "ELO-0b0ada9d", kind: .tmux,
                directory: "/Users/dev/.moshi/worktrees/ELO-0b0ada9d", state: "running",
                lastActivityAt: now.ISO8601Format(), title: "修复 iOS 侧边栏会话标题"
            ),
            TerminalSession(
                id: "s-fallback", hostID: "local", name: "claude-review", kind: .tmux,
                directory: "/Users/dev/.moshi/worktrees/ELO-2dcb084e", state: "idle",
                lastActivityAt: now.addingTimeInterval(-60).ISO8601Format(), title: "   "
            )
        ]
        let snapshot = WorkspaceSnapshot(hosts: [host], stages: [], tasks: [], sessions: sessions, bots: [], messages: [])
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: Preferences())

        let groups = SidebarGroupingEngine.buildGroups(
            topology: topology, macName: "Studio", groupBy: .project, sortBy: .recent, hideIdle: false
        )
        let items = groups.flatMap(\.items)
        XCTAssertEqual(items.map(\.id), ["s-summary", "s-fallback"])
        XCTAssertEqual(items.map(\.title), ["修复 iOS 侧边栏会话标题", "claude-review"])
        XCTAssertNotEqual(items[0].title, "0b0ada9d")
        XCTAssertNotEqual(items[1].title, "2dcb084e")

        let sortedByName = SidebarGroupingEngine.buildGroups(
            topology: topology, macName: "Studio", groupBy: .project, sortBy: .name, hideIdle: false
        ).flatMap(\.items)
        // The order of Han and Latin scripts depends on the simulator's locale.
        let expected = ["claude-review", "修复 iOS 侧边栏会话标题"].sorted {
            $0.localizedCaseInsensitiveCompare($1) == .orderedAscending
        }
        XCTAssertEqual(sortedByName.map(\.title), expected)

        // Prefetched titleOverrides fill in semantic titles for older Mac hosts without snapshot `title`,
        // while direct `session.title` still wins when present.
        let withOverrides = SidebarGroupingEngine.buildGroups(
            topology: topology, macName: "Studio", groupBy: .project, sortBy: .recent, hideIdle: false,
            titleOverrides: ["s-summary": "不应该覆盖直接标题", "s-fallback": "排查数据库慢查询"]
        ).flatMap(\.items)
        XCTAssertEqual(withOverrides.map(\.title), ["修复 iOS 侧边栏会话标题", "排查数据库慢查询"])

        // Rule-based opening-prompt title extraction mirrors desktop SessionTitleService.
        let extracted = SessionTitleStore.extractTitle(fromEvents: [
            ["kind": "user", "text": "<environment_context>ignored</environment_context>"],
            ["kind": "user", "text": "继续"],
            ["kind": "user", "text": "请帮我把侧边栏会话名改成总结标题。\n/var/folders/v1/moshi-hub-images-501/img.png"],
        ])
        XCTAssertEqual(extracted, "把侧边栏会话名改成总结标题")

        // Rejected placeholder titles must fall back to the usable session name instead of leaking back.
        let placeholderSession = TerminalSession(
            id: "s-placeholder", hostID: "local", name: "claude-fix", kind: .tmux,
            directory: "/Users/dev/ELO", state: "idle", title: "Untitled"
        )
        XCTAssertEqual(SessionTitleStore.resolveTitle(session: placeholderSession), "claude-fix")

        // Ingesting a fresh inbox snapshot updates titles and bumps revision independently of topology refreshes.
        let defaults = try isolatedDefaults()
        let titleStore = SessionTitleStore(defaults: defaults)
        let baseMs = now.timeIntervalSince1970 * 1_000
        let inbox = try MobileInboxSnapshot.parse([
            "badgeCount": .number(1),
            "updatedAt": .string(now.ISO8601Format()),
            "items": .array([[
                "threadKey": .string("session:s-fallback"), "eventId": .string("ev-1"),
                "bucket": .string("inbox"), "source": .string("session"),
                "hostId": .string("local"), "sessionId": .string("s-fallback"),
                "title": .string("claude-review"), "summaryTitle": .string("收件箱更新后的标题"),
                "state": .string("completed"), "priority": .number(3), "timestamp": .number(baseMs),
                "unread": .bool(true), "bell": .bool(false), "archived": .bool(false),
                "actions": .array([.string("open")])
            ]])
        ])
        let revBefore = titleStore.revision
        titleStore.ingestInbox(inbox)
        XCTAssertEqual(titleStore.titlesBySessionID["s-fallback"], "收件箱更新后的标题")
        XCTAssertGreaterThan(titleStore.revision, revBefore)
    }

    func testWorkInboxAndSidebarPreferNativeTitlesOverInboxSummaries() throws {
        let native = "Explain relay or node discovery feature"
        let summary = "核查 iOS 多设备中继直连功能"
        var snapshot = makeStore().snapshot
        snapshot.sessions = [
            .init(id: "relay", hostID: "local", name: "ELO-relay", kind: .tmux,
                  directory: "/ELO", state: "completed", title: native),
            .init(id: "legacy", hostID: "local", name: "ELO-legacy", kind: .tmux,
                  directory: "/ELO", state: "completed"),
            .init(id: "fallback", hostID: "local", name: "ELO-fallback", kind: .tmux,
                  directory: "/ELO", state: "completed", title: "Untitled")
        ]
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: Preferences())
        let inbox = try inboxSnapshot([
            inboxEvent("relay", title: summary),
            inboxEvent("legacy", title: "Older summary"),
            inboxEvent("fallback", title: "Review deployment")
        ])
        let overrides = ["relay": "Stale cached title", "legacy": "Check host connectivity"]
        let work = WorkHomeEngine.buildInbox(
            inboxSnapshot: inbox, topology: topology, isRemote: true, macName: "Studio",
            botSnapshot: [:], botStatuses: [:], localBots: [], localMessages: [], titleOverrides: overrides, now: now
        )
        let sidebar = SidebarGroupingEngine.buildGroups(
            topology: topology, macName: "Studio", groupBy: .project, sortBy: .recent, hideIdle: false,
            titleOverrides: overrides
        ).flatMap(\.items)

        XCTAssertEqual(work.inbox.first { $0.sessionID == "relay" }?.title, native)
        XCTAssertEqual(sidebar.first { $0.id == "relay" }?.title, native)
        XCTAssertEqual(work.inbox.first { $0.sessionID == "legacy" }?.title, "Check host connectivity")
        XCTAssertEqual(work.inbox.first { $0.sessionID == "fallback" }?.title, "Review deployment")
    }

    func testSessionTitleIngestionBatchesRevision() throws {
        let titles = SessionTitleStore(defaults: try isolatedDefaults())
        let snapshot = try inboxSnapshot([
            inboxEvent("a", title: "Review the plan"),
            inboxEvent("b", title: "Run the tests"),
            inboxEvent("c", title: "Update the docs")
        ])
        let before = titles.revision
        titles.ingestInbox(snapshot)
        XCTAssertEqual(titles.titlesBySessionID, ["a": "Review the plan", "b": "Run the tests", "c": "Update the docs"])
        XCTAssertEqual(titles.revision, before + 1)
        titles.ingestInbox(snapshot)
        XCTAssertEqual(titles.revision, before + 1)
    }

    func testWorktreeDetectionRejectsSyntheticMainAndUnlinkedDirectories() throws {
        let store = makeStore()
        let sessions = store.topology.sessionsByID
        let ordinary = try XCTUnwrap(sessions["notes"])
        XCTAssertEqual(ordinary.worktree?.branch, "main")
        XCTAssertFalse(SidebarGroupingEngine.isWorktreeSession(ordinary))
        XCTAssertTrue(SidebarGroupingEngine.isWorktreeSession(try XCTUnwrap(sessions["publish"])))

        var snapshot = store.snapshot
        snapshot.sessions = [
            TerminalSession(id: "hidden", hostID: "local", name: "Topic", kind: .tmux, directory: "/repo/.worktrees/topic"),
            TerminalSession(id: "home", hostID: "local", name: "Home", kind: .tmux, directory: "~")
        ]
        let other = WorkspaceTopology(snapshot: snapshot, preferences: Preferences()).sessionsByID
        XCTAssertTrue(SidebarGroupingEngine.isWorktreeSession(try XCTUnwrap(other["hidden"])))
        XCTAssertFalse(SidebarGroupingEngine.isWorktreeSession(try XCTUnwrap(other["home"])))
    }

    func testChatPartitionPreservesOrderWithoutSurfacingPromotedWorkTargets() {
        let recent = dailyChat("day", title: "ELO")
        let pinned = dailyChat("pinned", title: "Planning", pinned: true)
        let older = dailyChat("older", title: "Ideas")
        let secondPin = dailyChat("second", title: "Travel", pinned: true)
        let split = SidebarGroupingEngine.partitionDailyChats([recent, pinned, older, secondPin])
        XCTAssertEqual(split.pinned, [pinned, secondPin])
        XCTAssertEqual(split.recent, [recent, older])
    }

    // MARK: - Work home

    func testWorkHomePrioritizesWaitingThenInterleavesSessionsAndBotsByActivity() {
        let store = makeStore()
        let home = WorkHomeEngine.build(
            topology: store.topology, isRemote: true, macName: store.macName, botSnapshot: botSnapshot,
            botStatuses: BotMonitor.statuses(in: botSnapshot), localBots: store.snapshot.bots, localMessages: store.snapshot.messages, now: now
        )
        XCTAssertEqual(home.waitingCount, 1)
        XCTAssertEqual(home.active.map(\.target), [
            .session(id: "approval"), .botConversation(id: "review"), .session(id: "publish"), .session(id: "check")
        ])
        XCTAssertEqual(home.active.map(\.status), [.waiting, .running, .running, .running])
        XCTAssertEqual(home.active.map(\.isBot), [false, true, false, false])
        XCTAssertEqual(home.active.map(\.title), ["approval", "ELO Reviewer", "publish", "check"])
        XCTAssertEqual(home.active.map(\.metaMonoText), ["ELO · 本机", "Bot · 本机", "ELO · Build Cloud", "ELO · 本机"])
        XCTAssertEqual(home.active.map(\.timeText), ["2h", "2m", "5m", "30m"])
        XCTAssertEqual(home.idle.map(\.target), [.session(id: "notes"), .botConversation(id: "team"), .session(id: "docs")])
        XCTAssertEqual(home.idle.map(\.status), [.idle, .idle, .done])
        XCTAssertEqual(home.idle.map(\.timeText), ["1m", "15m", "1h"])
    }

    func testLocalHomeUsesLastMessageForIdleBotsAndExcludesArchivedSessions() {
        let store = makeStore()
        let home = WorkHomeEngine.build(
            topology: store.topology, isRemote: false, macName: store.macName, botSnapshot: botSnapshot,
            botStatuses: BotMonitor.statuses(in: botSnapshot), localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
            archivedSessionIDs: ["approval", "docs"], now: now
        )
        XCTAssertEqual(home.waitingCount, 0)
        XCTAssertEqual(home.active.map(\.id), ["session:publish", "session:check"])
        XCTAssertEqual(home.idle.map(\.id), ["session:notes", "bot:reviewer"])
        XCTAssertEqual(home.idle.last?.timeText, "2m")
    }

    func testRelativeTimeBoundariesClampFutureDatesAndHandleMissingActivity() {
        XCTAssertEqual(WorkHomeEngine.relativeTimeLabel(from: nil, now: now), "")
        let cases: [(TimeInterval, String)] = [
            (-60, "刚刚"), (0, "刚刚"), (59, "刚刚"), (60, "1m"), (3_599, "59m"),
            (3_600, "1h"), (86_399, "23h"), (86_400, "昨天"), (172_799, "昨天"), (172_800, "2天前")
        ]
        for (age, label) in cases {
            XCTAssertEqual(WorkHomeEngine.relativeTimeLabel(from: now.addingTimeInterval(-age), now: now),
                           label, "Activity was \(age) seconds ago")
        }
    }

    func testWorkInboxSeparatesInboxWorkingAndArchivedAndFiltersDailyChat() throws {
        let store = makeStore()
        let baseMs = now.timeIntervalSince1970 * 1_000
        let inboxJSON: JSONValue = [
            "badgeCount": .number(4),
            "updatedAt": .string(now.ISO8601Format()),
            "items": .array([
                [
                    "threadKey": .string("session:done-1"), "eventId": .string("ev-done"),
                    "bucket": .string("inbox"), "source": .string("session"),
                    "hostId": .string("mac"), "hostName": .string("My Mac"),
                    "sessionId": .string("done-1"), "title": .string("ui-polish"),
                    "directory": .string("/Users/me/ELO"), "state": .string("completed"),
                    "priority": .number(3), "timestamp": .number(baseMs - 30_000),
                    "unread": .bool(true), "bell": .bool(false), "archived": .bool(false),
                    "actions": .array([.string("open"), .string("markRead"), .string("archive")])
                ],
                [
                    "threadKey": .string("session:fail-1"), "eventId": .string("ev-fail"),
                    "bucket": .string("inbox"), "source": .string("session"),
                    "hostId": .string("cloud"), "hostName": .string("Build Cloud"),
                    "sessionId": .string("fail-1"), "title": .string("db-migrate"),
                    "directory": .string("/srv/database"), "state": .string("failed"),
                    "priority": .number(2), "timestamp": .number(baseMs - 600_000),
                    "unread": .bool(true), "bell": .bool(false), "archived": .bool(false),
                    "actions": .array([.string("open"), .string("archive")])
                ],
                [
                    "threadKey": .string("session:approval"), "eventId": .string("ev-wait"),
                    "bucket": .string("inbox"), "source": .string("session"),
                    "hostId": .string("mac"), "hostName": .string("My Mac"),
                    "sessionId": .string("approval"), "title": .string("release-check"),
                    "directory": .string("/Users/me/ELO"), "state": .string("waiting"),
                    "waitingKind": .string("permission"), "priority": .number(0),
                    "timestamp": .number(baseMs - 120_000), "unread": .bool(false),
                    "bell": .bool(false), "archived": .bool(false),
                    "actions": .array([.string("open")])
                ],
                [
                    "threadKey": .string("daily-chat:day-1"), "eventId": .string("ev-chat"),
                    "bucket": .string("inbox"), "source": .string("daily_chat"),
                    "chatId": .string("day-1"), "title": .string("Daily Chat Must Not Leak"),
                    "state": .string("waiting"), "waitingKind": .string("permission"),
                    "priority": .number(0), "timestamp": .number(baseMs),
                    "unread": .bool(false), "bell": .bool(false), "archived": .bool(false),
                    "actions": .array([.string("open")])
                ],
                [
                    "threadKey": .string("session:publish"), "eventId": .string("ev-work"),
                    "bucket": .string("working"), "source": .string("session"),
                    "hostId": .string("cloud"), "hostName": .string("Build Cloud"),
                    "sessionId": .string("publish"), "title": .string("publish"),
                    "directory": .string("/Users/me/ELO"), "state": .string("running"),
                    "priority": .number(0), "timestamp": .number(baseMs - 60_000),
                    "unread": .bool(false), "bell": .bool(false), "archived": .bool(false),
                    "actions": .array([.string("open")])
                ],
                [
                    "threadKey": .string("session:settled-1"), "eventId": .string("ev-settled"),
                    "bucket": .string("settled"), "source": .string("session"),
                    "hostId": .string("mac"), "hostName": .string("My Mac"),
                    "sessionId": .string("settled-1"), "title": .string("old-fix"),
                    "directory": .string("/Users/me/ELO"), "state": .string("completed"),
                    "priority": .number(4), "timestamp": .number(baseMs - 90_000_000),
                    "unread": .bool(false), "bell": .bool(false), "archived": .bool(true),
                    "actions": .array([.string("open"), .string("unarchive")])
                ]
            ])
        ]
        let snapshot = try MobileInboxSnapshot.parse(inboxJSON)
        let statuses = BotMonitor.statuses(in: botSnapshot)
        let projection = WorkHomeEngine.buildInbox(
            inboxSnapshot: snapshot, topology: store.topology, isRemote: true, macName: store.macName,
            botSnapshot: botSnapshot, botStatuses: statuses, localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
            now: now
        )

        // Daily Chat is strictly filtered out of Work world.
        XCTAssertFalse(projection.inbox.contains { $0.id == "daily-chat:day-1" })
        // Inbox sorted by priority: waiting approval -> failed -> completed.
        XCTAssertEqual(projection.inbox.map(\.id), ["session:approval", "session:fail-1", "session:done-1"])
        XCTAssertEqual(projection.inbox.map(\.statusLabel), ["等批准", "失败", "已完成"])
        XCTAssertEqual(projection.inbox.map(\.tone), [.waiting, .failed, .completed])
        XCTAssertTrue(projection.inbox.allSatisfy(\.canArchive))

        // Working holds running workers only (never archiveable while running).
        XCTAssertTrue(projection.working.contains { $0.id == "session:publish" && $0.statusLabel == "工作中" && !$0.canArchive })
        XCTAssertTrue(projection.working.contains { $0.id == "bot:review" && $0.statusLabel == "工作中" })

        // Settled / archived items land in archived and expose unarchive when supported.
        let settled = try XCTUnwrap(projection.archived.first { $0.id == "session:settled-1" })
        XCTAssertEqual(settled.statusLabel, "已归档")
        XCTAssertTrue(settled.canUnarchive)

        // Local archive mark moves an inbox item to archived; a newer eventId resurfaces it automatically.
        let archivedLocally = WorkHomeEngine.buildInbox(
            inboxSnapshot: snapshot, topology: store.topology, isRemote: true, macName: store.macName,
            botSnapshot: botSnapshot, botStatuses: statuses, localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
            localArchivedEvents: ["session:done-1": "ev-done"], now: now
        )
        XCTAssertFalse(archivedLocally.inbox.contains { $0.id == "session:done-1" })
        XCTAssertTrue(archivedLocally.archived.contains { $0.id == "session:done-1" && $0.canUnarchive })

        let resurfaced = WorkHomeEngine.buildInbox(
            inboxSnapshot: snapshot, topology: store.topology, isRemote: true, macName: store.macName,
            botSnapshot: botSnapshot, botStatuses: statuses, localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
            localArchivedEvents: ["session:done-1": "ev-older"], now: now
        )
        XCTAssertTrue(resurfaced.inbox.contains { $0.id == "session:done-1" })
    }

    func testWorkInboxBackgroundRebuildKeepsReadyPhase() async throws {
        let store = makeStore()
        let cache = WorkProjectionCache(defaults: try isolatedDefaults())
        let initial = WorkInboxState(cache: cache, store: store)
        XCTAssertEqual(initial.phase, .connecting)
        await cache.inbox.prepare(initial.key, cache: cache, store: store)
        let loaded = WorkInboxState(cache: cache, store: store)
        XCTAssertEqual(loaded.phase, .active)
        XCTAssertFalse(try XCTUnwrap(loaded.projection).working.isEmpty)

        store.preferences.lastTerminalSessionID = "check"
        let pending = WorkInboxState(cache: cache, store: store)
        XCTAssertNotEqual(pending.key.home.workspace.topologyRevision, loaded.key.home.workspace.topologyRevision)
        XCTAssertEqual(cache.inbox.preparedKey, loaded.key)
        XCTAssertEqual(pending.projection, loaded.projection)
        XCTAssertEqual(pending.phase, .active)
        await cache.inbox.prepare(pending.key, cache: cache, store: store)
        XCTAssertEqual(WorkInboxState(cache: cache, store: store).phase, .active)
    }

    func testWorkInboxEquivalentProjectionReusesEntry() async throws {
        let store = makeStore()
        let cache = WorkProjectionCache(defaults: try isolatedDefaults())
        let first = WorkInboxProjectionCache.Key(cache: cache, store: store)
        await cache.inbox.prepare(first, cache: cache, store: store)
        let entry = try XCTUnwrap(cache.inbox.entry)
        let published = Mutex(false)
        withObservationTracking {
            _ = cache.inbox.entry
        } onChange: {
            published.withLock { $0 = true }
        }
        cache.updateArchive(["not-in-this-workspace"])
        let next = WorkInboxProjectionCache.Key(cache: cache, store: store)
        XCTAssertNotEqual(first, next)
        await cache.inbox.prepare(next, cache: cache, store: store)
        XCTAssertEqual(cache.inbox.preparedKey, next)
        XCTAssertEqual(cache.inbox.entry, entry)
        XCTAssertFalse(published.withLock { $0 })

        store.removeHost("cloud")
        let changed = WorkInboxProjectionCache.Key(cache: cache, store: store)
        await cache.inbox.prepare(changed, cache: cache, store: store)
        XCTAssertTrue(published.withLock { $0 })
        XCTAssertEqual(cache.inbox.entry?.key, changed)
        XCTAssertNotEqual(cache.inbox.entry?.value, entry.value)
    }

    func testWorkInboxRowPresentationEquality() throws {
        let original = try XCTUnwrap(inboxSnapshot([inboxEvent("s")]).items.first)
        let updated = try XCTUnwrap(inboxSnapshot([
            inboxEvent("s", summaryText: "New detail", searchText: "New keywords")
        ]).items.first)
        func label(_ event: MobileInboxItem, title: String = "Review", status: String = "已完成",
                   tone: WorkInboxItemTone = .completed, project: String = "ELO", host: String = "Studio",
                   time: String = "1m", offset: TimeInterval = 0, dimmed: Bool = false) -> WorkHomeRowLabel {
            let item = WorkInboxRowItem(
                id: event.threadKey, target: .session(id: "s"), title: title, projectLabel: project,
                hostLabel: host, tone: tone, statusLabel: status, timeText: time, sortDate: now.addingTimeInterval(offset),
                unread: false, priorityRank: 5, canArchive: true, canUnarchive: false, sessionID: "s", inboxItem: event
            )
            return WorkHomeRowLabel(item: item, dimmed: dimmed)
        }
        let row = label(original)
        XCTAssertNotEqual(original, updated)
        XCTAssertEqual(row, label(updated))
        XCTAssertEqual(row, label(original, time: "2m"))
        XCTAssertNotEqual(row, label(original, time: ""))
        XCTAssertNotEqual(row, label(original, title: "Revised"))
        XCTAssertNotEqual(row, label(original, status: "已归档"))
        XCTAssertNotEqual(row, label(original, tone: .failed))
        XCTAssertNotEqual(row, label(original, project: "Docs"))
        XCTAssertNotEqual(row, label(original, host: "Atlas"))
        XCTAssertNotEqual(row, label(original, offset: 1))
        XCTAssertNotEqual(row, label(original, dimmed: true))
    }

    func testWorkInboxStableOrderingForEqualDatesAndTitles() throws {
        let events = InboxBucket.allCases.flatMap { bucket in
            ["z", "a"].map { inboxEvent("\(bucket.rawValue)-\($0)", bucket: bucket) }
        }
        for order in [events, Array(events.reversed())] {
            let result = WorkHomeEngine.buildInbox(
                inboxSnapshot: try inboxSnapshot(order), topology: WorkspaceTopology(snapshot: .empty, preferences: Preferences()),
                isRemote: true, macName: "Studio", botSnapshot: [:], botStatuses: [:], localBots: [], localMessages: [], now: now
            )
            XCTAssertEqual(result.inbox.map(\.id), ["session:inbox-a", "session:inbox-z"])
            XCTAssertEqual(result.working.map(\.id), ["session:working-a", "session:working-z"])
            XCTAssertEqual(result.archived.map(\.id), ["session:settled-a", "session:settled-z"])
        }
    }

    func testWorkInboxFallbackCompletedArchiveRoundTrip() async throws {
        let doneID = UUID().uuidString
        let runningID = UUID().uuidString
        var snapshot = makeStore().snapshot
        snapshot.sessions = [
            .init(id: doneID, hostID: "local", name: "Review", kind: .tmux, directory: "/ELO", state: "completed", agentType: "codex"),
            .init(id: runningID, hostID: "local", name: "Build", kind: .tmux, directory: "/ELO", state: "working", agentType: "codex")
        ]
        let store = WorkspaceStore(initialSnapshot: snapshot)
        let inbox = WorkInboxStore()
        inbox.syncClientIfNeeded(store)
        defer {
            SessionArchiveStore.setArchived(false, sessionID: doneID)
            SessionArchiveStore.setArchived(false, sessionID: runningID)
        }
        let fallback = MobileInboxSnapshot.fallback(workspace: snapshot, now: now)
        func project() -> WorkInboxProjection {
            WorkHomeEngine.buildInbox(
                inboxSnapshot: fallback, topology: store.topology, isRemote: false, macName: store.macName,
                botSnapshot: [:], botStatuses: [:], localBots: [], localMessages: [],
                archivedSessionIDs: inbox.archivedSessionIDs, localArchivedEvents: inbox.localArchivedEvents, now: now
            )
        }
        let initial = project()
        let completed = try XCTUnwrap(initial.inbox.first { $0.sessionID == doneID })
        let worker = try XCTUnwrap(initial.working.first { $0.sessionID == runningID })
        XCTAssertEqual(completed.tone, .completed)
        XCTAssertTrue(completed.canArchive)
        XCTAssertFalse(worker.canArchive)
        XCTAssertFalse(worker.canUnarchive)
        let revision = inbox.revision
        await inbox.archive(worker, store: store)
        await inbox.unarchive(worker, store: store)
        XCTAssertEqual(inbox.revision, revision)
        await inbox.archive(completed, store: store)
        XCTAssertTrue(SessionArchiveStore.isArchived(doneID))
        let archived = project()
        XCTAssertFalse(archived.inbox.contains { $0.id == completed.id })
        let settled = try XCTUnwrap(archived.archived.first { $0.id == completed.id })
        XCTAssertTrue(settled.canUnarchive)
        XCTAssertFalse(settled.canArchive)
        await inbox.unarchive(settled, store: store)
        XCTAssertFalse(SessionArchiveStore.isArchived(doneID))
        XCTAssertEqual(project(), initial)
    }

    func testWorkInboxKeepsOfflineSessionsVisibleAndRejectsPreviousConnection() async throws {
        let cache = WorkProjectionCache(defaults: try isolatedDefaults())
        var snapshot = makeStore().snapshot
        snapshot.hosts[1].online = false
        let store = WorkspaceStore(initialSnapshot: snapshot)
        let initial = WorkInboxState(cache: cache, store: store)
        XCTAssertEqual(initial.phase, .connecting)
        XCTAssertFalse(initial.canShowEmpty)
        await cache.inbox.prepare(initial.key, cache: cache, store: store)
        let loaded = WorkInboxState(cache: cache, store: store)
        XCTAssertEqual(loaded.phase, .partial)
        XCTAssertFalse(loaded.canShowEmpty)
        XCTAssertEqual(loaded.offlineHosts, ["Build Cloud"])
        let unavailable = try XCTUnwrap(loaded.projection?.inbox.first { $0.sessionID == "publish" })
        XCTAssertEqual(unavailable.hostID, "cloud")
        XCTAssertEqual(unavailable.statusLabel, "不可用")
        XCTAssertFalse(loaded.projection?.archived.contains { $0.id == unavailable.id } ?? true)

        store.preferences.terminalSize += 1
        XCTAssertEqual(WorkInboxState(cache: cache, store: store).key, loaded.key)
        store.detach()
        let disconnected = WorkInboxState(cache: cache, store: store)
        XCTAssertEqual(disconnected.phase, .disconnected)
        XCTAssertNil(disconnected.projection)
        await cache.inbox.prepare(disconnected.key, cache: cache, store: store)
        await cache.inbox.prepare(loaded.key, cache: cache, store: store)
        XCTAssertEqual(cache.inbox.entry?.key, disconnected.key)
    }

    func testProjectionCacheTracksOnlyRelevantRevisionsAndRejectsStaleResults() async throws {
        let cache = WorkProjectionCache(defaults: try isolatedDefaults())
        let store = makeStore()
        let firstHome = cache.homeKey(store)
        let firstDrawer = cache.drawerKey(store)
        await cache.prepareHome(firstHome, store: store)
        await cache.prepareDrawer(firstDrawer, store: store)
        let initial = try XCTUnwrap(cache.visibleHome(store))
        let drawer = try XCTUnwrap(cache.visibleDrawer(store))
        XCTAssertEqual(initial.waitingCount, 1)
        XCTAssertEqual(drawer.waitingCount, 1)
        XCTAssertEqual(cache.visibleBotCount(store), 1)
        store.preferences.terminalSize += 1
        cache.preferences.toggleCollapsed("ELO@local")
        XCTAssertEqual(firstHome, cache.homeKey(store))
        XCTAssertEqual(firstDrawer, cache.drawerKey(store))
        await cache.prepareHome(firstHome, store: store)
        let reused = try XCTUnwrap(cache.visibleHome(store))
        initial.active.withUnsafeBufferPointer { left in
            reused.active.withUnsafeBufferPointer { right in
                XCTAssertEqual(left.baseAddress, right.baseAddress)
            }
        }

        try store.savePreviewMessage("changed", botID: "reviewer")
        XCTAssertNotEqual(firstHome, cache.homeKey(store))
        XCTAssertEqual(firstDrawer, cache.drawerKey(store))
        cache.preferences.sortBy = .name
        XCTAssertNotEqual(firstDrawer, cache.drawerKey(store))
        cache.updateArchive(["approval"])
        let revision = cache.archiveRevision
        cache.updateArchive(["approval"])
        XCTAssertEqual(cache.archiveRevision, revision)
        await cache.prepareHome(cache.homeKey(store), store: store)
        await cache.prepareDrawer(cache.drawerKey(store), store: store)
        await cache.prepareHome(firstHome, store: store)
        await cache.prepareDrawer(firstDrawer, store: store)
        XCTAssertEqual(cache.visibleHome(store)?.waitingCount, 0)
        XCTAssertEqual(cache.visibleDrawer(store)?.waitingCount, 0)

        store.detach()
        XCTAssertNil(cache.visibleHome(store))
        XCTAssertNil(cache.visibleDrawer(store))
        XCTAssertEqual(cache.visibleBotCount(store), 0)
        await cache.prepareHome(firstHome, store: store)
        XCTAssertNil(cache.visibleHome(store))
    }

    func testBoardReusesGroupedRowsAcrossColumnSwitchAndIgnoresInboxArchives() async throws {
        let defaults = try isolatedDefaults()
        let board = WorkBoardStore(defaults: defaults)
        let cache = WorkProjectionCache(defaults: defaults, boardStore: board)
        var snapshot = makeStore().snapshot
        snapshot.sessions[0].state = "failed"
        snapshot.sessions[0].title = "Review notes"
        snapshot.hosts[1].online = false
        snapshot.hosts[2].isLocal = true
        let store = WorkspaceStore(initialSnapshot: snapshot)
        let nav = NavigationCoordinator()
        let key = cache.boardRowsKey(store)
        await cache.prepareBoard(key, store: store)
        XCTAssertEqual(cache.visibleBoard(store)?.addableRows.count, 5)
        XCTAssertTrue(try XCTUnwrap(cache.visibleBoard(store)).rowsByColumn.isEmpty)

        board.addSessions(["publish", "notes", "check"], toColumn: "todo")
        let first = try XCTUnwrap(cache.visibleBoard(store)?.rowsByColumn["todo"])
        XCTAssertEqual(first.compactMap(\.sessionID), ["notes", "publish", "check"])
        XCTAssertEqual(first.map(\.statusLabel), ["失败", "不可用", "工作中"])
        XCTAssertEqual(first.first?.title, "Review notes")
        XCTAssertEqual(first.first?.hostLabel, "本机")
        for column in board.columns {
            nav.boardColumnID = column.id
            await cache.prepareBoard(cache.boardRowsKey(store), store: store)
            XCTAssertEqual(cache.boardRowsKey(store), key)
        }
        let after = try XCTUnwrap(cache.visibleBoard(store)?.rowsByColumn["todo"])
        first.withUnsafeBufferPointer { left in
            after.withUnsafeBufferPointer { right in XCTAssertEqual(left.baseAddress, right.baseAddress) }
        }
        cache.updateArchive(["notes", "publish"])
        await cache.prepareBoard(cache.boardRowsKey(store), store: store)
        XCTAssertEqual(cache.visibleBoard(store)?.rowsByColumn["todo"]?.compactMap(\.sessionID), ["notes", "publish", "check"])
        store.removeHost("local")
        await cache.prepareBoard(cache.boardRowsKey(store), store: store)
        await cache.prepareBoard(key, store: store)
        XCTAssertEqual(cache.visibleBoard(store)?.rowsByColumn["todo"]?.map(\.statusLabel), ["失败", "不可用", "不可用"])
        store.detach()
        XCTAssertNil(cache.visibleBoard(store))
    }

    func testWorkHomeDistinguishesFirstLoadCacheFailurePartialAndEmptyAfterRecovery() {
        let original = makeStore().snapshot
        var snapshot = original
        snapshot.hosts[1].online = false
        snapshot.sessions[0].state = "failed"
        func project(_ value: WorkspaceSnapshot) -> WorkHomeProjection {
            WorkHomeEngine.build(topology: WorkspaceTopology(snapshot: value, preferences: Preferences()),
                                 isRemote: true, macName: "Studio", botSnapshot: [:], botStatuses: [:],
                                 localBots: [], localMessages: [], now: now)
        }
        let partial = project(snapshot)
        XCTAssertEqual(partial.exceptions.map(\.id), ["session:notes", "session:publish"])
        XCTAssertEqual(partial.exceptions.map(\.status), [.failed, .unavailable])
        XCTAssertEqual(partial.idle.map(\.id), ["session:docs"])
        XCTAssertEqual(partial.offlineHosts, ["Build Cloud"])
        XCTAssertEqual(WorkHomePhase.resolve(projection: nil, synced: false, failed: false), .connecting)
        XCTAssertEqual(WorkHomePhase.resolve(projection: partial, synced: false, failed: false), .syncingCache)
        XCTAssertEqual(WorkHomePhase.resolve(projection: partial, synced: false, failed: true), .failed)
        XCTAssertEqual(WorkHomePhase.resolve(projection: partial, synced: true, failed: false), .partial)
        XCTAssertEqual(WorkHomePhase.resolve(projection: project(original), synced: true, failed: false), .active)
        let empty = project(.empty)
        XCTAssertEqual(WorkHomePhase.resolve(projection: empty, synced: false, failed: false), .connecting)
        XCTAssertEqual(WorkHomePhase.resolve(projection: empty, synced: true, failed: true), .failed)
        XCTAssertEqual(WorkHomePhase.resolve(projection: empty, synced: true, failed: false), .empty)
        XCTAssertEqual(WorkHomePhase.resolve(projection: empty, synced: true, failed: false, disconnected: true), .disconnected)
        let groups = SidebarGroupingEngine.buildGroups(
            topology: WorkspaceTopology(snapshot: snapshot, preferences: Preferences()), macName: "Studio",
            groupBy: .status, sortBy: .recent, hideIdle: false
        )
        XCTAssertEqual(groups.first { $0.id == "status:exceptions" }?.items.map(\.id), ["notes", "publish"])
    }

    func testHomeUsesTheProvidedIndexForEveryBotAndHandlesLargeSessionGroups() {
        var workspace = makeStore().snapshot
        workspace.sessions = (0..<500).map {
            TerminalSession(id: "s\($0)", hostID: "local", name: "session \($0)", kind: .tmux,
                            directory: "/project", state: "running")
        }
        let topology = WorkspaceTopology(snapshot: workspace, preferences: Preferences())
        let groups = SidebarGroupingEngine.buildGroups(topology: topology, macName: "Studio", groupBy: .host,
                                                       sortBy: .recent, hideIdle: false)
        XCTAssertEqual(groups.count, 1)
        XCTAssertEqual(groups.first?.items.count, 500)
        let conversations: [JSONValue] = (0..<100).map { ["id": .string("bot\($0)"), "kind": "direct"] }
        let statuses = Dictionary(uniqueKeysWithValues: (0..<100).map { ("bot\($0)", BotMonitor.Status.needsYou("等确认")) })
        // There are deliberately no threads/executions in this snapshot.
        let result = WorkHomeEngine.build(topology: topology, isRemote: true, macName: "Studio",
                                          botSnapshot: ["conversations": .array(conversations)], botStatuses: statuses,
                                          localBots: [], localMessages: [])
        XCTAssertEqual(result.active.count, 600)
        XCTAssertEqual(result.waitingCount, 100)
        XCTAssertEqual(result.botCount, 100)
        let buckets = WorkHomeEngine.buildInbox(
            inboxSnapshot: nil, topology: topology, isRemote: true, macName: "Studio",
            botSnapshot: ["conversations": .array(conversations)], botStatuses: statuses,
            localBots: [], localMessages: []
        )
        XCTAssertEqual(buckets.working.count, 500)
        XCTAssertEqual(buckets.waitingCount, 100)
        XCTAssertTrue(buckets.archived.isEmpty)
    }

    func testInteractiveDrawerHasSymmetricProgressAndGestureBoundaries() {
        let right = CGPoint(x: 250, y: 10)
        XCTAssertTrue(DrawerInteraction.accepts(open: false, root: true, startX: 12, velocity: right))
        XCTAssertFalse(DrawerInteraction.accepts(open: false, root: false, startX: 12, velocity: right))
        XCTAssertFalse(DrawerInteraction.accepts(open: false, root: true, startX: 32, velocity: right))
        XCTAssertFalse(DrawerInteraction.accepts(open: false, root: true, startX: 5, velocity: CGPoint(x: 10, y: 60)))
        XCTAssertTrue(DrawerInteraction.accepts(open: true, root: false, startX: 200, velocity: CGPoint(x: -250, y: 10)))
        XCTAssertFalse(DrawerInteraction.accepts(open: true, root: true, startX: 25, velocity: right))
        for distance: CGFloat in [-20, 0, 60, 150, 400] {
            let opening = DrawerInteraction.progress(open: false, translation: distance, width: 300)
            let closing = DrawerInteraction.progress(open: true, translation: -distance, width: 300)
            XCTAssertEqual(opening + closing, 1, accuracy: 0.001)
            XCTAssertTrue((0...1).contains(opening))
        }
        XCTAssertFalse(DrawerInteraction.target(open: false, translation: 70, velocity: 0, width: 300))
        XCTAssertTrue(DrawerInteraction.target(open: true, translation: -70, velocity: 0, width: 300))
        XCTAssertTrue(DrawerInteraction.target(open: false, translation: 70, velocity: 900, width: 300))
        XCTAssertFalse(DrawerInteraction.target(open: true, translation: -70, velocity: -900, width: 300))
    }

    func testDrawerOpeningRespectsWorkRowOwnership() {
        let right = CGPoint(x: 250, y: 10)
        for tenth in 0..<320 {
            let x = CGFloat(tenth) / 10
            XCTAssertFalse(DrawerInteraction.accepts(open: false, root: true, startX: x, velocity: right,
                                                      startsInProtectedRow: true), "Protected row at \(x)")
            XCTAssertTrue(DrawerInteraction.accepts(open: false, root: true, startX: x, velocity: right),
                          "Unobstructed edge at \(x)")
        }
        for x: CGFloat in [-0.1, 32, 32.1, 390] {
            XCTAssertFalse(DrawerInteraction.accepts(open: false, root: true, startX: x, velocity: right))
        }
        XCTAssertTrue(DrawerInteraction.accepts(open: true, root: false, startX: 120,
                                                velocity: CGPoint(x: -250, y: 10), startsInProtectedRow: true))
    }

    func testWorkRowWrapsBilingualSessionAndHostNamesAtAccessibilitySizes() {
        let item = WorkInboxRowItem(
            id: "session:s", target: .session(id: "s"),
            title: "云数据库 Large model integration · Claude Sonnet 4.6",
            projectLabel: "ELO/feature/worktree/远程访问优化", hostLabel: "Build Cloud · 上海主机",
            tone: .failed, statusLabel: "不可用", timeText: "2m", sortDate: now, unread: false,
            priorityRank: 2, canArchive: true, canUnarchive: false, sessionID: "s", inboxItem: nil, hostID: "cloud"
        )
        func measure(_ size: DynamicTypeSize) -> CGSize {
            let view = WorkHomeRowLabel(item: item, dimmed: false).environment(\.dynamicTypeSize, size)
            let host = UIHostingController(rootView: view)
            return host.sizeThatFits(in: CGSize(width: 276, height: 2000))
        }
        let standard = measure(.large)
        let accessible = measure(.accessibility3)
        XCTAssertGreaterThan(standard.height, 44)
        XCTAssertLessThanOrEqual(ceil(accessible.width), 276)
        XCTAssertGreaterThan(accessible.height, standard.height * 2)
    }

    func testCancellingVoiceStartupIsSilentInBothComposerModes() async {
        let input = VoiceInput()
        for mode in [VoiceInput.InteractionMode.tap, .hold] {
            input.begin(context: VoiceContext(), canEdit: true, releaseTitle: "松手 发送", interactionMode: mode)
            XCTAssertEqual(input.interactionMode, mode)
            XCTAssertEqual(input.phase, .starting)
            let result = await input.release(as: .cancel)
            XCTAssertNil(result)
            XCTAssertEqual(input.phase, .idle)
            XCTAssertNil(input.lastError)
            XCTAssertEqual(input.bufferedSampleCount, 0)
        }
    }

    func testCancellingWhileFinishingDiscardsLateDictation() async {
        @MainActor final class Recognizer: SpeechRecognizing {
            var onText: ((VolcanoFrame.Response) -> Void)?
            var onFailure: ((Error) -> Void)?
            let heardBack = true
            let audioSink: VoiceSampleSink = { _ in true }
            var onFinish: (() async -> Void)?
            func start(plan: HotwordPlan) async throws {}
            func finish() async -> String {
                await onFinish?()
                return "late transcript"
            }
            func cancel() {}
        }
        let input = VoiceInput()
        let recognizer = Recognizer()
        recognizer.onFinish = {
            XCTAssertEqual(input.phase, .finishing)
            await input.release(as: .cancel)
        }
        input.use(recognizer, engine: .apple,
                  plan: HotwordPlan(preferences: VoicePreferences(), context: VoiceContext()), fallback: false)
        await input.waitForStartup()
        let result = await input.release(as: .send)
        XCTAssertNil(result)
        XCTAssertNil(recognizer.onText)
        XCTAssertNil(recognizer.onFailure)
        XCTAssertEqual(input.phase, .idle)
    }

    // MARK: - Dual quota rings

    func testQuotaRingsPreferActiveAccountAndFiveHourThenWeeklyWindows() throws {
        let data = DualQuotaRingModel.project(from: try usageSnapshot())
        XCTAssertTrue(data.isSynced)
        XCTAssertEqual(data.claudeTitle, "Claude Pro（外环）")
        XCTAssertEqual(data.claudeFraction, 0.375)
        XCTAssertEqual(data.claudePercentText, "38%")
        XCTAssertEqual(data.claudeSubtitle, "5 hours")
        XCTAssertEqual(data.codexTitle, "Codex Plus（内环）")
        XCTAssertEqual(data.codexFraction, 0.75)
        XCTAssertEqual(data.codexPercentText, "75%")
        XCTAssertEqual(data.codexSubtitle, "Week")
    }

    func testQuotaRingsIgnoreStaleWindowsAndStayUnsyncedWithoutEitherProvider() async throws {
        let model = DualQuotaRingModel()
        await model.refreshIfNeeded(store: makeStore(), force: true)
        XCTAssertEqual(model.data, .placeholder)
        XCTAssertFalse(model.isRefreshing)
        XCTAssertNil(model.lastUpdatedAt)

        let partial = DualQuotaRingModel.project(from: try usageSnapshot(claude: .error))
        XCTAssertNil(partial.claudeFraction)
        XCTAssertEqual(partial.claudePercentText, "—")
        XCTAssertEqual(partial.claudeSubtitle, "同步失败")
        XCTAssertEqual(partial.codexFraction, 0.75)
        XCTAssertTrue(partial.isSynced)

        let failed = DualQuotaRingModel.project(from: try usageSnapshot(claude: .error, codex: .unauthenticated))
        XCTAssertNil(failed.codexFraction)
        XCTAssertEqual(failed.codexSubtitle, "未登录")
        XCTAssertFalse(failed.isSynced)
    }

    private func usageSnapshot(claude: ProviderUsageStatus = .ok, codex: ProviderUsageStatus = .ok) throws -> MobileUsageSnapshot {
        let weekly: JSONValue = ["id": "weekly", "label": "Week", "usedPercent": 75]
        let short: JSONValue = ["id": "5h", "label": "5 hours", "usedPercent": .number(37.5)]
        let other: JSONValue = ["id": "monthly", "label": "Month", "usedPercent": 99]
        return try MobileUsageSnapshot.parse(["providers": [
            ["provider": "codex", "plan": "Codex Plus", "status": .string(codex.rawValue),
             "windows": [other, weekly], "accounts": []],
            ["provider": "gemini", "status": "ok", "windows": [other], "accounts": []],
            ["provider": "claude", "status": .string(claude.rawValue), "windows": [other], "activeAccountId": "active",
             "accounts": [
                ["id": "first", "label": "First", "authenticated": true, "windows": [other]],
                ["id": "active", "label": "Work", "plan": "Pro", "authenticated": true, "windows": [weekly, short]]
             ]]
        ]])
    }

    // MARK: - New Bot

    func testAllSixBotTemplatesReplaceFormContentsAndValidateOnlyTheTrimmedName() {
        let templates = MinimalBotTemplates.all
        XCTAssertEqual(templates.map(\.id), ["blank", "pr-review", "bug-fix", "deps", "security", "release"])
        XCTAssertEqual(templates.map(\.label), ["空白 Bot", "代码审查", "Bug 调查", "依赖升级", "安全检查", "发布巡检"])
        let form = NewBotFormModel()
        XCTAssertFalse(form.canCreate)
        for template in templates {
            form.name = "Previous"
            form.responsibility = "Previous"
            form.errorMessage = "Invalid"
            form.applyTemplate(template.id)
            XCTAssertEqual(form.selectedTemplateID, template.id)
            XCTAssertEqual(form.name, template.defaultName)
            XCTAssertEqual(form.responsibility, template.defaultResponsibility)
            XCTAssertEqual(form.responsibility.isEmpty, template.id == "blank")
            XCTAssertEqual(form.canCreate, template.id != "blank")
            XCTAssertNil(form.errorMessage)
        }
        form.applyTemplate("unknown")
        XCTAssertEqual(form.selectedTemplateID, "blank")
        XCTAssertEqual(form.name, "")
        XCTAssertEqual(form.responsibility, "")
        form.name = " \n\t"
        XCTAssertFalse(form.canCreate)
        form.name = "  Reviewer  "
        XCTAssertTrue(form.canCreate)
    }

    func testRemoteBotDraftKeepsRunHostSeparateFromHostScopeAndHasNoTriggerMode() {
        let form = NewBotFormModel()
        // Observable properties can appear with a leading underscore in the stored fields.
        let fields = Mirror(reflecting: form).children.compactMap(\.label)
        XCTAssertTrue(fields.allSatisfy { !$0.localizedCaseInsensitiveContains("triggerMode") })
        form.name = "  Reviewer \n"
        form.responsibility = "Review PRs"
        form.selectedHostID = "cloud"
        XCTAssertTrue(form.allowAllHosts)
        var expected: [String: JSONValue] = [
            "name": "Reviewer", "responsibility": "Review PRs", "environment": "Mac",
            "avatar": "egg", "avatarKind": "symbol", "runHostId": "cloud"
        ]
        let unrestricted = form.buildRemoteDraftPayload()
        XCTAssertNil(unrestricted["hostIds"])
        XCTAssertEqual(unrestricted, expected)

        form.allowAllHosts = false
        expected["hostIds"] = ["cloud"]
        let scoped = form.buildRemoteDraftPayload()
        XCTAssertEqual(scoped["hostIds"], ["cloud"])
        XCTAssertNil(scoped["triggerMode"])
        XCTAssertEqual(scoped, expected)

        form.selectedModelID = "codex"
        expected["model"] = "codex"
        expected["defaultAgent"] = "codex"
        XCTAssertEqual(form.buildRemoteDraftPayload(), expected)
        form.selectedHostID = ""
        let unselected = form.buildRemoteDraftPayload()
        XCTAssertNil(unselected["runHostId"])
        XCTAssertNil(unselected["hostIds"])
        XCTAssertEqual(unselected["allowAllHosts"], false)
        XCTAssertEqual(MinimalAgentOption.defaults.first { $0.id == "agy" }?.agentCLI, "antigravity")
        form.reset()
        XCTAssertTrue(form.allowAllHosts)
        XCTAssertFalse(form.canCreate)
        XCTAssertEqual(form.selectedModelID, "default")
    }

    // MARK: - New Work

    func testChatMatchesTerminalVariantsInBothDirectionsAndFallsBackToInstalledCLIs() async throws {
        let bridge = WorkCommandFixture()
        let store = try await bridge.connect(capabilities: ["remote-chat:create"], replies: [])
        defer { store.detach() }
        let cache = ModelCatalogCache(defaults: try isolatedDefaults())
        let key = try XCTUnwrap(store.macClient?.credentials.pairingCacheKey)
        var family = catalogModel("antigravity", "gemini-4-neon")
        family.variants = ["high": "gemini-4-neon-high"]
        let fixed = catalogModel("antigravity", "gemini-4-neon-high")
        let defaults = MobileAgentDefaultsSnapshot(defaultAgent: "antigravity", defaultWorktreeMode: false, agents: [
            .init(id: "cursor", label: "Cursor", installed: true, model: "", reasoningEffort: "", permissionMode: ""),
            .init(id: "shell", label: "Shell", installed: true, model: "", reasoningEffort: "", permissionMode: "")
        ])
        cache.save(dailyModels: [fixed, family, catalogModel("gemini", ""), catalogModel("opencode", "")],
                   agentDefaults: defaults, for: key)
        let flow = NewWorkFlowModel(modelCache: cache)
        flow.loadModels(store: store)
        let launch = NewWorkFlowModel.Launch()
        launch.mode = .chat
        await flow.loadChatModels(launch, store: store, refresh: false)
        XCTAssertEqual(launch.models.map(\.agentCLI), ["antigravity", "antigravity", "gemini", "opencode", "cursor"])
        XCTAssertTrue(bridge.commands.isEmpty)

        let other = catalogModel("antigravity", "")
        launch.models = MinimalComposerModelCatalog.workCLIOptions(from: [other, family])
        flow.syncChatSelection(launch)
        XCTAssertEqual(launch.modelID, family.id)
        XCTAssertEqual(launch.effort, .high)
        XCTAssertEqual(flow.effort, .auto)
        flow.selectedAgentID = family.id
        flow.effort = .high
        launch.models = MinimalComposerModelCatalog.workCLIOptions(from: [other, fixed])
        flow.syncChatSelection(launch)
        XCTAssertEqual(launch.modelID, fixed.id)
        XCTAssertEqual(launch.effort, .high)
    }

    func testFederatedTerminalSwitchesCatalogsAndFallsBackWhenUnavailable() async throws {
        let first = WorkCommandFixture(), second = WorkCommandFixture()
        let firstStore = try await first.connect(capabilities: [], replies: [
            .init(result: ["agents": [], "discoveryPending": true]),
            .init(result: ["agents": [
                ["id": "gemini", "label": "Gemini", "available": true, "models": [["id": "pro", "label": "Gemini Pro"]]],
                ["id": "claude", "label": "Claude", "available": false, "models": []]
            ]])
        ])
        let cursor: JSONValue = ["id": "cursor", "label": "Cursor", "available": true, "models": []]
        let secondStore = try await second.connect(capabilities: [], replies: [
            .init(result: ["agents": [cursor]]),
            .init(result: ["agents": [cursor], "discoveryPending": true]),
            .init(result: ["agents": [
                ["id": "antigravity", "label": "Antigravity", "available": true, "models": [
                    ["id": "neon", "label": "Neon", "variants": ["high": "neon-high"]]
                ]],
                cursor
            ]]),
            .init(result: ["agents": []])
        ])
        defer {
            firstStore.detach()
            secondStore.detach()
        }
        let a = try XCTUnwrap(firstStore.macClient), b = try XCTUnwrap(secondStore.macClient)
        let nodes = try ["a", "b"].map { id in
            let key = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
            return try PairedNode(spaceID: "space", host: .init(
                hostID: id, noisePubKey: key.base64EncodedString(), sshUser: "dev", sshLoopbackPort: 22,
                sshHostKeys: [], hostKeyRevision: 1, alwaysOn: true, hostname: id))
        }
        var discovery = SpaceDiscoverySnapshot()
        discovery.apply(.hostsSnapshot(["a", "b"].map {
            RelayDiscoveredHost(hostID: $0, name: $0, online: true, capabilities: ["core"])
        }, snapshotSeq: 1))
        let store = WorkspaceStore(initialSnapshot: .empty)
        defer { store.detach() }
        store.federation.transport.snapshot = { client in
            let id = client === a ? "wire-a" : "wire-b"
            var workspace = WorkspaceSnapshot.empty
            workspace.hosts = [.init(id: id, name: id, address: "localhost", username: "", port: 22, online: true)]
            return MacSnapshotResponse(workspace: workspace, name: id, version: "1", protocol: 1,
                                       capabilities: ["mobile:session-start", "remote-chat:models"])
        }
        store.configureFederation(scope: UUID().uuidString, nodes: nodes, discovery: discovery, defaults: try isolatedDefaults()) {
            $0.uplinkHostID == "a" ? a : b
        }
        let deadline = ContinuousClock.now + .seconds(2)
        while store.federatedClientsByHostID.count != 2 {
            guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
            try await Task.sleep(for: .milliseconds(5))
        }
        let flow = NewWorkFlowModel()
        flow.bootstrap(store: store, prefill: .init(hostID: "uplink:a", directory: nil, prompt: ""))
        try await waitForCatalog(flow)
        XCTAssertEqual(flow.selectableModels.map(\.id), ["gemini:pro"])
        XCTAssertEqual(first.commands.first?["input"]["hostId"], "wire-a")
        // Switching hosts before the queued refresh starts must cancel the request to A.
        flow.loadModels(store: store, refresh: true)
        flow.selectEnvironment(.init(kind: .ssh, label: "B", hostID: "uplink:b"), store: store)
        try await waitForCatalog(flow)
        XCTAssertEqual(flow.selectedAgent.id, "cursor:")
        XCTAssertEqual(second.commands.first?["input"]["hostId"], "wire-b")
        flow.loadModels(store: store, refresh: true)
        try await waitForCatalog(flow)
        // The cached snapshot is usable while discovery continues in the background.
        XCTAssertEqual(flow.selectableModels.map(\.id), ["cursor:"])
        let followUpDeadline = ContinuousClock.now + .seconds(2)
        while flow.selectableModels.count == 1, ContinuousClock.now < followUpDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(flow.selectableModels.map(\.id), ["antigravity:neon", "cursor:"])
        XCTAssertEqual(flow.selectableModels.first?.variants, ["high": "neon-high"])
        XCTAssertEqual(flow.selectedAgent.id, "cursor:")
        XCTAssertEqual(second.commands.map { $0["input"]["refresh"] }, [false, true, false])
        flow.loadModels(store: store, refresh: true)
        try await waitForCatalog(flow)
        XCTAssertEqual(flow.selectableModels, MinimalAgentOption.defaults)
        flow.selectEnvironment(.init(kind: .ssh, label: "Offline", hostID: "uplink:offline"), store: store)
        XCTAssertFalse(flow.isLoadingModels)
        XCTAssertEqual(flow.selectableModels, MinimalAgentOption.defaults)
        XCTAssertEqual(first.commands.map { $0["input"]["refresh"] }, [false, false])
        XCTAssertEqual(second.commands.count, 4)
    }

    func testBookmarkRechecksStaleGitBranchAndKeepsWorktreeOrNewerChoice() async throws {
        for choice in ["新建 Worktree", "release"] {
            let bridge = WorkCommandFixture()
            let store = try await bridge.connect(capabilities: ["remote-git:inspect", "remote-git:branches"], replies: [
                .init(result: ["repositoryPath": "/srv/Notes", "branch": "live", "changes": []]),
                .init(result: ["current": "live", "branches": [["name": "release", "isRemote": false, "isCurrent": false]]])
            ])
            defer { store.detach() }
            let flow = NewWorkFlowModel()
            flow.env = ssh
            flow.branch = "新建 Worktree"
            flow.applySelectedDirectory(.init(name: "Notes", path: "/srv/Notes", isGit: true, branch: "deleted"), store: store)
            XCTAssertEqual(flow.branch, "新建 Worktree")
            XCTAssertEqual(flow.remoteChatInput(images: [])["baseRef"], .null)
            flow.branch = choice
            let deadline = ContinuousClock.now + .seconds(2)
            while !flow.availableBranches.contains("release"), ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(1))
            }
            XCTAssertEqual(bridge.commands.map { $0["command"].string }, ["remote-git:inspect", "remote-git:branches"])
            XCTAssertEqual(flow.dir.branch, "live")
            XCTAssertEqual(flow.branch, choice)
            if choice == "新建 Worktree" {
                XCTAssertEqual(flow.remoteChatInput(images: [])["baseRef"], "refs/heads/live")
            }
        }
    }

    func testBookmarkRechecksGitStatusForDetachedAndNonRepositoryPaths() async throws {
        for detached in [true, false] {
            let bridge = WorkCommandFixture()
            let context: JSONValue = detached
                ? ["repositoryPath": "/repo", "branch": "abc1234", "detached": true, "changes": []]
                : ["changes": []]
            let store = try await bridge.connect(capabilities: ["remote-git:inspect"], replies: [.init(result: context)])
            defer { store.detach() }
            let flow = NewWorkFlowModel()
            flow.branch = "新建 Worktree"
            flow.applySelectedDirectory(.init(name: "Repo", path: "/repo", isGit: !detached, branch: "stale"), store: store)
            let deadline = ContinuousClock.now + .seconds(2)
            while flow.dir.isGit != detached, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(1))
            }
            XCTAssertEqual(flow.showsBranchChip, detached)
            XCTAssertNil(flow.dir.branch)
            XCTAssertEqual(flow.remoteChatInput(images: [])["checkout"], detached ? "worktree" : "current")
            XCTAssertEqual(flow.remoteChatInput(images: [])["baseRef"], .null)
        }
    }

    func testBranchChipFollowsGitStatusEvenWithoutABranchOrWithAMainFallback() {
        let store = makeStore()
        let flow = NewWorkFlowModel()
        XCTAssertFalse(flow.showsBranchChip)
        flow.applySelectedDirectory(.init(name: "Repo", path: "/repo", isGit: true, branch: "topic"), store: store)
        XCTAssertTrue(flow.showsBranchChip)
        XCTAssertEqual(flow.branch, "topic")
        XCTAssertEqual(flow.availableBranches, ["topic", "新建 Worktree"])
        flow.applySelectedDirectory(.init(name: "Detached", path: "/detached", isGit: true, branch: nil), store: store)
        XCTAssertTrue(flow.showsBranchChip)
        flow.applySelectedDirectory(.init(name: "Notes", path: "/srv/Notes", isGit: false, branch: nil), store: store)
        XCTAssertFalse(flow.showsBranchChip)
        XCTAssertNil(flow.dir.branch)
        XCTAssertEqual(flow.branch, "main")
        XCTAssertEqual(flow.availableBranches, ["main", "新建 Worktree"])
    }

    func testNewWorkKeepsDetachedOrMissingBranchUnsetAfterRefresh() async throws {
        let workspace = makeStore().snapshot
        let contexts: [JSONValue] = [
            ["repositoryPath": "/srv/Notes", "branch": "abc1234", "detached": true, "changes": []],
            ["repositoryPath": "/srv/Notes", "branch": "", "changes": []]
        ]
        for context in contexts {
            let bridge = WorkCommandFixture()
            let store = try await bridge.connect(workspace: workspace, capabilities: ["remote-git:inspect", "remote-git:branches"], replies: [
                .init(workspace: workspace, result: context),
                .init(workspace: workspace, result: [
                    "current": "", "branches": [["name": "release", "isRemote": false, "isCurrent": false]]
                ])
            ])
            defer { store.detach() }
            let flow = NewWorkFlowModel()
            flow.selectEnvironment(ssh, store: store)
            let deadline = ContinuousClock.now + .seconds(2)
            while !flow.availableBranches.contains("release"), ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(1))
            }
            XCTAssertEqual(bridge.commands.map { $0["command"].string }, ["remote-git:inspect", "remote-git:branches"])
            XCTAssertTrue(flow.showsBranchChip)
            XCTAssertEqual(flow.availableBranches, ["main", "新建 Worktree", "release"])
            XCTAssertNil(flow.dir.branch)
            flow.branch = "新建 Worktree"
            XCTAssertEqual(flow.remoteChatInput(images: [])["baseRef"], .null)
        }
    }

    func testSwitchingEnvironmentReplacesDirectoryAndBranchesButKeepsTheDraft() {
        let store = makeStore()
        let flow = NewWorkFlowModel()
        flow.bootstrap(store: store, prefill: .init(hostID: "local", directory: "~/worktrees/ELO/zulu", prompt: "Build"))
        XCTAssertEqual(flow.env, .localDefault)
        XCTAssertEqual(flow.branch, "feat/zulu")
        flow.branch = "新建 Worktree"
        flow.errorMessage = "Previous host error"
        flow.selectEnvironment(cloud, store: store)
        XCTAssertEqual(flow.env, cloud)
        XCTAssertEqual(flow.dir, .init(name: "ELO", path: "/worktrees/ELO/bravo", isGit: true, branch: "feat/bravo"))
        XCTAssertTrue(flow.showsBranchChip)
        XCTAssertEqual(flow.branch, "feat/bravo")
        XCTAssertEqual(flow.availableBranches, ["feat/bravo", "新建 Worktree"])
        XCTAssertNil(flow.errorMessage)

        let empty = WorkEnvSelection(kind: .ssh, label: "New SSH", hostID: "fresh")
        flow.selectEnvironment(empty, store: store)
        XCTAssertEqual(flow.env, empty)
        XCTAssertEqual(flow.dir, .init(name: "根目录", path: "/", isGit: false, branch: nil))
        XCTAssertFalse(flow.showsBranchChip)
        XCTAssertEqual(flow.branch, "main")
        XCTAssertEqual(flow.availableBranches, ["main", "新建 Worktree"])
        XCTAssertEqual(flow.draftText, "Build")
        XCTAssertTrue(flow.canSubmit)
    }

    func testNewWorkSubmitOmitsSessionNameAndRecordsWorktreeAssociation() async throws {
        let store = makeStore()
        let flow = NewWorkFlowModel()
        flow.bootstrap(store: store, prefill: .init(hostID: "local", directory: "~/worktrees/ELO/zulu", prompt: "Review"))
        flow.branch = "新建 Worktree"
        let directory = WorkDirSelection(name: "ELO", path: "/src/ELO", isGit: true, branch: "main")
        flow.applySelectedDirectory(directory, store: store)
        XCTAssertEqual(flow.branch, "新建 Worktree")
        XCTAssertEqual(flow.availableBranches, ["main", "新建 Worktree"])
        XCTAssertEqual(NewWorkFlowModel.sanitizedWorktreeTask(from: "  修复 / 登录_2！ "), "修复-登录_2")
        XCTAssertEqual(NewWorkFlowModel.sanitizedWorktreeTask(from: "?! 🚀 ___---。"), "")
        XCTAssertEqual(NewWorkFlowModel.sanitizedWorktreeTask(from: "   abcdefghijklmnop"), "abcdefghijklmn")

        // The preview backend allocates a unique name only when the caller leaves it empty.
        flow.branch = "main"
        let firstResult = await flow.submit(store: store)
        let first = try XCTUnwrap(firstResult, flow.errorMessage ?? "")
        flow.draftText = "Review again"
        let secondResult = await flow.submit(store: store)
        let second = try XCTUnwrap(secondResult, flow.errorMessage ?? "")
        XCTAssertNotEqual(first.id, second.id)
        XCTAssertNotEqual(first.name, second.name)
        let expected = SessionWorktreeLink(hostID: "local", projectName: "ELO", worktreeName: "main",
                                           branch: "main", path: directory.path)
        for session in [first, second] {
            XCTAssertNotEqual(session.name, directory.name)
            XCTAssertEqual(store.preferences.manualSessionWorktrees?[session.id], expected)
            XCTAssertEqual(store.topology.sessionsByID[session.id]?.project?.name, "ELO")
        }
        XCTAssertNil(flow.createdSession)
        XCTAssertTrue(flow.draftText.isEmpty)
    }

    func testNewWorkTerminalSubmitsPhotosAndClearsThemOnlyAfterSuccess() async throws {
        let initial = makeStore().snapshot
        var updated = initial
        updated.sessions.append(.init(id: "created", hostID: "ssh", name: "review", kind: .tmux,
                                      directory: "/src", state: "idle"))
        let bridge = WorkCommandFixture()
        let store = try await bridge.connect(workspace: initial, capabilities: ["mobile:session-start"], replies: [
            .init(workspace: updated, result: [
                "sessionId": "created", "hostId": "ssh", "launch": "sent", "launchError": "Prompt not delivered"
            ]),
            .init(workspace: updated, result: ["sessionId": "created", "hostId": "ssh", "launch": "sent"])
        ])
        defer { store.detach() }
        let flow = NewWorkFlowModel()
        flow.selectEnvironment(ssh, store: store)
        let launch = NewWorkFlowModel.Launch()
        let image = DailyChatImage(name: "input.jpg", mimeType: "image/jpeg", data: "/9j/")
        launch.images = [image]
        launch.importing = true
        let importing = await flow.submit(store: store, launch: launch)
        XCTAssertNil(importing)
        XCTAssertTrue(bridge.commands.isEmpty)
        XCTAssertEqual(launch.images, [image])
        launch.importing = false
        let undelivered = await flow.submit(store: store, launch: launch)
        XCTAssertNil(undelivered)
        XCTAssertTrue(flow.errorMessage?.contains("Prompt not delivered") == true)
        XCTAssertEqual(launch.images, [image])
        let session = await flow.submit(store: store, launch: launch)
        XCTAssertEqual(session?.id, "created", flow.errorMessage ?? "")
        XCTAssertEqual(bridge.commands.map { $0["command"].string }, ["mobile:session-start", "mobile:session-start"])
        guard case let .object(input) = bridge.commands.last?["input"] else { return XCTFail("Missing session input") }
        XCTAssertNil(input["prompt"])
        XCTAssertEqual(input["images"], [image.payload])
        XCTAssertTrue(launch.images.isEmpty)
    }

    func testNewWorkKeepsCreatedSessionAndWorktreeWhenLaunchFails() async throws {
        let initial = makeStore().snapshot
        var updated = initial
        updated.sessions.append(.init(id: "created", hostID: "ssh", name: "moshi-42", kind: .tmux,
                                      directory: "/worktrees/42", state: "idle"))
        let bridge = WorkCommandFixture()
        let store = try await bridge.connect(workspace: initial, capabilities: ["mobile:session-start"], replies: [
            .init(workspace: updated, result: [
                "sessionId": "created", "hostId": "ssh", "directory": "/src/ELO",
                "worktree": ["path": "/worktrees/42", "branch": "moshi/review", "repo": "/src/ELO"],
                "launch": "failed", "launchError": "Agent unavailable"
            ])
        ])
        defer { store.detach() }
        let flow = NewWorkFlowModel()
        flow.selectEnvironment(ssh, store: store)
        let directory = WorkDirSelection(name: "ELO", path: "/src/ELO", isGit: true, branch: "main")
        flow.applySelectedDirectory(directory, store: store)
        flow.branch = "新建 Worktree"
        flow.draftText = "修复 / 登录！"

        let launch = NewWorkFlowModel.Launch()
        let image = DailyChatImage(name: "input.jpg", mimeType: "image/jpeg", data: "/9j/")
        launch.images = [image]
        let opened = await flow.submit(store: store, launch: launch)
        XCTAssertNil(opened)
        XCTAssertEqual(launch.images, [image])
        XCTAssertEqual(bridge.commands.map { $0["command"].string }, ["mobile:session-start"])
        guard case let .object(input) = bridge.commands.first?["input"] else { return XCTFail("Missing session input") }
        XCTAssertEqual(input["hostId"], "ssh")
        XCTAssertEqual(input["checkout"], "worktree")
        XCTAssertEqual(input["worktreeTask"], "修复-登录")
        XCTAssertEqual(input["images"], [image.payload])
        XCTAssertEqual(input["prompt"], "修复 / 登录！")
        XCTAssertNil(input["name"])
        XCTAssertNil(input["worktreeBranch"])
        XCTAssertEqual(flow.createdSession?.id, "created")
        XCTAssertEqual(flow.draftText, "修复 / 登录！")
        XCTAssertTrue(flow.errorMessage?.contains("Agent unavailable") == true)
        XCTAssertEqual(store.preferences.manualSessionWorktrees?["created"], SessionWorktreeLink(
            hostID: "ssh", projectName: "ELO", worktreeName: "moshi/review", branch: "moshi/review", path: "/worktrees/42"
        ))
        flow.applySelectedDirectory(directory, store: store)
        XCTAssertNil(flow.createdSession)
    }

    // MARK: - Host directory browser

    private final class DirectoryHost: Sendable {
        private let requests = Mutex<[JSONValue]>([])
        var inputs: [JSONValue] { requests.withLock { $0 } }
        let home: String
        let children: [String: [String]]
        let workspace: JSONValue

        init(home: String, children: [String: [String]], snapshot: WorkspaceSnapshot) throws {
            self.home = home
            self.children = children
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .secondsSince1970
            workspace = try JSONDecoder().decode(JSONValue.self, from: encoder.encode(snapshot))
        }

        func reply(_ request: Data) -> Data {
            let missing = Data(#"{"error":"ENOENT: no such file or directory"}"#.utf8)
            func response(_ status: Int, _ body: Data) -> Data {
                Data("HTTP/1.1 \(status) Response\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
            }
            guard let end = request.range(of: Data("\r\n\r\n".utf8)),
                  let body = try? JSONDecoder().decode(JSONValue.self, from: request[end.upperBound...]),
                  body["command"].string == "remote-directory:list" else { return response(400, missing) }
            let input = body["input"]
            requests.withLock { $0.append(input) }
            let path = input["path"].string ?? home
            if path == "/private" {
                return response(403, Data(#"{"error":"EACCES: permission denied"}"#.utf8))
            }
            guard let names = children[path] ?? (path == home ? [] : nil) else { return response(404, missing) }
            let entries: [JSONValue] = names.map { name in
                ["name": .string(name), "path": .string(path == "/" ? "/" + name : path + "/" + name), "kind": "directory"]
            }
            let payload: JSONValue = ["workspace": workspace, "result": ["path": .string(path), "entries": .array(entries)]]
            return response(200, (try? JSONEncoder().encode(payload)) ?? Data())
        }
    }

    private func connectDirectoryHost(_ store: WorkspaceStore, home: String, children: [String: [String]]) async throws -> DirectoryHost {
        let snapshot = makeStore().snapshot
        let host = try DirectoryHost(home: home, children: children, snapshot: snapshot)
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "phone")
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection(reply: host.reply)
        }
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let persistence = FileWorkspacePersistence(url: directory.appending(path: "workspace.json"))
        try await store.connect(to: MacClient(credentials: credentials, requestTimeout: 1, transport: transport), persistence: persistence)
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: snapshot, name: "Fixture", version: "test", protocol: 1,
                                capabilities: ["remote-directory:list"])
        })
        return host
    }

    func testDirectoryPathCleanupPreservesHostRootsAndPastedNames() {
        for (input, expected) in [
            ("  \"/opt//work/./a/..\" \n", "/opt/work"),
            ("\t'~/github//ELO/' ", "~/github/ELO"),
            ("/Users/a/b/..", "/Users/a"), ("~/a/../b", "~/b"),
            ("/../.././", "/"), ("~/../other", "~/../other"),
            ("  ' /opt/O'Brien/Code Space '  ", "/opt/O'Brien/Code Space"),
            (" /tmp/test\" ", "/tmp/test\""), ("\"\"", ""), (".", ".")
        ] {
            XCTAssertEqual(DirectoryPathHelpers.normalized(DirectoryPathHelpers.cleaned(input)), expected, input)
        }
        XCTAssertEqual(DirectoryPathHelpers.normalized("~/../other", home: "/srv/me"), "/srv/other")
        XCTAssertEqual(DirectoryPathHelpers.normalized("~/a/../../../..", home: "/srv/me"), "/")
    }

    func testDirectoryCompletionSplitsTheUnfinishedComponentBeforeNormalizing() throws {
        for (input, parent, query) in [
            ("/", "/", ""), ("~", "~", ""), ("~/", "~", ""),
            ("~/github/ag", "~/github", "ag"), ("/opt/w", "/opt", "w"), ("/wo", "/", "wo"),
            (" '/opt/a/..//work/' ", "/opt/work", ""), ("~/github//./.c", "~/github", ".c"),
            ("/srv/.", "/srv", "."), ("~/a/../b/", "~/b", "")
        ] {
            let parts = try XCTUnwrap(DirectoryPathHelpers.splitPath(input), input)
            XCTAssertEqual(parts.parentDir, parent, input)
            XCTAssertEqual(parts.query, query, input)
        }
        XCTAssertNil(DirectoryPathHelpers.splitPath(".c"))
        XCTAssertNil(DirectoryPathHelpers.splitPath("agent"))
    }

    func testHomeRelativeBookmarkUsesInspectedDetachedStatusForTheOpenDirectory() async throws {
        let bridge = WorkCommandFixture()
        let store = try await bridge.connect(capabilities: ["remote-directory:list", "remote-git:inspect"], replies: [
            .init(result: ["path": "/srv/person"]),
            .init(result: ["path": "/srv/person/repo", "entries": []]),
            .init(result: ["repositoryPath": "/srv/person/repo", "branch": "abc1234", "detached": true, "changes": []])
        ])
        defer { store.detach() }
        let browser = HostDirectoryBrowserModel(env: .localDefault, initialPath: "~/repo")
        await browser.load(path: browser.currentPath, store: store)
        let bookmark = MinimalDirBookmark(id: "repo", label: "Repo", path: "~/repo", isRootShortcut: false,
                                          isGit: true, branch: "stale")
        XCTAssertEqual(browser.confirmBookmark(bookmark),
                       .init(name: "Repo", path: "/srv/person/repo", isGit: true, branch: nil))
    }

    func testDirectoryLocalAbsoluteStartDiscoversHomeAndReusesLoadedChildren() async throws {
        let store = makeStore()
        let host = try await connectDirectoryHost(store, home: "/srv/person", children: [
            "/srv/person/worktrees/ELO": ["alpha", "zulu", "Agent", "a-agent", ".config", ".git", ".cache"]
        ])
        let browser = HostDirectoryBrowserModel(env: .localDefault, initialPath: "/srv/person/worktrees/ELO")
        await browser.load(path: browser.currentPath, store: store)
        XCTAssertEqual(browser.currentPath, "/srv/person/worktrees/ELO")
        XCTAssertEqual(browser.currentDisplayPath, "~/worktrees/ELO")
        XCTAssertEqual(browser.pathInput, browser.currentDisplayPath)
        XCTAssertEqual(browser.displayPath(for: "/srv/person"), "~")
        XCTAssertEqual(browser.displayPath(for: "/srv/person2/ELO"), "/srv/person2/ELO")
        XCTAssertEqual(browser.displayPath(for: "/opt/work"), "/opt/work")
        XCTAssertEqual(browser.inputMode, .browse)
        XCTAssertTrue(browser.canConfirm(in: store))
        XCTAssertEqual(host.inputs.count, 2)
        XCTAssertTrue(host.inputs.contains(["hostId": "local"]))
        XCTAssertEqual(browser.matchingDirectories.map(\.name).sorted(), ["Agent", "a-agent", "alpha", "zulu"])
        XCTAssertEqual(browser.directories.first { $0.name == "alpha" }?.gitBranch, "feat/alpha")
        let bookmark = try XCTUnwrap(browser.bookmarks.first { $0.path == "~/worktrees/ELO/alpha" })
        XCTAssertEqual(browser.confirmBookmark(bookmark).path, "/srv/person/worktrees/ELO/alpha")

        browser.pathInput = "  \"~/worktrees//ELO/./\" "
        XCTAssertEqual(browser.inputMode, .browse)
        browser.pathInput = "~/worktrees/ELO/ag"
        XCTAssertNil(browser.completionParent)
        await browser.loadCompletions(store: store)
        XCTAssertEqual(browser.matchingDirectories.map(\.name), ["Agent", "a-agent"])
        browser.pathInput = "/srv/person/worktrees/ELO/.C"
        XCTAssertEqual(browser.matchingDirectories.map(\.name), [".cache", ".config"])
        browser.pathInput = "config"
        XCTAssertTrue(browser.matchingDirectories.isEmpty)
        browser.pathInput = "."
        XCTAssertEqual(browser.matchingDirectories.map(\.name), [".cache", ".config", ".git"])
        XCTAssertEqual(host.inputs.count, 2)
        XCTAssertEqual(browser.confirmCurrentDirectory().path, "/srv/person/worktrees/ELO")
    }

    func testDirectorySearchDeduplicatesAbsoluteChildrenAgainstHomeRelativeBookmarks() async throws {
        let store = makeStore()
        _ = try await connectDirectoryHost(store, home: "/srv/home", children: [
            "/srv/home/worktrees/ELO": ["alpha", "another-alpha"]
        ])
        let browser = HostDirectoryBrowserModel(env: .localDefault, initialPath: "/srv/home/worktrees/ELO")
        await browser.load(path: browser.currentPath, store: store)
        browser.pathInput = ""
        XCTAssertEqual(browser.inputMode, .bookmarks)
        XCTAssertEqual(browser.matchingBookmarks(excluding: []).map(\.path), browser.bookmarks.map(\.path))
        browser.pathInput = "AlPhA"
        XCTAssertEqual(browser.matchingDirectories.map(\.name), ["alpha", "another-alpha"])
        XCTAssertTrue(browser.matchingBookmarks(excluding: browser.matchingDirectories).isEmpty)
        browser.pathInput = "eLo"
        XCTAssertEqual(browser.matchingBookmarks(excluding: browser.matchingDirectories).map(\.path),
                       ["~/worktrees/ELO/alpha", "~/worktrees/ELO/zulu"])
        browser.pathInput = "e"
        XCTAssertEqual(browser.matchingBookmarks(excluding: browser.matchingDirectories).map(\.path),
                       ["~/worktrees/ELO/alpha", "~/worktrees/ELO/zulu", "~/worktrees/Docs/manual"])
        browser.pathInput = "~/worktrees/ELO/a"
        XCTAssertTrue(browser.matchingBookmarks(excluding: browser.matchingDirectories).isEmpty)
        browser.cancelEditing()
        XCTAssertEqual(browser.pathInput, "~/worktrees/ELO")
        XCTAssertTrue(browser.matchingBookmarks(excluding: browser.matchingDirectories).isEmpty)
    }

    func testDirectoryCompletionDoesNotNavigateOrLeakFailureIntoTheField() async throws {
        let store = makeStore()
        let host = try await connectDirectoryHost(store, home: "/home/dev", children: [
            "/srv": ["Notes"], "/opt": ["work", ".config", "my-work"]
        ])
        let browser = HostDirectoryBrowserModel(env: ssh, initialPath: "/srv")
        await browser.load(path: browser.currentPath, store: store)
        browser.pathInput = "/opt/w"
        await browser.loadCompletions(store: store)
        XCTAssertEqual(browser.matchingDirectories.map(\.path), ["/opt/work", "/opt/my-work"])
        browser.pathInput = "/opt/.c"
        XCTAssertEqual(browser.matchingDirectories.map(\.path), ["/opt/.config"])
        await browser.loadCompletions(store: store)
        XCTAssertEqual(host.inputs.map { $0["path"].string }, ["/srv", "/opt"])
        XCTAssertEqual(browser.currentPath, "/srv")
        XCTAssertEqual(browser.directories.map(\.name), ["Notes"])
        XCTAssertFalse(browser.canConfirm(in: store))

        browser.pathInput = "/absent/"
        XCTAssertTrue(browser.matchingDirectories.isEmpty)
        await browser.loadCompletions(store: store)
        XCTAssertNil(browser.errorMessage)
        XCTAssertFalse(browser.isCompleting)
        let success = await browser.submit(store: store)
        XCTAssertFalse(success)
        XCTAssertEqual(browser.pathInput, "/absent/")
        XCTAssertEqual(browser.currentPath, "/srv")
        XCTAssertEqual(browser.directories.map(\.name), ["Notes"])
        XCTAssertFalse(browser.canConfirm(in: store))
        XCTAssertTrue(browser.errorMessage?.contains("未找到") == true)
        browser.pathInput = "Not"
        XCTAssertNil(browser.errorMessage)
        let partial = await browser.submit(store: store)
        XCTAssertFalse(partial)
        XCTAssertEqual(browser.errorMessage, "请输入以 / 或 ~ 开头的完整路径")
        XCTAssertEqual(browser.currentPath, "/srv")
        browser.cancelEditing()
        XCTAssertNil(browser.errorMessage)
        XCTAssertEqual(browser.pathInput, "/srv")
        XCTAssertTrue(browser.canConfirm(in: store))
    }

    func testDirectoryCompletionDropsChangedParentAndPreviousConnectionDuringDebounce() async throws {
        let store = makeStore()
        let host = try await connectDirectoryHost(store, home: "/home/first", children: [
            "/srv": [], "/old": ["old"], "/next": ["apple"]
        ])
        let browser = HostDirectoryBrowserModel(env: ssh, initialPath: "/srv")
        await browser.load(path: browser.currentPath, store: store)
        browser.pathInput = "/old/o"
        let edit = Task { @MainActor in
            XCTAssertTrue(browser.isCompleting)
            browser.pathInput = "/next/a"
        }
        await browser.loadCompletions(store: store)
        await edit.value
        XCTAssertTrue(browser.matchingDirectories.isEmpty)

        let reconnect = Task { @MainActor in
            try await self.connectDirectoryHost(store, home: "/home/second", children: ["/next": ["apricot"]])
        }
        await browser.loadCompletions(store: store)
        let second = try await reconnect.value
        XCTAssertEqual(host.inputs.map { $0["path"].string }, ["/srv"])
        XCTAssertTrue(second.inputs.isEmpty)
        XCTAssertTrue(browser.matchingDirectories.isEmpty)
        XCTAssertFalse(browser.isCompleting)
        XCTAssertFalse(browser.canConfirm(in: store))
        await browser.loadCompletions(store: store)
        XCTAssertEqual(browser.matchingDirectories.map(\.name), ["apricot"])
        XCTAssertEqual(browser.currentPath, "/srv")
        XCTAssertNil(browser.errorMessage)
    }

    func testDirectorySSHCompletionReusesCurrentDirectoryAfterDiscoveringHome() async throws {
        let store = makeStore()
        let host = try await connectDirectoryHost(store, home: "/mnt/me", children: [
            "/mnt/me/repos": ["ELO", ".env"]
        ])
        let browser = HostDirectoryBrowserModel(env: ssh, initialPath: "/mnt/me/repos")
        await browser.load(path: browser.currentPath, store: store)
        XCTAssertEqual(browser.currentDisplayPath, "/mnt/me/repos")
        browser.pathInput = "~/repos/e"
        await browser.loadCompletions(store: store)
        XCTAssertEqual(host.inputs.map { $0["path"].string }, ["/mnt/me/repos", nil])
        XCTAssertNil(browser.completionParent)
        XCTAssertEqual(browser.currentPath, "/mnt/me/repos")
        XCTAssertEqual(browser.currentDisplayPath, "~/repos")
        XCTAssertEqual(browser.pathInput, "~/repos/e")
        XCTAssertEqual(browser.matchingDirectories.map(\.name), ["ELO"])
        browser.cancelEditing()
        XCTAssertEqual(browser.pathInput, "~/repos")
        XCTAssertEqual(browser.confirmCurrentDirectory().path, "/mnt/me/repos")
    }

    func testDirectoryFailedInitialLoadCannotBeConfirmedAndCanRecover() async throws {
        let store = makeStore()
        _ = try await connectDirectoryHost(store, home: "/home/dev", children: ["/work": []])
        let browser = HostDirectoryBrowserModel(env: ssh, initialPath: "/private")
        await browser.load(path: browser.currentPath, store: store)
        XCTAssertEqual(browser.errorMessage, "无权访问该目录，请检查权限")
        XCTAssertFalse(browser.canConfirm(in: store))
        XCTAssertEqual(browser.pathInput, "/private")
        browser.pathInput = "  '/work/.'  "
        XCTAssertNil(browser.errorMessage)
        let success = await browser.submit(store: store)
        XCTAssertTrue(success)
        XCTAssertEqual(browser.pathInput, "/work")
        XCTAssertTrue(browser.canConfirm(in: store))
        XCTAssertTrue(browser.matchingDirectories.isEmpty)
    }

    func testDirectoryPreviewRejectsUnknownPathAndPreservesTheOriginalDraft() async {
        let store = makeStore()
        let browser = HostDirectoryBrowserModel(env: .localDefault, initialPath: "~/worktrees/ELO")
        await browser.load(path: browser.currentPath, store: store)
        let input = "  \"/not/a/known/directory\"  "
        browser.pathInput = input
        let success = await browser.submit(store: store)
        XCTAssertFalse(success)
        XCTAssertFalse(browser.canConfirm(in: store))
        XCTAssertEqual(browser.currentPath, "~/worktrees/ELO")
        XCTAssertEqual(browser.pathInput, input)
        XCTAssertNotNil(browser.errorMessage)
        browser.cancelEditing()
        XCTAssertEqual(browser.pathInput, "~/worktrees/ELO")
        XCTAssertTrue(browser.canConfirm(in: store))
    }

    func testDirectorySSHHomeSubmissionExactHiddenChildAndNewConnection() async throws {
        let store = makeStore()
        let first = try await connectDirectoryHost(store, home: "/mnt/users/alice", children: [
            "/": ["mnt"], "/mnt/users/alice/github": [".config"], "/mnt/users/alice/github/.config": [],
            "/mnt/users/shared": []
        ])
        let browser = HostDirectoryBrowserModel(env: ssh, initialPath: nil)
        await browser.load(path: browser.currentPath, store: store)
        XCTAssertEqual(browser.bookmarks.first?.path, "/")
        browser.pathInput = "  '~/github/./temp/..' "
        await browser.submit(store: store)
        XCTAssertEqual(browser.pathInput, "~/github")
        XCTAssertEqual(browser.confirmCurrentDirectory().path, "/mnt/users/alice/github")
        browser.pathInput = ".CONFIG"
        await browser.submit(store: store)
        XCTAssertEqual(browser.currentPath, "~/github/.config")
        XCTAssertEqual(browser.inputMode, .browse)
        browser.pathInput = "~/../shared"
        await browser.submit(store: store)
        XCTAssertEqual(browser.currentPath, "/mnt/users/shared")
        XCTAssertEqual(first.inputs.map { $0["path"].string },
                       ["/", nil, "/mnt/users/alice/github", "/mnt/users/alice/github/.config", "/mnt/users/shared"])
        XCTAssertTrue(first.inputs.allSatisfy { $0["hostId"].string == "ssh" })

        let second = try await connectDirectoryHost(store, home: "/data/bob", children: ["/data/bob/github": []])
        XCTAssertFalse(browser.canConfirm(in: store))
        await browser.load(path: "~/github", store: store)
        XCTAssertEqual(second.inputs.map { $0["path"].string }, [nil, "/data/bob/github"])
        XCTAssertEqual(browser.confirmCurrentDirectory().path, "/data/bob/github")
        XCTAssertEqual(browser.displayPath(for: "/mnt/users/alice/github"), "/mnt/users/alice/github")
    }

    func testBreadcrumbsAndParentPathsRespectBothRemoteRoots() {
        for (path, labels, paths) in [
            ("~/code//ELO/", ["~", "code", "ELO"], ["~", "~/code", "~/code/ELO"]),
            ("/srv//ELO/", ["/", "srv", "ELO"], ["/", "/srv", "/srv/ELO"])
        ] {
            let crumbs = DirectoryPathHelpers.breadcrumbs(for: path)
            XCTAssertEqual(crumbs.map(\.label), labels)
            XCTAssertEqual(crumbs.map(\.path), paths)
            XCTAssertEqual(crumbs.map(\.id), paths)
            XCTAssertEqual(DirectoryPathHelpers.parentPath(of: path), paths[1])
            XCTAssertEqual(DirectoryPathHelpers.parentPath(of: paths[1]), paths[0])
            XCTAssertNil(DirectoryPathHelpers.parentPath(of: paths[0]))
            XCTAssertEqual(DirectoryPathHelpers.join(base: paths[1], child: "/ELO"), paths[2])
            XCTAssertEqual(DirectoryPathHelpers.folderName(of: path), "ELO")
        }
    }

    func testBrowserKeepsItsEnvironmentWhileNavigatingLocalAndSSHBookmarks() async throws {
        let envKey: AnyKeyPath = \HostDirectoryBrowserModel.env
        XCTAssertFalse(envKey is WritableKeyPath<HostDirectoryBrowserModel, WorkEnvSelection>)
        let store = makeStore()
        let local = HostDirectoryBrowserModel(env: .localDefault, initialPath: nil)
        XCTAssertEqual(local.currentPath, "~")
        XCTAssertFalse(local.canGoUp)
        await local.load(path: "~/worktrees//ELO/", store: store)
        XCTAssertEqual(local.breadcrumbs.map(\.path), ["~", "~/worktrees", "~/worktrees/ELO"])
        XCTAssertEqual(local.bookmarks.map(\.path), ["~", "~/worktrees/Docs/manual", "~/worktrees/ELO/alpha", "~/worktrees/ELO/zulu"])
        XCTAssertEqual(local.bookmarks.filter(\.isRootShortcut).map(\.path), ["~"])
        XCTAssertTrue(local.cloudRepos.isEmpty)
        XCTAssertEqual(local.directories.map(\.name), ["alpha", "zulu"])
        let alpha = try XCTUnwrap(local.directories.first)
        XCTAssertTrue(alpha.isGit)
        await local.enterDirectory(alpha, store: store)
        XCTAssertEqual(local.confirmCurrentDirectory(),
                       .init(name: "alpha", path: "~/worktrees/ELO/alpha", isGit: true, branch: "feat/alpha"))
        XCTAssertTrue(local.canGoUp)
        await local.goParent(store: store)
        XCTAssertEqual(local.currentPath, "~/worktrees/ELO")
        XCTAssertFalse(local.currentIsGit)
        XCTAssertNil(local.currentGitBranch)
        XCTAssertEqual(local.env, .localDefault)

        let remote = HostDirectoryBrowserModel(env: ssh, initialPath: "   ")
        XCTAssertEqual(remote.currentPath, "/")
        await remote.load(path: "/srv", store: store)
        XCTAssertEqual(remote.bookmarks.map(\.path), ["/", "/srv/Notes"])
        XCTAssertEqual(remote.directories.map(\.path), ["/srv/Notes"])
        await remote.goParent(store: store)
        XCTAssertEqual(remote.currentPath, "/")
        XCTAssertFalse(remote.canGoUp)
        XCTAssertEqual(remote.env, ssh)
    }

    func testCloudBrowserOffersSavedReposOrGitOnlyFallbackWithoutChangingHosts() async throws {
        let store = makeStore()
        let browser = HostDirectoryBrowserModel(env: cloud, initialPath: "/worktrees/ELO/bravo")
        await browser.load(path: "/srv/Notes", store: store)
        XCTAssertTrue(browser.isCloud)
        XCTAssertFalse(browser.canGoUp)
        XCTAssertTrue(browser.directories.isEmpty)
        XCTAssertEqual(browser.currentPath, "/worktrees/ELO/bravo")
        XCTAssertEqual(browser.cloudRepos.map(\.path), ["/worktrees/ELO/bravo"])
        XCTAssertEqual(browser.bookmarks.filter { !$0.isRootShortcut }, browser.cloudRepos)
        let saved = try XCTUnwrap(browser.cloudRepos.first)
        XCTAssertEqual(browser.confirmBookmark(saved),
                       .init(name: "ELO", path: "/worktrees/ELO/bravo", isGit: true, branch: "feat/bravo"))
        XCTAssertEqual(browser.env, cloud)

        // A new VM may offer Git selections from other hosts, but it never browses those hosts.
        store.preferences.customWorktrees = [
            .init(hostID: "ssh", projectName: "Notes", worktreeName: "主工作区", branch: "未上报", path: "/srv/Notes")
        ]
        let fresh = WorkEnvSelection(kind: .cloud, label: "New VM", hostID: "new-vm")
        let picker = HostDirectoryBrowserModel(env: fresh, initialPath: nil)
        picker.buildBookmarks(topology: store.topology)
        XCTAssertEqual(picker.bookmarks.map(\.path), ["/"])
        XCTAssertTrue(picker.cloudRepos.allSatisfy(\.isGit))
        XCTAssertEqual(picker.cloudRepos.map(\.path).sorted(), [
            "/worktrees/ELO/bravo", "~/worktrees/Docs/manual", "~/worktrees/ELO/alpha", "~/worktrees/ELO/zulu"
        ])
        let candidate = try XCTUnwrap(picker.cloudRepos.first { $0.path == "~/worktrees/ELO/alpha" })
        XCTAssertEqual(picker.confirmBookmark(candidate).branch, "feat/alpha")
        XCTAssertEqual(picker.currentPath, "/")
        XCTAssertEqual(picker.env, fresh)
    }

    // MARK: - Full-screen search

    func testSearchSwitchesWorldsWithMatchingChatsSessionsAndBotsInTheSameStore() async {
        let store = makeStore()
        let chats = DailyChatStore()
        chats.apply(dailyChat("day", title: "ELO plans"), summaryVersion: 1, store: store)
        chats.apply(dailyChat("other", title: "Travel", pinned: true), summaryVersion: 2, store: store)
        let search = MinimalSearchModel()
        search.query = "  eLo\n"
        let bots: [MinimalSearchResultKind] = [.bot(conversationID: "review", isRunning: true)]
        let sessions: [MinimalSearchResultKind] = [
            .workSession(sessionID: "publish", messageID: nil, column: .running),
            .workSession(sessionID: "check", messageID: nil, column: .running),
            .workSession(sessionID: "approval", messageID: nil, column: .waiting)
        ]

        let cases: [(MinimalSearchScope, [MinimalSearchResultKind])] = [
            (.all, bots + sessions), (.worktree, sessions), (.bot, bots)
        ]
        for (scope, expected) in cases {
            search.scope = scope
            search.recompute(world: .work, store: store, dailyChats: chats, botSnapshot: botSnapshot)
            XCTAssertEqual(search.items.map(\.kind), expected, scope.rawValue)
            await search.runRemoteSearchIfNeeded(world: .chat, store: store, dailyChats: chats, botSnapshot: botSnapshot)
            XCTAssertEqual(search.items.map(\.kind), [.dailyChat(chatID: "day")], scope.rawValue)
            XCTAssertFalse(search.isSearchingRemote)
        }
        search.query = "Review PRs"
        search.recompute(world: .chat, store: store, dailyChats: chats, botSnapshot: botSnapshot)
        XCTAssertTrue(search.items.isEmpty)
        search.query = ""
        search.recompute(world: .chat, store: store, dailyChats: chats, botSnapshot: botSnapshot)
        XCTAssertEqual(search.items.map(\.kind), [.dailyChat(chatID: "other"), .dailyChat(chatID: "day")])
        search.reset(for: .work)
        XCTAssertEqual(search.scope, .all)
        XCTAssertTrue(search.items.isEmpty)
    }

    func testWorkScopesDeduplicateSessionHitsAndKeepMessageJumpsOutOfBots() {
        let store = makeStore()
        let hits = [
            GlobalSearchHit(id: "duplicate", kind: "session", title: "ELO", subtitle: "", sessionId: "publish", score: 3),
            GlobalSearchHit(id: "match", kind: "message", title: "Reply", subtitle: "", snippet: "ELO transcript",
                            sessionId: "check", messageId: "m1", score: 2),
            GlobalSearchHit(id: "project", kind: "project", title: "ELO", subtitle: "", sessionId: "unrelated", score: 1)
        ]
        func results(_ scope: MinimalSearchScope) -> [MinimalSearchItem] {
            MinimalSearchModel.filterWorkItems(
                query: "ELO", scope: scope, topology: store.topology, botSnapshot: botSnapshot,
                localBots: store.snapshot.bots, localMessages: store.snapshot.messages, remoteHits: hits, now: now
            )
        }

        let work = results(.worktree)
        XCTAssertEqual(work.map(\.id), ["session:publish", "session:check", "session:approval", "match"])
        XCTAssertEqual(work.last?.kind, .workSession(sessionID: "check", messageID: "m1", column: .running))
        XCTAssertEqual(work.last?.subtitle, "ELO transcript")
        let bots = results(.bot)
        XCTAssertEqual(bots.map(\.kind), [.bot(conversationID: "review", isRunning: true)])
        XCTAssertEqual(results(.all), bots + work)
    }

    func testHighlighterMarksEveryCaseInsensitiveMatchAndLeavesOtherTextAlone() {
        let text = "前缀 ELO / elo / eLo 👋"
        let result = MinimalSearchHighlighter.highlighted(text, query: " ElO\n")
        XCTAssertEqual(String(result.characters), text)
        let marked = result.runs.filter { $0.swiftUI.underlineStyle == .single && $0.swiftUI.font != nil }
        XCTAssertEqual(marked.map { String(result[$0.range].characters) }, ["ELO", "elo", "eLo"])
        let plain = result.runs.filter { $0.swiftUI.underlineStyle == nil && $0.swiftUI.font == nil }
        XCTAssertEqual(plain.map { String(result[$0.range].characters) }, ["前缀 ", " / ", " / ", " 👋"])
        XCTAssertEqual(MinimalSearchHighlighter.highlighted(text, query: " \n"), AttributedString(text))
        XCTAssertEqual(MinimalSearchHighlighter.highlighted(text, query: "absent"), AttributedString(text))
    }

    // MARK: - Settings

    func testSettingsRootHasFiveSectionsAndSixteenNavigationRows() {
        let store = makeStore()
        let sections = MinimalSettingsCatalog.buildSections(store: store, hasCoordinator: true, lang: .zhHans, query: "")
        let expected: [(id: String, rows: [(id: String, route: SystemRoute)])] = [
            ("connect", [("connections", .connection)]),
            ("prefs", [
                ("general", .general), ("appearance", .appearance), ("terminal", .sessionMode),
                ("voice", .voice), ("notifications", .notifications)
            ]),
            ("ai", [("aiAgent", .aiAgent), ("usage", .usage), ("bot", .botHub), ("knowledge", .knowledgeBase)]),
            ("dev", [("ssh", .hosts), ("cloud", .cloud), ("git", .gitHub), ("mcp", .mcpHub)]),
            ("system", [("privacy", .securityAndData), ("about", .about)])
        ]
        XCTAssertEqual(sections.map(\.id), expected.map { $0.id })
        let rows = sections.flatMap(\.items)
        XCTAssertEqual(rows.count, 16)
        XCTAssertEqual(rows.first?.icon, .link)
        XCTAssertFalse(rows.contains { $0.id == "envDoctor" })

        for (section, spec) in zip(sections, expected) {
            XCTAssertEqual(section.items.map(\.id), spec.rows.map { $0.id }, section.id)
            for (item, row) in zip(section.items, spec.rows) {
                XCTAssertNil(item.detail, item.id)
                XCTAssertFalse(item.warning, item.id)
                if case let .route(route) = item.action {
                    XCTAssertEqual(route, row.route, item.id)
                } else {
                    XCTFail("Expected a navigation route for \(item.id), got \(item.action)")
                }
            }
        }
    }

    func testSettingsSearchFindsParentRowsByNestedKeywordsInBothLanguages() {
        let store = makeStore()
        let searches = [
            ("appearance", ["字体", "font"]),
            ("connections", ["诊断", "relay", "中继"]),
            ("usage", ["故障转移", "failover"]),
            ("cloud", ["沙箱", "cloud"]),
            ("about", ["缓存", "storage"]),
            ("general", ["语言", "haptics"]),
            ("terminal", ["快捷键", "shortcuts"]),
            ("git", ["worktree"])
        ]
        for lang in [ResolvedAppLanguage.zhHans, .en] {
            func filtered(_ query: String) -> [MinimalSettingsSectionModel] {
                MinimalSettingsCatalog.buildSections(store: store, hasCoordinator: true, lang: lang, query: query)
            }
            for (id, keywords) in searches {
                for query in keywords {
                    let ids = filtered(query).flatMap(\.items).map(\.id)
                    XCTAssertTrue(ids.contains(id), "\(lang) search for '\(query)' expected \(id), got \(ids)")
                }
            }
            XCTAssertTrue(filtered("zzz-nonexistent").isEmpty, lang.rawValue)
        }
    }

    // MARK: - Composer

    func testWorkCLIOptionsFiltersDeduplicatesAndRecognizesNewModelFamilies() {
        let system = catalogModel("codex", "gpt-6.3-astra")
        let ready = catalogModel("claude", "claude-opus-5-6", account: "work")
        let options = MinimalComposerModelCatalog.workCLIOptions(from: [
            catalogModel("openai", "api-only", kind: "api"),
            catalogModel("claude", "unavailable", status: "unavailable"),
            catalogModel("codex", ""),
            catalogModel("codex", "GPT-6.3-ASTRA", account: "work"),
            catalogModel("claude", "claude-opus-5-6", status: "candidate"),
            catalogModel("codex", "gpt-6.2-astra"),
            catalogModel("gemini", ""),
            catalogModel("gemini", "gemini-4-neon", status: "candidate"),
            catalogModel("gemini", "gemini-4-helium"),
            ready, system,
            catalogModel("claude", "claude-fable-5-2"),
            catalogModel("agy", "gemini-4-neon")
        ], defaults: .init(defaultAgent: "codex", defaultWorktreeMode: false, agents: [
            .init(id: "codex", label: "Codex", installed: true, model: "gpt-6.3-astra", reasoningEffort: "high", permissionMode: ""),
            .init(id: "opencode", label: "OpenCode", installed: true, model: "provider/edge", reasoningEffort: "", permissionMode: ""),
            .init(id: "cursor", label: "Cursor", installed: true, model: "", reasoningEffort: "", permissionMode: ""),
            .init(id: "aider", label: "Aider", installed: false, model: "", reasoningEffort: "", permissionMode: "")
        ]))

        XCTAssertEqual(options.map(\.cliModel), [
            "", "gpt-6.3-astra", "claude-opus-5-6", "gpt-6.2-astra", "", "gemini-4-neon",
            "gemini-4-helium", "claude-fable-5-2", "gemini-4-neon", "provider/edge", ""
        ])
        XCTAssertEqual(options.map(\.agentCLI), [
            "codex", "codex", "claude", "codex", "gemini", "gemini", "gemini", "claude", "antigravity", "opencode", "cursor"
        ])
        XCTAssertEqual(options.dropFirst().prefix(2).map(\.id), [system.id, ready.id])
        XCTAssertEqual(options.filter { $0.cliModel.isEmpty }.map(\.model), ["默认", "默认", "默认"])
        XCTAssertEqual(options.prefix(9).map(\.shortLabel), [
            "Codex", "GPT-6.3 Astra", "Opus", "GPT-6.2 Astra", "Gemini", "Neon", "Helium", "Fable", "Neon"
        ])
        XCTAssertEqual(MinimalComposerModelCatalog.workCLIOptions(from: []), MinimalAgentOption.defaults)
    }

    func testModelCatalogCachePersistsPerMacRespectsTTLAndSkipsFreshRefetch() async throws {
        let disk = try isolatedDefaults()
        var instant = now
        let cache = ModelCatalogCache(defaults: disk, now: { instant })
        let original = [catalogModel("codex", ""), catalogModel("codex", "gpt-6.3-astra")]
        let updated = original + [catalogModel("claude", "claude-fable-5-2")]
        let settings = MobileAgentDefaultsSnapshot(defaultAgent: "codex", defaultWorktreeMode: false, agents: [
            .init(id: "codex", label: "Codex", installed: true, model: "gpt-6.3-astra", reasoningEffort: "high", permissionMode: "")
        ])
        var refreshedSettings = settings
        refreshedSettings.agents[0].reasoningEffort = "xhigh"
        // Both RPCs run concurrently. Either response can arrive first.
        let reply = try catalogReply(updated, defaults: refreshedSettings)
        let bridge = WorkCommandFixture()
        let store = try await bridge.connect(capabilities: ["daily-chat:models", "mobile:agent-defaults-get"],
                                             replies: [reply, reply])
        defer { store.detach() }
        let key = try XCTUnwrap(store.macClient?.credentials.pairingCacheKey)
        cache.save(dailyModels: original, agentDefaults: settings, for: key)
        cache.save(dailyModels: [catalogModel("gemini", "gemini-4-neon")], agentDefaults: nil, for: "other-mac")
        let restored = ModelCatalogCache(defaults: disk, now: { instant })
        XCTAssertEqual(restored.cached(for: key)?.dailyModels, original)
        XCTAssertEqual(restored.cached(for: key)?.agentDefaults, settings)
        XCTAssertNil(restored.cached(for: "other-mac")?.agentDefaults)
        XCTAssertEqual(restored.cached(for: "other-mac")?.dailyModels.first?.launchModelID, "gemini-4-neon")
        XCTAssertFalse(restored.isFresh(for: "unknown"))
        XCTAssertEqual(ModelCatalogCache.defaultTTL, 600)
        instant.addTimeInterval(599)
        XCTAssertTrue(restored.isFresh(for: key))

        // No suspension between opening Work and reading the selected model and effort.
        let flow = NewWorkFlowModel(modelCache: ModelCatalogCache(defaults: disk, now: { instant }))
        flow.loadModels(store: store)
        XCTAssertFalse(flow.isLoadingModels)
        XCTAssertEqual(flow.availableModels.map(\.id), original.map(\.id))
        XCTAssertEqual(flow.selectedAgentID, original[1].id)
        XCTAssertEqual(flow.effort, .high)
        await Task.yield()
        XCTAssertTrue(bridge.commands.isEmpty)

        flow.selectedAgentID = original[0].id
        flow.loadModels(store: store, refresh: true)
        XCTAssertTrue(flow.isLoadingModels)
        XCTAssertEqual(flow.availableModels.map(\.id), original.map(\.id))
        try await waitForCatalog(flow)
        XCTAssertEqual(bridge.commands.compactMap { $0["command"].string }.sorted(),
                       ["daily-chat:models", "mobile:agent-defaults-get"])
        XCTAssertEqual(bridge.commands.first { $0["command"] == "daily-chat:models" }?["input"]["refresh"], true)
        XCTAssertEqual(flow.availableModels.map(\.id), updated.map(\.id))
        XCTAssertEqual(flow.selectedAgentID, original[0].id)
        let reopened = ModelCatalogCache(defaults: disk, now: { instant })
        XCTAssertEqual(reopened.cached(for: key)?.dailyModels, updated)
        XCTAssertEqual(reopened.cached(for: key)?.agentDefaults, refreshedSettings)
        XCTAssertEqual(reopened.cached(for: key)?.fetchedAt, instant)
        instant.addTimeInterval(1)
        XCTAssertFalse(reopened.isFresh(for: "other-mac"))
        XCTAssertTrue(reopened.isFresh(for: key))
        instant.addTimeInterval(599)
        XCTAssertFalse(reopened.isFresh(for: key))
        XCTAssertEqual(reopened.cached(for: key)?.dailyModels, updated)
    }

    func testModelCatalogCacheSharesStaleRefreshAndPreservesModelsOnFailure() async throws {
        var instant = now
        let cache = ModelCatalogCache(defaults: try isolatedDefaults(), ttl: 5, now: { instant })
        let old = catalogModel("codex", "gpt-6.2-astra", account: "work")
        let replacement = catalogModel("codex", "gpt-6.2-astra")
        let updated = [catalogModel("claude", "claude-opus-5-6"), replacement]
        let settings = MobileAgentDefaultsSnapshot(defaultAgent: "codex", defaultWorktreeMode: false, agents: [])
        let bridge = WorkCommandFixture()
        let store = try await bridge.connect(capabilities: ["daily-chat:models"], replies: [
            try catalogReply(updated),
            .init(result: [:]) // Missing the required models field.
        ])
        defer { store.detach() }
        let key = try XCTUnwrap(store.macClient?.credentials.pairingCacheKey)
        cache.save(dailyModels: [old], agentDefaults: settings, for: key)
        instant.addTimeInterval(6)
        let flow = NewWorkFlowModel(modelCache: cache)
        flow.bootstrap(store: store)
        XCTAssertTrue(flow.isLoadingModels)
        XCTAssertEqual(flow.availableModels.map(\.id), [old.id])
        flow.selectedAgentID = old.id
        flow.effort = .xhigh
        let chat = await cache.revalidate(for: key, store: store, refresh: false, includeAgentDefaults: false)
        try await waitForCatalog(flow)
        XCTAssertEqual(bridge.commands.count, 1)
        XCTAssertEqual(bridge.commands.first?["input"]["refresh"], false)
        XCTAssertEqual(chat?.dailyModels, updated)
        XCTAssertEqual(chat?.agentDefaults, settings)
        XCTAssertEqual(flow.selectedAgentID, replacement.id)
        XCTAssertEqual(flow.effort, .xhigh)

        instant.addTimeInterval(6)
        flow.loadModels(store: store)
        try await waitForCatalog(flow)
        XCTAssertEqual(bridge.commands.count, 2)
        XCTAssertFalse(cache.isFresh(for: key))
        XCTAssertEqual(cache.cached(for: key)?.dailyModels, updated)
        XCTAssertEqual(flow.availableModels.map(\.id), updated.map(\.id))
    }

    func testModelCatalogCacheMergesPartialSavesAndBoundsPersistedMacs() throws {
        let disk = try isolatedDefaults()
        var instant = now
        let cache = ModelCatalogCache(defaults: disk, now: { instant })
        let models = [catalogModel("codex", "gpt-6.3-astra")]
        let settings = MobileAgentDefaultsSnapshot(defaultAgent: "codex", defaultWorktreeMode: false, agents: [])
        cache.save(dailyModels: models, agentDefaults: settings, for: "")
        XCTAssertNil(cache.cached(for: ""))
        XCTAssertFalse(cache.isFresh(for: ""))
        for index in 0...8 {
            cache.save(dailyModels: models, agentDefaults: nil, for: "mac-\(index)")
            instant.addTimeInterval(1)
        }
        cache.save(dailyModels: [], agentDefaults: settings, for: "mac-1")
        let restored = ModelCatalogCache(defaults: disk)
        XCTAssertNil(restored.cached(for: "mac-0"))
        XCTAssertEqual(restored.cached(for: "mac-1")?.dailyModels, models)
        XCTAssertEqual(restored.cached(for: "mac-1")?.agentDefaults, settings)
        restored.clear(for: "mac-1")
        XCTAssertNil(restored.cached(for: "mac-1"))
        let cleared = ModelCatalogCache(defaults: disk)
        XCTAssertNil(cleared.cached(for: "mac-1"))
        XCTAssertEqual(cleared.cached(for: "mac-8")?.dailyModels, models)
    }

    private func catalogModel(_ provider: String, _ model: String, account: String = "system",
                              status: String = "ready", kind: String = "cli") -> DailyChatModelOption {
        DailyChatModelOption(
            id: "\(provider):\(account):\(model)", driver: kind == "cli" ? provider : "api",
            providerLabel: provider.capitalized, label: model.isEmpty ? "\(provider)（默认）" : model,
            status: status, unavailableReason: nil,
            binding: ["kind": .string(kind), "provider": .string(provider), "accountId": .string(account), "model": .string(model)],
            isDefault: model.isEmpty,
            capabilities: .init(supportsImages: false, supportsEffort: true, supportedEfforts: ["high", "xhigh"]),
            model: model
        )
    }

    private func catalogReply(_ models: [DailyChatModelOption],
                              defaults: MobileAgentDefaultsSnapshot? = nil) throws -> WorkCommandFixture.Reply {
        let encoder = JSONEncoder(), decoder = JSONDecoder()
        var result: [String: JSONValue] = [:]
        if let defaults {
            result = try decoder.decode([String: JSONValue].self, from: encoder.encode(defaults))
        }
        result["models"] = try decoder.decode(JSONValue.self, from: encoder.encode(models))
        return .init(result: .object(result))
    }

    private func waitForCatalog(_ flow: NewWorkFlowModel) async throws {
        let deadline = ContinuousClock.now + .seconds(2)
        while flow.isLoadingModels, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(1))
        }
        XCTAssertFalse(flow.isLoadingModels)
    }

    func testOnlyClaudeBrandsQualifyForTheTerracottaSendButton() {
        for provider in ["Claude", " claude-code\n", "ANTHROPIC"] {
            XCTAssertTrue(MinimalComposerModelCatalog.isClaudeBrand(provider), provider)
        }
        for provider in ["Codex", "OpenAI", "Gemini", "Google", "Antigravity", "agy", "opencode", "claude-like", ""] {
            XCTAssertFalse(MinimalComposerModelCatalog.isClaudeBrand(provider), provider)
        }
        let presets = MinimalComposerModelCatalog.options(from: [])
        XCTAssertEqual(presets.filter(\.isClaude).map(\.brand), ["claude", "claude"])
        XCTAssertEqual(presets.filter { !$0.isClaude }.map(\.brand), ["codex", "gemini", "antigravity"])
        for dark in [false, true] {
            XCTAssertEqual(Palette(dark: dark).claudeClay, Color(hex: 0xD97757))
        }
    }

    func testEffortMigrationStaysOnLastAgentAndSurvivesRestart() throws {
        let defaults = try isolatedDefaults()
        defaults.set("codex", forKey: "moshi.minimalComposer.selectedAgentID")
        defaults.set("max", forKey: "moshi.minimalComposer.effort")
        let preferences = MinimalComposerPreferences(defaults: defaults)
        XCTAssertEqual(preferences.effort, .max)
        XCTAssertNil(defaults.string(forKey: "moshi.minimalComposer.effort"))
        preferences.selectedAgentID = "gemini"
        XCTAssertEqual(preferences.effort, .auto)
        preferences.selectedAgentID = "claude-sonnet"
        preferences.effort = .medium
        let restored = MinimalComposerPreferences(defaults: defaults)
        XCTAssertEqual(restored.effort, .medium)
        restored.selectedAgentID = "codex"
        XCTAssertEqual(restored.effort, .max)
        restored.selectedAgentID = "gemini"
        XCTAssertEqual(restored.effort, .auto)
    }

    func testCLIPresetsAndEffortCompatibility() {
        XCTAssertEqual(MinimalAgentOption.defaults.map(\.cliModel), ["opus", "sonnet", "", "", "gemini-4-neon"])
        XCTAssertEqual(MinimalAgentOption.defaults.map { $0.cliEffort(.max) }, ["max", "", "max", "", ""])
        XCTAssertEqual(MinimalAgentOption.defaults[3].compactPillLabel(effort: .high), "Gemini")
        XCTAssertEqual(MinimalAgentOption.defaults[2].cliEffort(.auto), "")
        XCTAssertEqual(MinimalEffortLevel(apiValue: "minimal"), .low)
        XCTAssertEqual(MinimalEffortLevel(apiValue: "max").label, "最高")
        for value in ["none", "auto", "default"] { XCTAssertEqual(MinimalEffortLevel(apiValue: value), .auto) }
    }

    func testLegacyVariantResolvesWithinProvider() throws {
        let preferences = MinimalComposerPreferences(defaults: try isolatedDefaults())
        var options = liveOptions()
        options[0].launchModelID = "neon"
        options[3].launchModelID = "neon"
        options[3].variants = ["xhigh": "neon-xhigh"]
        preferences.selectedAgentID = #"["antigravity","acct","neon-xhigh"]"#
        let restored = preferences.resolvedOption(in: options)
        XCTAssertEqual(restored.id, "neon")
        XCTAssertEqual(preferences.effort(for: restored), .xhigh)
        preferences.selectedAgentID = #"["antigravity","acct","removed"]"#
        XCTAssertEqual(preferences.resolvedOption(in: options).id, "neon")
        XCTAssertEqual(options[1].cliModel, "claude-sonnet-4-6")
        XCTAssertEqual(options[1].supportedEfforts, [.high, .xhigh])
        preferences.setEffort(.max, for: options[1])
        XCTAssertEqual(preferences.effort(for: options[1]), .auto)
        XCTAssertEqual(options[1].cliEffort(.max), "")
    }

    func testLiveModelsKeepProviderIdentityAndCompactEffortLabels() {
        let options = liveOptions()
        XCTAssertEqual(options.map(\.brand), ["codex", "claude", "gemini", "antigravity"])
        XCTAssertEqual(options.map(\.isClaude), [false, true, false, false])
        XCTAssertEqual(options.map(\.dailyChatModelID), ["gpt", "sonnet", "pro", "neon"])
        XCTAssertEqual(options.map { $0.compactPillLabel(effort: .auto) }, ["GPT-5.4", "Sonnet", "Gemini", "Neon"])
        XCTAssertEqual(options.map { $0.compactPillLabel(effort: .high) },
                       ["GPT-5.4 · 高", "Sonnet · 高", "Gemini · 高", "Neon · 高"])
    }

    func testComposerPreferencesPersistAndResolveOfflinePresetsAgainstLiveModels() throws {
        let defaults = try isolatedDefaults()
        let prefs = MinimalComposerPreferences(defaults: defaults)
        XCTAssertEqual(prefs.resolvedOption(in: []).id, "claude-opus")
        XCTAssertEqual(prefs.effort, .auto)
        prefs.selectedAgentID = "claude-sonnet"
        prefs.effort = .xhigh
        prefs.permission = "询问"

        let restored = MinimalComposerPreferences(defaults: defaults)
        XCTAssertEqual(restored.selectedAgentID, "claude-sonnet")
        XCTAssertEqual(restored.effort, .xhigh)
        XCTAssertEqual(restored.permission, "询问")
        let options = liveOptions()
        let sonnet = restored.resolvedOption(in: options)
        XCTAssertEqual(sonnet.id, "sonnet")
        XCTAssertEqual(sonnet.compactPillLabel(effort: restored.effort), "Sonnet · 极高")
        restored.selectedAgentID = "neon"
        XCTAssertEqual(restored.resolvedOption(in: options).id, "neon")
        restored.selectedAgentID = "removed"
        XCTAssertEqual(restored.resolvedOption(in: options).id, "gpt")
    }

    private func liveOptions() -> [MinimalAgentOption] {
        func model(_ id: String, _ provider: String, _ label: String) -> DailyChatModelOption {
            DailyChatModelOption(
                id: id, driver: "api", providerLabel: provider, label: label, status: "ready", unavailableReason: nil,
                binding: ["provider": .string(provider), "model": .string(label)], isDefault: nil,
                capabilities: .init(supportsImages: false, supportsEffort: true, supportedEfforts: ["high", "xhigh"])
            )
        }
        return MinimalComposerModelCatalog.options(from: [
            model("gpt", "openai", "gpt-5.4"), model("sonnet", "anthropic", "claude-sonnet-4-6"),
            model("pro", "google", "gemini-3-pro"), model("neon", "agy", "Neon")
        ])
    }

    // MARK: - Fixtures

    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private let cloud = WorkEnvSelection(kind: .cloud, label: "Build Cloud", hostID: "cloud")
    private let ssh = WorkEnvSelection(kind: .ssh, label: "Atlas", hostID: "ssh")

    private func inboxEvent(_ id: String, bucket: InboxBucket = .inbox, title: String = "Review",
                            summaryText: String = "", searchText: String = "") -> JSONValue {
        [
            "threadKey": .string("session:\(id)"), "eventId": .string("event-\(id)"),
            "bucket": .string(bucket.rawValue), "source": "session", "sessionId": .string(id),
            "title": "Terminal", "summaryTitle": .string(title),
            "summaryText": .string(summaryText), "searchText": .string(searchText),
            "state": bucket == .working ? "running" : "completed", "priority": 3,
            "timestamp": .number(now.timeIntervalSince1970 * 1_000), "unread": false, "bell": false,
            "archived": .bool(bucket == .settled), "actions": ["open"]
        ]
    }

    private func inboxSnapshot(_ events: [JSONValue]) throws -> MobileInboxSnapshot {
        try MobileInboxSnapshot.parse(["items": .array(events), "badgeCount": 0, "updatedAt": .string(now.ISO8601Format())])
    }

    private func makeStore() -> WorkspaceStore {
        let hosts = [
            MoshiCore.Host(id: "local", name: "Studio", address: "localhost", username: "dev", port: 22, online: true),
            MoshiCore.Host(id: "cloud", name: "Build Cloud", address: "build.test", username: "dev", port: 22, online: true),
            MoshiCore.Host(id: "ssh", name: "Atlas", address: "atlas.test", username: "dev", port: 22, online: true)
        ]
        func session(_ id: String, _ host: String, _ path: String, _ state: String, minutesAgo: Int) -> TerminalSession {
            TerminalSession(id: id, hostID: host, name: id, kind: .tmux, directory: path, state: state,
                            lastActivityAt: now.addingTimeInterval(-60 * Double(minutesAgo)).ISO8601Format())
        }
        // Activity order deliberately disagrees with status priority and alphabetical worktree order.
        let sessions = [
            session("notes", "ssh", "/srv/Notes", "idle", minutesAgo: 1),
            session("check", "local", "~/worktrees/ELO/alpha", "running", minutesAgo: 30),
            session("publish", "cloud", "/worktrees/ELO/bravo", "running", minutesAgo: 5),
            session("docs", "local", "~/worktrees/Docs/manual", "done", minutesAgo: 60),
            session("approval", "local", "~/worktrees/ELO/zulu", "waiting_permission", minutesAgo: 120)
        ]
        let bot = Bot(id: "reviewer", name: "ELO Reviewer", symbol: "eye", responsibility: "Review PRs",
                      runHostID: "local", hostIDs: [])
        let messages = [
            ChatMessage(id: "first", botID: bot.id, author: .user, text: "Review", createdAt: now.addingTimeInterval(-600)),
            ChatMessage(id: "last", botID: bot.id, author: .bot, text: "Ready", createdAt: now.addingTimeInterval(-120))
        ]
        let snapshot = WorkspaceSnapshot(hosts: hosts, stages: [], tasks: [], sessions: sessions, bots: [bot], messages: messages)
        return WorkspaceStore(initialSnapshot: snapshot)
    }

    private var botSnapshot: JSONValue {
        [
            "bots": [["id": "reviewer", "name": "ELO Reviewer", "responsibility": "Review PRs"]],
            "conversations": [
                ["id": "review", "kind": "direct", "memberIds": ["reviewer"],
                 "updatedAt": .string(now.addingTimeInterval(-120).ISO8601Format())],
                ["id": "team", "kind": "group", "name": "Release team",
                 "updatedAt": .string(now.addingTimeInterval(-900).ISO8601Format())],
                ["id": "thread", "kind": "thread", "name": "ELO child"]
            ],
            "replying": [["conversationId": "review"]]
        ]
    }

    private func dailyChat(_ id: String, title: String, pinned: Bool = false) -> DailyChatSummary {
        DailyChatSummary(id: id, title: title, driver: "claude", binding: ["model": "claude-sonnet-4-6"],
                         status: "idle", pinned: pinned, pinnedAt: pinned ? now.ISO8601Format() : nil,
                         updatedAt: now.ISO8601Format(), lastReplySeq: 0, readReplySeq: nil, unread: false,
                         hasPendingPrompt: false, permission: nil,
                         promotedTargets: [
                            .init(kind: "session", targetId: "check", hostId: "local", cwd: "~/worktrees/ELO/alpha", label: nil)
                         ])
    }

    private func isolatedDefaults() throws -> UserDefaults {
        let suite = "DualWorldRedesignTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        return defaults
    }
}
