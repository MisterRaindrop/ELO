import Foundation
import MoshiCore
import Observation

struct WorkHomeProjection: Equatable, Sendable {
    let active: [MinimalWorkHomeItem]
    let idle: [MinimalWorkHomeItem]
    let exceptions: [MinimalWorkHomeItem]
    let offlineHosts: [String]
    let botCount: Int
    var hasContent: Bool { !active.isEmpty || !idle.isEmpty || !exceptions.isEmpty || !offlineHosts.isEmpty }

    var waitingCount: Int { active.count { $0.status == .waiting } }
}

enum WorkHomeEngine {
    static func build(
        topology: WorkspaceTopology,
        isRemote: Bool,
        macName: String,
        botSnapshot: JSONValue,
        botStatuses: [String: BotMonitor.Status],
        localBots: [Bot],
        localMessages: [ChatMessage],
        archivedSessionIDs: Set<String> = [],
        titleOverrides: [String: String] = [:],
        now: Date = .now
    ) -> WorkHomeProjection {
        var active: [MinimalWorkHomeItem] = []
        var idle: [MinimalWorkHomeItem] = []
        var exceptions: [MinimalWorkHomeItem] = []
        var botCount = 0

        func append(_ item: MinimalWorkHomeItem) {
            switch item.status {
            case .waiting, .running: active.append(item)
            case .idle, .done: idle.append(item)
            case .failed, .unavailable: exceptions.append(item)
            }
        }

        for item in topology.sessions where !archivedSessionIDs.contains(item.id) {
            let session = item.session
            let status: MinimalWorkHomeStatus = switch item.column {
            case .waiting: .waiting
            case .running: .running
            case .paused: .idle
            case .done: .done
            case .failed: .failed
            case .unavailable: .unavailable
            }
            let host = item.host?.name ?? session.hostID
            let isLocal = SidebarGroupingEngine.hostKind(for: item.host, hostID: session.hostID, macName: macName) == .local
            let date = session.activityDate ?? item.task?.updatedAt
            append(MinimalWorkHomeItem(
                id: "session:\(item.id)", target: .session(id: item.id), hostID: session.hostID, isBot: false,
                title: SessionTitleStore.resolveTitle(session: session, cachedTitle: titleOverrides[session.id]),
                projectLabel: projectLabel(for: item), hostLabel: isLocal ? "本机" : host,
                status: status, timeText: relativeTimeLabel(from: date, now: now), sortDate: date ?? .distantPast
            ))
        }

        func appendBot(id: String, title: String, status: MinimalWorkHomeStatus, date: Date?) {
            botCount += 1
            append(MinimalWorkHomeItem(
                id: "bot:\(id)", target: .botConversation(id: id), hostID: nil, isBot: true,
                title: title, projectLabel: "Bot", hostLabel: "本机",
                status: status, timeText: relativeTimeLabel(from: date, now: now), sortDate: date ?? .distantPast
            ))
        }

        if isRemote {
            var botNames: [String: String] = [:]
            for bot in botSnapshot["bots"].array {
                if let id = bot["id"].string { botNames[id] = bot["name"].string }
            }
            for conversation in botSnapshot["conversations"].array {
                let kind = conversation["kind"].string
                guard kind == "direct" || kind == "group",
                      let id = conversation["id"].string, !id.isEmpty else { continue }
                let member = conversation["memberIds"].array.first?.string
                let title = kind == "group"
                    ? (conversation["name"].string ?? "群聊")
                    : (member.flatMap { botNames[$0] } ?? conversation["name"].string ?? "Bot")
                let status: MinimalWorkHomeStatus = switch botStatuses[id] ?? .idle {
                case .needsYou: .waiting
                case .running: .running
                case .idle: .idle
                }
                let date = conversation["updatedAt"].string.flatMap(botDate)
                appendBot(id: id, title: title, status: status, date: date)
            }
        } else {
            var lastMessageDates: [String: Date] = [:]
            for message in localMessages {
                lastMessageDates[message.botID] = max(lastMessageDates[message.botID] ?? .distantPast, message.createdAt)
            }
            for bot in localBots {
                appendBot(id: bot.id, title: bot.name, status: .idle, date: lastMessageDates[bot.id])
            }
        }

        active.sort { left, right in
            if left.status != right.status { return left.status == .waiting }
            return recentFirst(left, right)
        }
        idle.sort(by: recentFirst)
        exceptions.sort(by: recentFirst)
        if isRemote, botCount == 0 { botCount = botSnapshot["bots"].array.count }
        return WorkHomeProjection(active: active, idle: idle, exceptions: exceptions,
                                  offlineHosts: topology.hosts.filter { !$0.online }.map(\.name), botCount: botCount)
    }

    private static func botDate(_ stamp: String) -> Date? {
        (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(stamp))
            ?? (try? Date.ISO8601FormatStyle().parse(stamp))
    }

    static func relativeTimeLabel(from date: Date?, now: Date = .now) -> String {
        guard let date else { return "" }
        let minutes = Int(max(0, now.timeIntervalSince(date)) / 60)
        if minutes == 0 { return "刚刚" }
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h" }
        if hours < 48 { return "昨天" }
        return "\(hours / 24)天前"
    }

    private static func projectLabel(for item: ResolvedSession) -> String {
        if let name = item.project?.name ?? item.worktree?.projectName { return name }
        let directory = item.session.directory.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = (directory as NSString).lastPathComponent
        return ["", "/", "~", ".", ".."].contains(name) ? "Work" : name
    }

    private static func recentFirst(_ left: MinimalWorkHomeItem, _ right: MinimalWorkHomeItem) -> Bool {
        if left.sortDate != right.sortDate { return left.sortDate > right.sortDate }
        if left.title != right.title { return left.title < right.title }
        return left.id < right.id
    }
}

enum WorkHomePhase: Equatable {
    case disconnected, connecting, syncingCache, active, empty, partial, failed

    static func resolve(projection: WorkHomeProjection?, synced: Bool, failed: Bool, disconnected: Bool = false) -> Self {
        resolve(loaded: projection != nil, hasContent: projection?.hasContent == true,
                partial: projection?.offlineHosts.isEmpty == false || projection?.exceptions.isEmpty == false,
                empty: projection?.active.isEmpty == true, synced: synced, failed: failed, disconnected: disconnected)
    }

    static func resolve(loaded: Bool, hasContent: Bool, partial: Bool, empty: Bool,
                        synced: Bool, failed: Bool, disconnected: Bool) -> Self {
        if failed { return .failed }
        if disconnected { return .disconnected }
        guard loaded else { return .connecting }
        if !synced { return hasContent ? .syncingCache : .connecting }
        if partial { return .partial }
        return empty ? .empty : .active
    }
}

/// A single cache per compact window, independent of the drawer transition
/// and navigation stack lifetimes. Only the last result of each kind is retained.
@MainActor @Observable final class WorkProjectionCache {
    struct WorkspaceKey: Equatable, Sendable {
        let connection: UUID
        let topologyRevision: UInt64
        let macName: String
        let archiveRevision: UInt64
        let titleRevision: UInt64
    }
    struct HomeKey: Equatable, Sendable {
        let workspace: WorkspaceKey
        let isRemote: Bool
        let botRevision: UInt64?
    }
    struct BoardRowsKey: Equatable, Sendable {
        let workspace: WorkspaceKey
        let inboxRevision: UInt64
    }
    private struct BoardKey: Equatable, Sendable {
        let rows: BoardRowsKey
        let boardRevision: UInt64
    }
    struct DrawerKey: Equatable, Sendable {
        let workspace: WorkspaceKey
        let groupBy: SidebarGroupBy
        let sortBy: SidebarSortBy
        let hideIdle: Bool
    }
    struct ChatsKey: Equatable, Sendable {
        let connection: UUID
        let instance: String?
        let revision: UInt64?
    }
    let preferences: SidebarPreferencesStore
    let inbox = WorkInboxProjectionCache()
    @ObservationIgnored private var archivedIDs: Set<String>
    private(set) var archiveRevision: UInt64 = 0
    private(set) var home: (key: HomeKey, value: WorkHomeProjection)?
    let boardStore: WorkBoardStore
    private var boardRows: (key: BoardRowsKey, rows: [WorkInboxRowItem])?
    @ObservationIgnored private var board: (key: BoardKey, value: WorkBoardProjection)?
    private var botCount: (connection: UUID, value: Int)?
    private(set) var drawer: (key: DrawerKey, groups: [SidebarGroupModel], waitingCount: Int)?
    private(set) var chats: (key: ChatsKey, pinned: [DailyChatSummary], recent: [DailyChatSummary])?

    init(defaults: UserDefaults = .standard, boardStore: WorkBoardStore = .shared) {
        self.boardStore = boardStore
        preferences = SidebarPreferencesStore(defaults: defaults)
        archivedIDs = SessionArchiveStore.archivedIDs(defaults: defaults)
    }

    func updateArchive(_ ids: Set<String>) {
        guard ids != archivedIDs else { return }
        archivedIDs = ids
        archiveRevision &+= 1
    }

    func workspaceKey(_ store: WorkspaceStore) -> WorkspaceKey {
        WorkspaceKey(connection: store.connectionGeneration, topologyRevision: store.topologyRevision,
                     macName: store.macName, archiveRevision: archiveRevision,
                     titleRevision: SessionTitleStore.shared.revision)
    }

    func homeKey(_ store: WorkspaceStore) -> HomeKey {
        let monitor = BotMonitor.shared
        // The monitor's client identity is deliberately Observation-ignored.
        // Always observe its revision while remote, including before the first poll.
        let revision: UInt64?
        if store.isRemote {
            let version = monitor.botRevision
            revision = monitor.matches(store) ? version : nil
        } else {
            revision = store.localBotRevision
        }
        return HomeKey(workspace: workspaceKey(store), isRemote: store.isRemote, botRevision: revision)
    }

    func drawerKey(_ store: WorkspaceStore) -> DrawerKey {
        DrawerKey(workspace: workspaceKey(store), groupBy: preferences.groupBy,
                  sortBy: preferences.sortBy, hideIdle: preferences.hideIdle)
    }

    func chatsKey(_ store: WorkspaceStore, _ daily: DailyChatStore) -> ChatsKey {
        ChatsKey(connection: store.connectionGeneration, instance: store.remoteInstanceID,
                 revision: daily.matches(store) ? daily.chatsRevision : nil)
    }

    // Keep cached rows visible during a refresh, but never across connections.
    func visibleHome(_ store: WorkspaceStore) -> WorkHomeProjection? {
        guard home?.key.workspace.connection == store.connectionGeneration else { return nil }
        return home?.value
    }

    func visibleBotCount(_ store: WorkspaceStore) -> Int {
        guard let botCount, botCount.connection == store.connectionGeneration else { return 0 }
        return botCount.value
    }

    func visibleDrawer(_ store: WorkspaceStore) -> (groups: [SidebarGroupModel], waitingCount: Int)? {
        guard let drawer, drawer.key.workspace.connection == store.connectionGeneration else { return nil }
        return (drawer.groups, drawer.waitingCount)
    }

    func prepareHome(_ key: HomeKey, store: WorkspaceStore) async {
        guard home?.key != key, key == homeKey(store),
              let topology = await store.topology(for: key.workspace.topologyRevision),
              key == homeKey(store) else { return }
        let useMonitor = key.isRemote && key.botRevision != nil
        let snapshot: JSONValue = useMonitor ? BotMonitor.shared.snapshot : [:]
        let statuses = useMonitor ? BotMonitor.shared.statuses : [:]
        let bots = key.isRemote ? [] : store.bots
        let messages = key.isRemote ? [] : store.messages
        let titleOverrides = SessionTitleStore.shared.titlesBySessionID
        let projection = await Self.prepare { [archivedIDs, titleOverrides] in
            WorkHomeEngine.build(topology: topology, isRemote: key.isRemote, macName: key.workspace.macName,
                                 botSnapshot: snapshot, botStatuses: statuses, localBots: bots, localMessages: messages,
                                 archivedSessionIDs: archivedIDs, titleOverrides: titleOverrides)
        }
        guard !Task.isCancelled, key == homeKey(store) else { return }
        home = (key, projection)
        if botCount?.connection != key.workspace.connection || botCount?.value != projection.botCount {
            botCount = (key.workspace.connection, projection.botCount)
        }
    }

    func boardRowsKey(_ store: WorkspaceStore) -> BoardRowsKey {
        BoardRowsKey(workspace: workspaceKey(store), inboxRevision: WorkInboxStore.shared.revision)
    }

    // Joining inbox events and sorting runs off the main actor. Local edits only
    // repartition the prepared rows, so a swipe or picker tap takes effect immediately.
    func prepareBoard(_ key: BoardRowsKey, store: WorkspaceStore) async {
        guard boardRows?.key != key, key == boardRowsKey(store),
              let topology = await store.topology(for: key.workspace.topologyRevision),
              key == boardRowsKey(store) else { return }
        let snapshot = WorkInboxStore.shared.activeSnapshot(for: store)
        let titles = SessionTitleStore.shared.titlesBySessionID
        let rows = await Self.prepare {
            WorkHomeEngine.buildBoardRows(topology: topology, inboxSnapshot: snapshot,
                                          macName: key.workspace.macName, titleOverrides: titles)
        }
        guard !Task.isCancelled, key == boardRowsKey(store) else { return }
        boardRows = (key, rows)
    }

    func visibleBoard(_ store: WorkspaceStore) -> WorkBoardProjection? {
        guard let boardRows, boardRows.key.workspace.connection == store.connectionGeneration,
              boardStore.matchesScope(store) else { return nil }
        let key = BoardKey(rows: boardRows.key, boardRevision: boardStore.revision)
        if let board, board.key == key { return board.value }
        let value = WorkBoardProjection(rows: boardRows.rows, state: boardStore.state)
        board = (key, value)
        return value
    }

    func prepareDrawer(_ key: DrawerKey, store: WorkspaceStore) async {
        guard drawer?.key != key, key == drawerKey(store),
              let topology = await store.topology(for: key.workspace.topologyRevision),
              key == drawerKey(store) else { return }
        let titleOverrides = SessionTitleStore.shared.titlesBySessionID
        let result = await Self.prepare { [archivedIDs, titleOverrides] in
            let groups = SidebarGroupingEngine.buildGroups(
                topology: topology, macName: key.workspace.macName, groupBy: key.groupBy,
                sortBy: key.sortBy, hideIdle: key.hideIdle, archivedIDs: archivedIDs,
                titleOverrides: titleOverrides
            )
            let waiting = groups.reduce(0) { $0 + $1.items.count { $0.column == .waiting } }
            return (groups, waiting)
        }
        guard !Task.isCancelled, key == drawerKey(store) else { return }
        drawer = (key, result.0, result.1)
    }

    func prepareChats(_ key: ChatsKey, store: WorkspaceStore, daily: DailyChatStore) async {
        guard chats?.key != key, key == chatsKey(store, daily) else { return }
        let rows = key.revision == nil ? [] : daily.chats
        let result = await Self.prepare { SidebarGroupingEngine.partitionDailyChats(rows) }
        guard !Task.isCancelled, key == chatsKey(store, daily) else { return }
        chats = (key, result.pinned, result.recent)
    }

    @concurrent private static func prepare<Result: Sendable>(_ build: @Sendable () -> Result) async -> Result {
        build()
    }
}

// MARK: - 3-Bucket Work Inbox Model (Inbox / Working / Archived)

enum WorkInboxItemTone: Equatable, Hashable, Sendable {
    case waiting
    case failed
    case completed
    case running
    case idle
}

enum WorkInboxTarget: Equatable, Hashable, Sendable {
    case session(id: String)
    case botConversation(id: String)
    case connectorAccess(requestID: String)
}

struct WorkInboxRowItem: Identifiable, Equatable, Sendable {
    let id: String
    let target: WorkInboxTarget
    let title: String
    let projectLabel: String
    let hostLabel: String
    let tone: WorkInboxItemTone
    let statusLabel: String
    let timeText: String
    let sortDate: Date
    let unread: Bool
    let priorityRank: Int
    let canArchive: Bool
    let canUnarchive: Bool
    let sessionID: String?
    let inboxItem: MobileInboxItem?
    var hostID: String? = nil
    var summaryText: String? = nil
    var summaryProgress: String? = nil

    var readAction: InboxActionKind? {
        let action: InboxActionKind = unread ? .markRead : .markUnread
        return inboxItem?.actions.contains(action) == true ? action : nil
    }

    var metaMonoText: String {
        "\(projectLabel) · \(hostLabel)"
    }
}

struct WorkBoardProjection: Sendable {
    let rowsByColumn: [String: [WorkInboxRowItem]]
    let addableRows: [WorkInboxRowItem]

    init(rows: [WorkInboxRowItem], state: WorkBoardState) {
        let members = Set(state.boardSessionIDs)
        var grouped: [String: [WorkInboxRowItem]] = [:]
        var addable: [WorkInboxRowItem] = []
        for row in rows {
            guard let id = row.sessionID else { continue }
            if members.contains(id) {
                grouped[state.resolvedColumnID(for: id), default: []].append(row)
            } else {
                addable.append(row)
            }
        }
        rowsByColumn = grouped
        addableRows = addable
    }
}

struct WorkInboxProjection: Equatable, Sendable {
    let inbox: [WorkInboxRowItem]
    let working: [WorkInboxRowItem]
    let archived: [WorkInboxRowItem]

    var waitingCount: Int {
        inbox.count { $0.tone == .waiting }
    }
}

/// Persists local archive markers (`threadKey -> eventId`) for inbox items that either
/// come from fallback/offline snapshots or aren't directly settleable on the Mac host.
/// Whenever a thread emits a newer `eventId`, the stale local archive mark no longer matches
/// and the thread automatically resurfaces in the Inbox.
struct WorkInboxLocalArchiveStore: Sendable {
    private static let key = "moshi.workInboxLocalArchivedEvents.v1"
    private static let lock = NSLock()

    static func load(defaults: UserDefaults = .standard) -> [String: String] {
        lock.withLock {
            defaults.dictionary(forKey: key) as? [String: String] ?? [:]
        }
    }

    @discardableResult
    static func setArchived(
        _ archived: Bool,
        threadKey: String,
        eventID: String,
        defaults: UserDefaults = .standard
    ) -> [String: String] {
        lock.withLock {
            var map = defaults.dictionary(forKey: key) as? [String: String] ?? [:]
            guard !threadKey.isEmpty else { return map }
            if archived {
                map[threadKey] = eventID
            } else {
                map.removeValue(forKey: threadKey)
            }
            if map.isEmpty {
                defaults.removeObject(forKey: key)
            } else {
                defaults.set(map, forKey: key)
            }
            return map
        }
    }
}

extension WorkHomeEngine {
    static func buildInbox(
        inboxSnapshot: MobileInboxSnapshot?,
        topology: WorkspaceTopology,
        isRemote: Bool,
        macName: String,
        botSnapshot: JSONValue,
        botStatuses: [String: BotMonitor.Status],
        localBots: [Bot],
        localMessages: [ChatMessage],
        archivedSessionIDs: Set<String> = [],
        localArchivedEvents: [String: String] = [:],
        optimisticallyArchivedIDs: Set<String> = [],
        optimisticallyUnarchivedIDs: Set<String> = [],
        titleOverrides: [String: String] = [:],
        now: Date = .now
    ) -> WorkInboxProjection {
        var inbox: [WorkInboxRowItem] = []
        var working: [WorkInboxRowItem] = []
        var archived: [WorkInboxRowItem] = []

        var coveredSessionIDs: Set<String> = []
        var coveredBotConvIDs: Set<String> = []

        let hasLiveInbox = inboxSnapshot != nil && inboxSnapshot?.isFallback == false

        if let snapshot = inboxSnapshot, hasLiveInbox {
            for item in snapshot.items {
                // Enforce Dual-World isolation: never leak Chat world conversations into Work Home.
                guard item.source != .dailyChat else { continue }
                guard let target = target(for: item) else { continue }

                if let sid = item.sessionId, !sid.isEmpty { coveredSessionIDs.insert(sid) }
                if let botID = item.botConversationId, !botID.isEmpty { coveredBotConvIDs.insert(botID) }

                let isLocallyArchived = isItemLocallyArchived(
                    threadKey: item.threadKey,
                    eventID: item.eventId,
                    sessionID: item.sessionId,
                    archivedSessionIDs: archivedSessionIDs,
                    localArchivedEvents: localArchivedEvents
                )
                let isOptimisticallyArchived = optimisticallyArchivedIDs.contains(item.threadKey)
                let isOptimisticallyUnarchived = optimisticallyUnarchivedIDs.contains(item.threadKey)

                let resolvedBucket: InboxBucket = {
                    if item.bucket == .working { return .working }
                    if isOptimisticallyArchived { return .settled }
                    if isOptimisticallyUnarchived { return .inbox }
                    if item.archived || item.bucket == .settled || isLocallyArchived { return .settled }
                    return .inbox
                }()

                let row = makeInboxRow(
                    item, target: target, topology: topology,
                    macName: macName, titleOverrides: titleOverrides, now: now,
                    bucket: resolvedBucket, isLocallyArchived: isLocallyArchived
                )

                switch resolvedBucket {
                case .inbox: inbox.append(row)
                case .working: working.append(row)
                case .settled: archived.append(row)
                }
            }
        }

        // Supplement any sessions not covered by Mac's mobile:inbox snapshot (or full fallback when offline).
        for item in topology.sessions where !coveredSessionIDs.contains(item.id) {
            let session = item.session
            let key = "session:\(item.id)"
            let date = session.activityDate ?? item.task?.updatedAt
            let eventID = "local:\(item.column.rawValue):\(Int(date?.timeIntervalSince1970 ?? 0))"
            let isLocallyArchived = archivedSessionIDs.contains(item.id) || localArchivedEvents[key] == eventID
            let isOptimisticallyArchived = optimisticallyArchivedIDs.contains(key)
            let isOptimisticallyUnarchived = optimisticallyUnarchivedIDs.contains(key)

            // When live Mac inbox is active, uncovered sessions are typically plain idle terminals
            // or already-settled sessions, except active waiting/failed states.
            let defaultInInbox: Bool = switch item.column {
            case .waiting, .failed, .unavailable: true
            case .done: !hasLiveInbox
            case .paused, .running: false
            }

            let bucket: InboxBucket
            if item.column == .running {
                bucket = .working
            } else if !isOptimisticallyArchived && (isOptimisticallyUnarchived || (defaultInInbox && !isLocallyArchived)) {
                bucket = .inbox
            } else {
                bucket = .settled
            }
            let row = makeRuntimeRow(
                item, macName: macName, titleOverrides: titleOverrides, now: now,
                isArchivedBucket: item.column == .paused ? isLocallyArchived : bucket == .settled,
                canArchive: bucket == .inbox,
                canUnarchive: bucket == .settled && (isLocallyArchived || defaultInInbox)
            )
            switch bucket {
            case .inbox: inbox.append(row)
            case .working: working.append(row)
            case .settled: archived.append(row)
            }
        }

        // Supplement running/waiting Bots not already present in the live inbox snapshot.
        if isRemote {
            var botNames: [String: String] = [:]
            for bot in botSnapshot["bots"].array {
                if let id = bot["id"].string { botNames[id] = bot["name"].string }
            }
            for conversation in botSnapshot["conversations"].array {
                let kind = conversation["kind"].string
                guard kind == "direct" || kind == "group",
                      let id = conversation["id"].string, !id.isEmpty,
                      !coveredBotConvIDs.contains(id) else { continue }
                let member = conversation["memberIds"].array.first?.string
                let title = kind == "group"
                    ? (conversation["name"].string ?? "群聊")
                    : (member.flatMap { botNames[$0] } ?? conversation["name"].string ?? "Bot")
                let date = conversation["updatedAt"].string.flatMap(botDate)
                let key = "bot:\(id)"
                let eventID = "bot:\(Int(date?.timeIntervalSince1970 ?? 0))"
                let isLocallyArchived = localArchivedEvents[key] == eventID
                let isOptimisticallyArchived = optimisticallyArchivedIDs.contains(key)
                let isOptimisticallyUnarchived = optimisticallyUnarchivedIDs.contains(key)
                let status = botStatuses[id] ?? .idle
                let time = relativeTimeLabel(from: date, now: now)

                switch status {
                case .running:
                    working.append(WorkInboxRowItem(
                        id: key, target: .botConversation(id: id), title: title,
                        projectLabel: "Bot", hostLabel: "本机", tone: .running, statusLabel: "工作中",
                        timeText: time, sortDate: date ?? .distantPast, unread: false, priorityRank: 0,
                        canArchive: false, canUnarchive: false, sessionID: nil, inboxItem: nil
                    ))
                case .needsYou:
                    let inInbox = !isOptimisticallyArchived && (isOptimisticallyUnarchived || !isLocallyArchived)
                    let row = WorkInboxRowItem(
                        id: key, target: .botConversation(id: id), title: title,
                        projectLabel: "Bot", hostLabel: "本机", tone: .waiting,
                        statusLabel: inInbox ? "待处理" : "已归档", timeText: time, sortDate: date ?? .distantPast,
                        unread: inInbox, priorityRank: 1, canArchive: inInbox,
                        canUnarchive: !inInbox && isLocallyArchived, sessionID: nil, inboxItem: nil
                    )
                    if inInbox { inbox.append(row) } else { archived.append(row) }
                case .idle:
                    if !hasLiveInbox {
                        archived.append(WorkInboxRowItem(
                            id: key, target: .botConversation(id: id), title: title,
                            projectLabel: "Bot", hostLabel: "本机", tone: .idle, statusLabel: "空闲",
                            timeText: time, sortDate: date ?? .distantPast, unread: false, priorityRank: 6,
                            canArchive: false, canUnarchive: false, sessionID: nil, inboxItem: nil
                        ))
                    }
                }
            }
        } else if !hasLiveInbox {
            var lastMessageDates: [String: Date] = [:]
            for message in localMessages {
                lastMessageDates[message.botID] = max(lastMessageDates[message.botID] ?? .distantPast, message.createdAt)
            }
            for bot in localBots where !coveredBotConvIDs.contains(bot.id) {
                let date = lastMessageDates[bot.id]
                archived.append(WorkInboxRowItem(
                    id: "bot:\(bot.id)", target: .botConversation(id: bot.id), title: bot.name,
                    projectLabel: "Bot", hostLabel: "本机", tone: .idle, statusLabel: "空闲",
                    timeText: relativeTimeLabel(from: date, now: now), sortDate: date ?? .distantPast,
                    unread: false, priorityRank: 6, canArchive: false, canUnarchive: false,
                    sessionID: nil, inboxItem: nil
                ))
            }
        }

        inbox.sort { left, right in
            if left.priorityRank != right.priorityRank { return left.priorityRank < right.priorityRank }
            return inboxRecentFirst(left, right)
        }
        working.sort(by: inboxRecentFirst)
        archived.sort(by: inboxRecentFirst)
        return WorkInboxProjection(inbox: inbox, working: working, archived: archived)
    }

    /// The board and its picker have one row per live session. Inbox-only threads
    /// and archive decisions never determine membership or hide a runtime status.
    static func buildBoardRows(
        topology: WorkspaceTopology, inboxSnapshot: MobileInboxSnapshot?, macName: String,
        titleOverrides: [String: String] = [:], now: Date = .now
    ) -> [WorkInboxRowItem] {
        var events: [String: MobileInboxItem] = [:]
        if let snapshot = inboxSnapshot, !snapshot.isFallback {
            for event in snapshot.items {
                guard case .session(let id) = target(for: event) else { continue }
                if let previous = events[id], previous.timestamp >= event.timestamp { continue }
                events[id] = event
            }
        }
        return topology.sessions.map { session in
            if let event = events[session.id] {
                return makeInboxRow(event, target: .session(id: session.id), topology: topology,
                                    macName: macName, titleOverrides: titleOverrides, now: now)
            }
            return makeRuntimeRow(session, macName: macName, titleOverrides: titleOverrides, now: now)
        }.sorted(by: inboxRecentFirst)
    }

    private static func makeInboxRow(
        _ item: MobileInboxItem, target: WorkInboxTarget, topology: WorkspaceTopology,
        macName: String, titleOverrides: [String: String], now: Date,
        bucket: InboxBucket? = nil, isLocallyArchived: Bool = false
    ) -> WorkInboxRowItem {
        let resolvedSession = item.sessionId.flatMap { topology.sessionsByID[$0] }
        let date = item.timestamp > 0 ? Date(timeIntervalSince1970: item.timestamp / 1_000) : nil
        let (tone, statusLabel, priorityRank) = presentation(for: item, bucket: bucket)

        let resolvedTitle = [resolvedSession?.session.title, item.sessionId.flatMap { titleOverrides[$0] }, item.summaryTitle]
            .lazy
            .compactMap { SessionTitleStore.cleanTitle($0, agentSessionID: resolvedSession?.session.agentSessionID) }
            .first ?? item.title
        var displayed = Set([resolvedTitle])
        func detail(_ raw: String?) -> String? {
            guard let text = raw?.split(whereSeparator: \.isWhitespace).joined(separator: " "),
                  !text.isEmpty, displayed.insert(text).inserted else { return nil }
            return text
        }

        return WorkInboxRowItem(
            id: item.threadKey,
            target: target,
            title: resolvedTitle,
            projectLabel: projectLabel(for: item, resolved: resolvedSession),
            hostLabel: hostLabel(hostID: item.hostId, hostName: item.hostName, resolved: resolvedSession, macName: macName,
                                 host: topology.hosts.first { $0.id == item.hostId }),
            tone: tone,
            statusLabel: statusLabel,
            timeText: relativeTimeLabel(from: date, now: now),
            sortDate: date ?? .distantPast,
            unread: item.unread,
            priorityRank: priorityRank,
            canArchive: bucket == .inbox,
            canUnarchive: bucket == .settled && (item.actions.contains(.unarchive) || isLocallyArchived),
            sessionID: item.sessionId,
            inboxItem: item,
            hostID: item.hostId ?? resolvedSession?.session.hostID,
            summaryText: detail(item.summaryText),
            summaryProgress: detail(item.summaryProgress)
        )
    }

    private static func makeRuntimeRow(
        _ item: ResolvedSession, macName: String, titleOverrides: [String: String], now: Date,
        isArchivedBucket: Bool = false, canArchive: Bool = false, canUnarchive: Bool = false
    ) -> WorkInboxRowItem {
        let session = item.session
        let date = session.activityDate ?? item.task?.updatedAt
        let (tone, label, rank): (WorkInboxItemTone, String, Int)
        switch item.column {
        case .waiting:
            let waiting: String = switch session.attentionType ?? session.programStatusKind {
            case "permission": "等批准"
            case "plan": "等确认"
            case "question": "等回答"
            case "choice": "等你选择"
            default: "待处理"
            }
            (tone, label, rank) = (.waiting, waiting, waiting == "等批准" ? 0 : 1)
        case .running: (tone, label, rank) = (.running, "工作中", 0)
        case .failed: (tone, label, rank) = (.failed, "失败", 2)
        case .done: (tone, label, rank) = (.completed, "已完成", 4)
        case .unavailable: (tone, label, rank) = (.failed, "不可用", 2)
        case .paused: (tone, label, rank) = (.idle, "空闲", 6)
        }
        return WorkInboxRowItem(
            id: "session:\(item.id)", target: .session(id: item.id),
            title: SessionTitleStore.resolveTitle(session: session, cachedTitle: titleOverrides[session.id]),
            projectLabel: projectLabel(for: item),
            hostLabel: hostLabel(hostID: session.hostID, hostName: item.host?.name, resolved: item, macName: macName),
            tone: tone, statusLabel: isArchivedBucket ? "已归档" : label,
            timeText: relativeTimeLabel(from: date, now: now), sortDate: date ?? .distantPast,
            unread: !isArchivedBucket && (item.column == .waiting || item.column == .failed),
            priorityRank: rank, canArchive: canArchive, canUnarchive: canUnarchive,
            sessionID: item.id, inboxItem: nil, hostID: session.hostID
        )
    }

    private static func inboxRecentFirst(_ left: WorkInboxRowItem, _ right: WorkInboxRowItem) -> Bool {
        if left.sortDate != right.sortDate { return left.sortDate > right.sortDate }
        if left.title != right.title { return left.title < right.title }
        if left.id != right.id { return left.id < right.id }
        return false
    }

    private static func isItemLocallyArchived(
        threadKey: String,
        eventID: String,
        sessionID: String?,
        archivedSessionIDs: Set<String>,
        localArchivedEvents: [String: String]
    ) -> Bool {
        if localArchivedEvents[threadKey] == eventID { return true }
        if let sessionID, !sessionID.isEmpty, archivedSessionIDs.contains(sessionID) { return true }
        return false
    }

    private static func target(for item: MobileInboxItem) -> WorkInboxTarget? {
        switch item.source {
        case .session, .structuredChat:
            guard let sid = item.sessionId, !sid.isEmpty else { return nil }
            return .session(id: sid)
        case .bot:
            if let convID = item.botConversationId, !convID.isEmpty {
                return .botConversation(id: convID)
            }
            if let sid = item.sessionId, !sid.isEmpty {
                return .session(id: sid)
            }
            return nil
        case .connectorAccess:
            guard let reqID = item.accessRequestId, !reqID.isEmpty else { return nil }
            return .connectorAccess(requestID: reqID)
        case .dailyChat:
            return nil
        }
    }

    private static func presentation(
        for item: MobileInboxItem,
        bucket: InboxBucket?
    ) -> (tone: WorkInboxItemTone, label: String, rank: Int) {
        let isArchivedBucket = bucket == .settled
        switch item.state {
        case .waiting:
            let label: String = if item.source == .connectorAccess || item.waitingKind == .permission {
                "等批准"
            } else {
                switch item.waitingKind {
                case .plan: "等确认"
                case .question: "等回答"
                case .choice: "等你选择"
                case .bell, .waiting, .none: "待处理"
                case .permission: "等批准"
                }
            }
            let rank = item.isApproval ? 0 : 1
            return (.waiting, isArchivedBucket ? "已归档" : label, rank)
        case .failed:
            return (.failed, isArchivedBucket ? "已归档" : "失败", 2)
        case .interrupted:
            return (.waiting, isArchivedBucket ? "已归档" : "已中断", 3)
        case .completed:
            return (.completed, isArchivedBucket ? "已归档" : "已完成", item.unread ? 4 : 5)
        case .running:
            return (.running, "工作中", 0)
        case .idle, .unknown:
            // Only Home has inbox buckets. Board rows always show the live state.
            let archived = isArchivedBucket || (bucket != nil && item.archived)
            return (.idle, archived ? "已归档" : "空闲", 6)
        }
    }

    private static func projectLabel(for item: MobileInboxItem, resolved: ResolvedSession?) -> String {
        if item.source == .bot || item.source == .connectorAccess { return "Bot" }
        if let resolved { return projectLabel(for: resolved) }
        if let dir = item.directory?.trimmingCharacters(in: .whitespacesAndNewlines), !dir.isEmpty {
            let name = (dir as NSString).lastPathComponent
            if !["", "/", "~", ".", ".."].contains(name) { return name }
        }
        return "Work"
    }

    private static func hostLabel(
        hostID: String?,
        hostName: String?,
        resolved: ResolvedSession?,
        macName: String, host: MoshiCore.Host? = nil
    ) -> String {
        let rawHostID = (hostID ?? resolved?.session.hostID ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawName = (hostName ?? resolved?.host?.name ?? rawHostID).trimmingCharacters(in: .whitespacesAndNewlines)
        if let owner = host ?? resolved?.host, let local = owner.isLocal {
            return local ? "本机" : owner.name
        }
        let isLocal = ["mac", "local", "localhost"].contains(rawHostID.lowercased())
            || (!macName.isEmpty && rawName.caseInsensitiveCompare(macName) == .orderedSame)
        if isLocal { return "本机" }
        return rawName.isEmpty ? "本机" : rawName
    }
}

/// Shared live store backing both `MinimalWorkHomeView` and its pushed `WorkArchivedListView`
/// so swipe-to-archive / unarchive updates both screens instantaneously and stays synced with Mac.
@Observable @MainActor
final class WorkInboxStore {
    static let shared = WorkInboxStore()

    // Timestamp-only polls do not invalidate the shared inbox and archive projection.
    private(set) var revision: UInt64 = 0
    private var connection: UUID?
    private(set) var hasLiveSnapshot = false
    private(set) var inboxSnapshot: MobileInboxSnapshot? {
        didSet {
            let live = inboxSnapshot?.isFallback == false
            if live != hasLiveSnapshot { hasLiveSnapshot = live }
            if oldValue?.isFallback != inboxSnapshot?.isFallback || oldValue?.items != inboxSnapshot?.items {
                revision &+= 1
            }
        }
    }
    private(set) var inboxClient: MacClient?
    private var direct = false

    func ingestFederated(_ snapshot: MobileInboxSnapshot, store: WorkspaceStore) {
        guard store.isFederated else { return }
        inboxSnapshot = snapshot
        SessionTitleStore.shared.ingestInbox(snapshot, store: store)
    }
    private(set) var archivedSessionIDs: Set<String> = SessionArchiveStore.archivedIDs() {
        didSet { if oldValue != archivedSessionIDs { revision &+= 1 } }
    }
    private(set) var localArchivedEvents: [String: String] = WorkInboxLocalArchiveStore.load() {
        didSet { if oldValue != localArchivedEvents { revision &+= 1 } }
    }
    private(set) var optimisticallyArchivedIDs: Set<String> = [] {
        didSet { if oldValue != optimisticallyArchivedIDs { revision &+= 1 } }
    }
    private(set) var optimisticallyUnarchivedIDs: Set<String> = [] {
        didSet { if oldValue != optimisticallyUnarchivedIDs { revision &+= 1 } }
    }
    private(set) var loading = false
    private(set) var errorMessage: String?

    func activeSnapshot(for store: WorkspaceStore) -> MobileInboxSnapshot? {
        if store.isFederated { return store.federatedInbox }
        guard !direct, store.isRemote, connection == store.connectionGeneration, inboxClient === store.macClient else { return nil }
        return inboxSnapshot
    }

    func isLiveSnapshotReady(for store: WorkspaceStore) -> Bool {
        store.isRemote && connection == store.connectionGeneration && inboxClient === store.macClient && hasLiveSnapshot
    }

    func activeErrorMessage(for store: WorkspaceStore) -> String? {
        direct == store.isFederated && store.isRemote && connection == store.connectionGeneration &&
            inboxClient === store.macClient ? errorMessage : nil
    }

    func syncClientIfNeeded(_ store: WorkspaceStore) {
        if direct != store.isFederated || connection != store.connectionGeneration || inboxClient !== store.macClient {
            direct = store.isFederated
            connection = store.connectionGeneration
            loading = false
            inboxClient = store.macClient
            if hasLiveSnapshot { hasLiveSnapshot = false }
            inboxSnapshot = nil
            errorMessage = nil
            optimisticallyArchivedIDs.removeAll()
            optimisticallyUnarchivedIDs.removeAll()
        }
        reloadLocalArchives()
    }

    func reloadLocalArchives() {
        archivedSessionIDs = SessionArchiveStore.archivedIDs()
        localArchivedEvents = WorkInboxLocalArchiveStore.load()
    }

    func refresh(store: WorkspaceStore, silent: Bool) async {
        syncClientIfNeeded(store)
        if store.isFederated, let next = store.federatedInbox { ingestFederated(next, store: store); return }
        guard store.isRemote, let client = store.macClient else { return }
        let generation = store.connectionGeneration
        if !silent { loading = true }
        defer { if !silent, connection == generation { loading = false } }
        do {
            let next = try await store.mobileInbox()
            guard store.connectionGeneration == generation, connection == generation, store.macClient === client, !store.isFederated, !Task.isCancelled else { return }
            if inboxClient !== client { inboxClient = client }
            inboxSnapshot = next
            if errorMessage != nil { errorMessage = nil }
            SessionTitleStore.shared.ingestInbox(next, store: store)
        } catch {
            guard store.connectionGeneration == generation, connection == generation, store.macClient === client, !store.isFederated, !Task.isCancelled else { return }
            errorMessage = error.localizedDescription
        }
    }

    func toggleRead(_ item: WorkInboxRowItem, store: WorkspaceStore, silent: Bool = false) async {
        guard let action = item.readAction else { return }
        await syncAction(action, item: item, store: store, silent: silent)
    }

    @discardableResult
    private func syncAction(_ action: InboxActionKind, item: WorkInboxRowItem, store: WorkspaceStore, silent: Bool = false) async -> Bool {
        let generation = store.connectionGeneration
        let federated = store.isFederated
        guard connection == generation, direct == federated, store.isRemote,
              let inboxItem = item.inboxItem, inboxItem.actions.contains(action),
              activeSnapshot(for: store)?.isFallback == false,
              supportsActions(for: item, store: store) else { return false }
        let client = store.macClient
        func isCurrent() -> Bool {
            store.connectionGeneration == generation && connection == generation && direct == federated
                && store.macClient === client && store.isFederated == federated
        }
        do {
            let next = try await store.performInboxAction(action, event: inboxItem.event)
            guard isCurrent() else { return false }
            inboxClient = client
            inboxSnapshot = next
            errorMessage = nil
            SessionTitleStore.shared.ingestInbox(next, store: store)
            return true
        } catch {
            if !silent, isCurrent(), !Task.isCancelled { errorMessage = error.localizedDescription }
            return false
        }
    }

    func supportsActions(for item: WorkInboxRowItem, store: WorkspaceStore) -> Bool {
        if let id = item.hostID { return store.supports(command: "mobile:inbox-action", forHostID: id) }
        return !store.isFederated && store.capabilities.contains("mobile:inbox-action")
    }

    func archive(_ item: WorkInboxRowItem, store: WorkspaceStore) async {
        guard item.canArchive else { return }
        let generation = store.connectionGeneration
        let federated = store.isFederated
        guard connection == generation, direct == federated else { return }
        // Direct hosts already publish optimistic changes scoped to a single event.
        if !federated {
            optimisticallyUnarchivedIDs.remove(item.id)
            optimisticallyArchivedIDs.insert(item.id)
        }
        defer { if !federated, connection == generation { optimisticallyArchivedIDs.remove(item.id) } }
        if await syncAction(.archive, item: item, store: store) { return }
        guard store.connectionGeneration == generation, connection == generation,
              store.isFederated == federated, !Task.isCancelled else { return }

        // Local archive fallback (offline / non-settleable thread / legacy host).
        if let inboxItem = item.inboxItem {
            localArchivedEvents = WorkInboxLocalArchiveStore.setArchived(
                true, threadKey: inboxItem.threadKey, eventID: inboxItem.eventId
            )
        } else {
            if let sid = item.sessionID, !sid.isEmpty {
                archivedSessionIDs = SessionArchiveStore.setArchived(true, sessionID: sid)
            } else {
                let eventID = "bot:\(Int(item.sortDate.timeIntervalSince1970))"
                localArchivedEvents = WorkInboxLocalArchiveStore.setArchived(
                    true, threadKey: item.id, eventID: eventID
                )
            }
        }
    }

    func unarchive(_ item: WorkInboxRowItem, store: WorkspaceStore) async {
        guard item.canUnarchive else { return }
        let generation = store.connectionGeneration
        let federated = store.isFederated
        guard connection == generation, direct == federated else { return }
        if !federated {
            optimisticallyArchivedIDs.remove(item.id)
            optimisticallyUnarchivedIDs.insert(item.id)
        }
        defer { if !federated, connection == generation { optimisticallyUnarchivedIDs.remove(item.id) } }

        // Always clear any local archive marks first.
        if let sid = item.sessionID, !sid.isEmpty, archivedSessionIDs.contains(sid) {
            archivedSessionIDs = SessionArchiveStore.setArchived(false, sessionID: sid)
        }
        if localArchivedEvents[item.id] != nil {
            localArchivedEvents = WorkInboxLocalArchiveStore.setArchived(false, threadKey: item.id, eventID: "")
        }

        await syncAction(.unarchive, item: item, store: store)
    }
}
