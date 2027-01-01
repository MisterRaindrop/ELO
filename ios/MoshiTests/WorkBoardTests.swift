import Foundation
@testable import MoshiCore
import XCTest
@testable import Moshi

@MainActor final class WorkBoardTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func isolatedDefaults() throws -> UserDefaults {
        let suite = "WorkBoardTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        return defaults
    }

    func testDefaultColumnsAndPersistenceRoundTrip() throws {
        let defaults = try isolatedDefaults()
        let board = WorkBoardStore(defaults: defaults)
        XCTAssertEqual(board.columns.map(\.id), ["todo", "in-progress", "in-review", "completed"])
        XCTAssertEqual(board.columns.map(\.title), ["待办", "进行中", "审核中", "已完成"])
        XCTAssertEqual(board.defaultColumnID, "in-progress")
        XCTAssertTrue(board.boardSessionIDs.isEmpty)
        XCTAssertEqual(board.revision, 0)

        let custom = try XCTUnwrap(board.addColumn(title: "  Next\n"))
        XCTAssertEqual(custom.title, "Next")
        XCTAssertTrue(custom.id.hasPrefix("custom-"))
        XCTAssertEqual(custom.id, custom.id.lowercased())
        board.moveColumn(id: custom.id, direction: -1)
        XCTAssertTrue(board.renameColumn(id: "completed", title: "  验收  "))
        board.addSessions(["s2", "s1"], toColumn: custom.id)
        XCTAssertEqual(board.revision, 4)
        XCTAssertEqual(WorkBoardStore(defaults: defaults).state, board.state)
    }

    func testColumnValidationReorderingAndLimit() throws {
        let board = WorkBoardStore(defaults: try isolatedDefaults())
        XCTAssertNil(board.addColumn(title: "  "))
        XCTAssertNil(board.addColumn(title: " 待办\n"))
        let column = try XCTUnwrap(board.addColumn(title: "Next"))
        XCTAssertNil(board.addColumn(title: " neXT "))
        XCTAssertFalse(board.renameColumn(id: "todo", title: "NEXT"))
        XCTAssertFalse(board.renameColumn(id: column.id, title: "\n"))
        XCTAssertFalse(board.renameColumn(id: "missing", title: "valid"))
        board.moveColumn(id: column.id, direction: 1)
        board.moveColumn(id: "todo", direction: -1)
        board.moveColumn(id: "todo", direction: 2)
        XCTAssertEqual(board.revision, 1)
        XCTAssertTrue(board.renameColumn(id: column.id, title: " next "))
        XCTAssertEqual(board.columns.last?.title, "next")
        board.moveColumn(id: column.id, direction: -1)
        XCTAssertEqual(board.columns[3].id, column.id)
        board.moveColumn(id: column.id, direction: 1)
        XCTAssertEqual(board.columns.last?.id, column.id)
        for index in board.columns.count..<24 {
            XCTAssertNotNil(board.addColumn(title: "Column \(index)"))
        }
        XCTAssertEqual(board.columns.count, WorkBoardColumn.maxColumns)
        XCTAssertNil(board.addColumn(title: "Overflow"))
    }

    func testDeletingColumnsReassignsSessionsAndKeepsOneColumn() throws {
        let board = WorkBoardStore(defaults: try isolatedDefaults())
        board.addSessions(["a"], toColumn: "in-review")
        board.addSessions(["b"], toColumn: "in-progress")
        XCTAssertFalse(board.removeColumn(id: "missing"))
        XCTAssertTrue(board.removeColumn(id: "in-review"))
        XCTAssertEqual(board.columnBySessionID["a"], "in-progress")
        XCTAssertTrue(board.removeColumn(id: "in-progress"))
        XCTAssertEqual(board.defaultColumnID, "todo")
        XCTAssertEqual(board.columnBySessionID, ["a": "todo", "b": "todo"])
        XCTAssertTrue(board.removeColumn(id: "todo"))
        XCTAssertFalse(board.removeColumn(id: "completed"))
        XCTAssertEqual(board.columns.map(\.id), ["completed"])
        XCTAssertEqual(board.boardSessionIDs, ["a", "b"])
        XCTAssertEqual(board.resolvedColumnID(for: "b"), "completed")
        XCTAssertEqual(board.resolvedColumnID(for: "unknown"), "completed")
    }

    func testOrderedMembershipMovesFallbackAndClearingOnlyVisibleSessions() throws {
        let defaults = try isolatedDefaults()
        let board = WorkBoardStore(defaults: defaults)
        board.addSessions(["one", "", "two", "one", " ", "three"], toColumn: "todo")
        board.addSessions(["four", "one"], toColumn: "deleted")
        XCTAssertEqual(board.boardSessionIDs, ["one", "two", "three", "four"])
        XCTAssertEqual(board.resolvedColumnID(for: "one"), board.defaultColumnID)
        board.moveSession("four", toColumn: "completed")
        XCTAssertEqual(board.resolvedColumnID(for: "four"), "completed")
        board.clearColumn("todo", visibleSessionIDs: ["two", "four"])
        XCTAssertEqual(board.boardSessionIDs, ["one", "three", "four"])
        XCTAssertNil(board.columnBySessionID["two"])
        board.clearColumn("todo")
        XCTAssertEqual(board.boardSessionIDs, ["one", "four"])
        XCTAssertEqual(board.columnBySessionID, ["one": "in-progress", "four": "completed"])
        XCTAssertEqual(WorkBoardStore(defaults: defaults).state, board.state)
    }

    func testArchiveOnlyRemovesBoardMembershipAndAllowsReadding() async throws {
        let defaults = try isolatedDefaults()
        let board = WorkBoardStore(defaults: defaults)
        let store = workspace()
        let cache = WorkProjectionCache(defaults: defaults, boardStore: board)
        let snapshot = store.snapshot
        let archived = SessionArchiveStore.setArchived(true, sessionID: "other", defaults: defaults)
        let events = WorkInboxLocalArchiveStore.setArchived(true, threadKey: "session:s", eventID: "old", defaults: defaults)
        await cache.prepareDrawer(cache.drawerKey(store), store: store)
        await cache.prepareBoard(cache.boardRowsKey(store), store: store)
        let drawer = try XCTUnwrap(cache.visibleDrawer(store))
        XCTAssertEqual(drawer.groups.flatMap(\.items).map(\.id), ["s"])
        let inboxRevision = WorkInboxStore.shared.revision
        let globalArchive = SessionArchiveStore.archivedIDs()
        board.addSessions(["s", "other"], toColumn: "todo")
        XCTAssertEqual(cache.visibleBoard(store)?.rowsByColumn["todo"]?.compactMap(\.sessionID), ["s"])
        board.archiveFromBoard("s")
        board.archiveFromBoard("other")
        XCTAssertEqual(cache.visibleBoard(store)?.addableRows.compactMap(\.sessionID), ["s"])
        XCTAssertEqual(board.boardSessionIDs, [])
        XCTAssertTrue(board.columnBySessionID.isEmpty)
        XCTAssertTrue(WorkBoardStore(defaults: defaults).boardSessionIDs.isEmpty)
        XCTAssertEqual(SessionArchiveStore.archivedIDs(defaults: defaults), archived)
        XCTAssertEqual(SessionArchiveStore.archivedIDs(), globalArchive)
        XCTAssertEqual(WorkInboxLocalArchiveStore.load(defaults: defaults), events)
        XCTAssertEqual(WorkInboxStore.shared.revision, inboxRevision)
        XCTAssertEqual(cache.archiveRevision, 0)
        XCTAssertEqual(cache.visibleDrawer(store)?.groups, drawer.groups)
        XCTAssertEqual(store.snapshot, snapshot)
        board.addSessions(["s"], toColumn: "in-review")
        XCTAssertEqual(board.boardSessionIDs, ["s"])
        XCTAssertEqual(board.resolvedColumnID(for: "s"), "in-review")
        XCTAssertEqual(cache.visibleBoard(store)?.rowsByColumn["in-review"]?.compactMap(\.sessionID), ["s"])
    }

    func testMacPairingScopesAndReconnectWithEmptyTopology() async throws {
        final class EmptyDisk: WorkspacePersistence {
            func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
            func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
        }
        func client(_ device: String) -> MacClient {
            let pairing = PairedMac(baseURL: URL(string: "https://example.invalid")!, fingerprint: "test",
                                    token: "test", name: "Studio", deviceID: device)
            return MacClient(credentials: pairing)
        }

        let defaults = try isolatedDefaults()
        let board = WorkBoardStore(defaults: defaults)
        let store = workspace()
        let cache = WorkProjectionCache(defaults: defaults, boardStore: board)
        board.addSessions(["preview"], toColumn: "todo")
        try await store.connect(to: client("a"), persistence: EmptyDisk())
        XCTAssertFalse(board.matchesScope(store))
        board.syncScopeIfNeeded(store)
        XCTAssertTrue(board.boardSessionIDs.isEmpty)
        let column = try XCTUnwrap(board.addColumn(title: "A only"))
        board.addSessions(["s"], toColumn: column.id)
        let revision = board.revision
        board.syncScopeIfNeeded(store)
        XCTAssertEqual(board.revision, revision)
        await cache.prepareBoard(cache.boardRowsKey(store), store: store)
        XCTAssertTrue(try XCTUnwrap(cache.visibleBoard(store)).rowsByColumn.isEmpty)
        XCTAssertEqual(board.boardSessionIDs, ["s"])

        try await store.connect(to: client("b"), persistence: EmptyDisk())
        XCTAssertNil(cache.visibleBoard(store))
        board.syncScopeIfNeeded(store)
        XCTAssertEqual(board.columns, WorkBoardColumn.defaults)
        XCTAssertTrue(board.boardSessionIDs.isEmpty)
        board.addSessions(["s"], toColumn: "completed")
        try await store.connect(to: client("a"), persistence: EmptyDisk())
        board.syncScopeIfNeeded(store)
        XCTAssertEqual(board.columns.last, column)
        XCTAssertEqual(board.resolvedColumnID(for: "s"), column.id)
        let reloaded = WorkBoardStore(defaults: defaults)
        reloaded.syncScopeIfNeeded(store)
        XCTAssertEqual(reloaded.state, board.state)
        store.detach()
        board.syncScopeIfNeeded(store)
        XCTAssertEqual(board.boardSessionIDs, ["preview"])
    }

    func testDirectSpacesWithoutPrimaryClientKeepSeparateBoards() throws {
        let defaults = try isolatedDefaults()
        let board = WorkBoardStore(defaults: defaults)
        let store = workspace()
        board.addSessions(["preview"], toColumn: "todo")

        func selectSpace(_ scope: String) {
            store.configureFederation(scope: scope, nodes: [], discovery: .init(), defaults: defaults) { _ in
                throw MacError.disconnected
            }
            XCTAssertTrue(store.isRemote)
            XCTAssertNil(store.macClient)
            board.syncScopeIfNeeded(store)
            XCTAssertTrue(board.matchesScope(store))
        }

        selectSpace("space-a")
        XCTAssertTrue(board.boardSessionIDs.isEmpty)
        board.addSessions(["s"], toColumn: "in-review")
        selectSpace("space-b")
        XCTAssertTrue(board.boardSessionIDs.isEmpty)
        selectSpace("space-a")
        XCTAssertEqual(board.columnBySessionID, ["s": "in-review"])
        store.detach()
        board.syncScopeIfNeeded(store)
        XCTAssertEqual(board.boardSessionIDs, ["preview"])
    }

    func testLiveInboxMetadataAndStatusMatchHome() throws {
        let store = workspace()
        let snapshot = try inbox(state: "waiting", kind: "permission", summary: "Inbox summary",
                                 text: "  检查  发布流程 ", progress: "  已核对  2 项 ")
        let home = try XCTUnwrap(homeRows(store, snapshot).inbox.first)
        let row = try XCTUnwrap(boardRows(store, snapshot).first)
        XCTAssertEqual(row.title, "Native")
        XCTAssertEqual(row.summaryText, "检查 发布流程")
        XCTAssertEqual(row.summaryProgress, "已核对 2 项")
        XCTAssertEqual(row.metaMonoText, "ELO · 本机")
        XCTAssertEqual(row.statusLabel, "等批准")
        XCTAssertEqual(row.tone, .waiting)
        XCTAssertEqual(row.timeText, "2m")
        XCTAssertEqual(row.title, home.title)
        XCTAssertEqual(row.summaryText, home.summaryText)
        XCTAssertEqual(row.summaryProgress, home.summaryProgress)
        XCTAssertEqual(row.metaMonoText, home.metaMonoText)
        XCTAssertEqual(row.tone, home.tone)
        XCTAssertEqual(row.statusLabel, home.statusLabel)
        XCTAssertEqual(row.sortDate, home.sortDate)
        XCTAssertEqual(row.timeText, home.timeText)
        XCTAssertEqual(row.target, home.target)
        XCTAssertEqual(row.hostID, home.hostID)
        XCTAssertEqual(row.inboxItem, home.inboxItem)
        XCTAssertTrue(row.unread)
        XCTAssertTrue(row.matches(connection: store.connectionGeneration, store: store))
        XCTAssertFalse(row.matches(connection: UUID(), store: store))
        let nav = NavigationCoordinator(compact: true)
        row.open(coordinator: nav, connection: store.connectionGeneration, store: store)
        XCTAssertEqual(nav.feedPath, [.terminal(sessionID: "s", siblingIDs: ["s"])])
        for search in ["native", "发布", "核对", "elo", "本机", "等批准"] { XCTAssertTrue(row.matches(search: search)) }
        XCTAssertFalse(row.matches(search: "absent"))
    }

    func testBoardUsesInboxHostOwnershipAndDeduplicatesSummaryDetails() throws {
        var snapshot = workspace().snapshot
        snapshot.hosts.append(.init(id: "remote", name: "Build Server", address: "build.test",
                                    username: "dev", port: 22, online: true, isLocal: false))
        let store = WorkspaceStore(initialSnapshot: snapshot)
        let event = try inbox(state: "completed", text: " Native ", progress: "Native", hostID: "remote")
        let row = try XCTUnwrap(boardRows(store, event).first)
        XCTAssertEqual(row.hostLabel, "Build Server")
        XCTAssertEqual(row.hostLabel, homeRows(store, event).inbox.first?.hostLabel)
        XCTAssertNil(row.summaryText)
        XCTAssertNil(row.summaryProgress)

        let repeated = try inbox(state: "completed", text: "Review changes", progress: " Review   changes ")
        let repeatedRow = try XCTUnwrap(boardRows(store, repeated).first)
        XCTAssertEqual(repeatedRow.summaryText, "Review changes")
        XCTAssertNil(repeatedRow.summaryProgress)
    }

    func testSettledEventsShowLiveStatusOnBoardAndInPicker() throws {
        let store = workspace()
        let cases: [(String, String?, WorkInboxItemTone, String)] = [
            ("waiting", "permission", .waiting, "等批准"), ("waiting", "plan", .waiting, "等确认"),
            ("waiting", "question", .waiting, "等回答"), ("waiting", "choice", .waiting, "等你选择"),
            ("running", nil, .running, "工作中"), ("completed", nil, .completed, "已完成"),
            ("failed", nil, .failed, "失败"), ("interrupted", nil, .waiting, "已中断"),
            ("idle", nil, .idle, "空闲")
        ]
        let board = WorkBoardStore(defaults: try isolatedDefaults())
        for (state, kind, tone, label) in cases {
            let snapshot = try inbox(state: state, kind: kind, settled: true)
            let home = try XCTUnwrap(homeRows(store, snapshot).archived.first)
            if state != "running" { XCTAssertEqual(home.statusLabel, "已归档") }
            let rows = boardRows(store, snapshot)
            let picker = WorkBoardProjection(rows: rows, state: board.state)
            let row = try XCTUnwrap(picker.addableRows.first)
            XCTAssertEqual(row.statusLabel, label)
            XCTAssertEqual(row.tone, tone)
            XCTAssertFalse(row.canUnarchive)
            board.addSessions(["s"], toColumn: "todo")
            let added = WorkBoardProjection(rows: rows, state: board.state)
            XCTAssertTrue(added.addableRows.isEmpty)
            XCTAssertEqual(added.rowsByColumn["todo"], [row])
            board.archiveFromBoard("s")
        }
    }

    func testTitlePrecedenceAndRuntimeFallbackIgnoreHomeArchive() throws {
        let event = try inbox(state: "waiting", kind: "question", summary: "  检查  发布流程 ")
        let store = workspace()
        XCTAssertEqual(boardRows(store, event).first?.title, "Native")
        let untitled = workspace(title: "Untitled")
        XCTAssertEqual(boardRows(untitled, event).first?.title, "Cached")
        let semantic = WorkHomeEngine.buildBoardRows(topology: untitled.topology, inboxSnapshot: event, macName: "Studio")
        XCTAssertEqual(semantic.first?.title, "检查 发布流程")
        let generic = try inbox(state: "idle", summary: "Untitled")
        let fallback = WorkHomeEngine.buildBoardRows(topology: untitled.topology, inboxSnapshot: generic, macName: "Studio")
        XCTAssertEqual(fallback.first?.title, "Inbox fallback")
        let runtime = WorkHomeEngine.buildBoardRows(topology: untitled.topology, inboxSnapshot: nil, macName: "Studio")
        XCTAssertEqual(runtime.first?.title, "branch-name")

        let rows = boardRows(untitled, nil)
        let row = try XCTUnwrap(rows.first)
        XCTAssertEqual(row.title, "Cached")
        XCTAssertEqual(row.statusLabel, "等你选择")
        XCTAssertEqual(row.metaMonoText, "ELO · 本机")
        XCTAssertEqual(row.timeText, "5m")
        XCTAssertEqual(homeRows(untitled, nil, archived: ["s"]).archived.first?.statusLabel, "已归档")
        XCTAssertEqual(boardRows(untitled, .fallback(workspace: untitled.snapshot)), rows)
    }

    func testNewWorkTargetIsScopedToOnePresentation() {
        let nav = NavigationCoordinator(compact: true)
        nav.openWorkBoard(column: .running)
        nav.boardColumnID = "in-review"
        nav.openNewWork(targetBoardColumnID: "in-review")
        XCTAssertTrue(nav.showNewWork)
        XCTAssertEqual(nav.newWorkTargetBoardColumnID, "in-review")
        nav.openNewWork()
        XCTAssertNil(nav.newWorkTargetBoardColumnID)
        nav.openNewWork(targetBoardColumnID: "todo")
        nav.openWorkHome()
        XCTAssertNil(nav.newWorkTargetBoardColumnID)
        nav.openNewWork(targetBoardColumnID: "completed")
        nav.workspaceChanged(to: UUID())
        XCTAssertFalse(nav.showNewWork)
        XCTAssertNil(nav.newWorkTargetBoardColumnID)
        XCTAssertNil(nav.boardColumnID)
        XCTAssertEqual(nav.boardColumn, .running)
    }

    private func workspace(title: String? = "Native") -> WorkspaceStore {
        let host = MoshiCore.Host(id: "owner", name: "Office", address: "localhost", username: "dev", port: 22,
                                  online: true, isLocal: true)
        let session = TerminalSession(id: "s", hostID: host.id, name: "branch-name", kind: .tmux,
                                      directory: "~/worktrees/ELO/branch", state: "waiting", attentionType: "choice",
                                      lastActivityAt: now.addingTimeInterval(-300).ISO8601Format(), title: title)
        return WorkspaceStore(initialSnapshot: WorkspaceSnapshot(
            hosts: [host], stages: [], tasks: [], sessions: [session], bots: [], messages: []
        ))
    }

    private func inbox(state: String, kind: String? = nil, summary: String? = nil, text: String? = nil,
                       progress: String? = nil, hostID: String = "owner", settled: Bool = false) throws -> MobileInboxSnapshot {
        let event: JSONValue = [
            "threadKey": "session:s", "eventId": "event", "source": "session", "sessionId": "s",
            "bucket": .string(settled ? "settled" : "inbox"), "archived": .bool(settled),
            "hostId": .string(hostID), "hostName": "Office", "title": "Inbox fallback",
            "state": .string(state), "waitingKind": kind.map(JSONValue.string) ?? .null,
            "summaryTitle": summary.map(JSONValue.string) ?? .null, "priority": 0,
            "summaryText": text.map(JSONValue.string) ?? .null,
            "summaryProgress": progress.map(JSONValue.string) ?? .null,
            "timestamp": .number(now.addingTimeInterval(-120).timeIntervalSince1970 * 1_000),
            "unread": true, "bell": false, "actions": ["open", "markRead", "unarchive"]
        ]
        return try MobileInboxSnapshot.parse([
            "items": .array([event]), "badgeCount": .number(settled ? 0 : 1), "updatedAt": .string(now.ISO8601Format())
        ])
    }

    private func boardRows(_ store: WorkspaceStore, _ snapshot: MobileInboxSnapshot?) -> [WorkInboxRowItem] {
        WorkHomeEngine.buildBoardRows(topology: store.topology, inboxSnapshot: snapshot, macName: "Studio",
                                      titleOverrides: ["s": "Cached"], now: now)
    }

    private func homeRows(_ store: WorkspaceStore, _ snapshot: MobileInboxSnapshot?,
                          archived: Set<String> = []) -> WorkInboxProjection {
        WorkHomeEngine.buildInbox(inboxSnapshot: snapshot, topology: store.topology, isRemote: true, macName: "Studio",
                                  botSnapshot: [:], botStatuses: [:], localBots: [], localMessages: [],
                                  archivedSessionIDs: archived, titleOverrides: ["s": "Cached"], now: now)
    }
}
