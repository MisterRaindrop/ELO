import Foundation
import SwiftUI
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
        let nav = NavigationCoordinator()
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
        XCTAssertEqual(groups().flatMap(\.items).map(\.worktreeLabel), ["alpha", "bravo", "zulu"])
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
            localBots: store.snapshot.bots, localMessages: store.snapshot.messages, now: now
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
        XCTAssertEqual(home.idle.map(\.status), [.idle, .idle, .idle])
        XCTAssertEqual(home.idle.map(\.timeText), ["1m", "15m", "1h"])
    }

    func testLocalHomeUsesLastMessageForIdleBotsAndExcludesArchivedSessions() {
        let store = makeStore()
        let home = WorkHomeEngine.build(
            topology: store.topology, isRemote: false, macName: store.macName, botSnapshot: botSnapshot,
            localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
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
        let projection = WorkHomeEngine.buildInbox(
            inboxSnapshot: snapshot, topology: store.topology, isRemote: true, macName: store.macName,
            botSnapshot: botSnapshot, localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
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
            botSnapshot: botSnapshot, localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
            localArchivedEvents: ["session:done-1": "ev-done"], now: now
        )
        XCTAssertFalse(archivedLocally.inbox.contains { $0.id == "session:done-1" })
        XCTAssertTrue(archivedLocally.archived.contains { $0.id == "session:done-1" && $0.canUnarchive })

        let resurfaced = WorkHomeEngine.buildInbox(
            inboxSnapshot: snapshot, topology: store.topology, isRemote: true, macName: store.macName,
            botSnapshot: botSnapshot, localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
            localArchivedEvents: ["session:done-1": "ev-older"], now: now
        )
        XCTAssertTrue(resurfaced.inbox.contains { $0.id == "session:done-1" })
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

    // MARK: - Host directory browser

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

    private struct FixtureWorkspace: WorkspacePersistence {
        let snapshot: WorkspaceSnapshot
        func load() -> WorkspaceDocument? { WorkspaceDocument(snapshot: snapshot) }
        func save(_ document: WorkspaceDocument) {}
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
        return WorkspaceStore(persistence: FixtureWorkspace(snapshot: snapshot))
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
