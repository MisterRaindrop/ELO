import SwiftUI
import MoshiCore

enum AppTab: Hashable {
    case feed, chat, bot, system
}

enum WorkspaceCreationKind: String, CaseIterable, Identifiable, Hashable {
    case host, folder, worktree, session
    var id: String { rawValue }
    var title: String {
        switch self {
        case .host: "主机"
        case .folder: "文件夹"
        case .worktree: "Worktree"
        case .session: "会话"
        }
    }
}

struct SessionCreationPrefill: Hashable {
    let hostID: String?
    let directory: String?
    let prompt: String
}

enum PrimaryRoute: Hashable {
    case server(hostID: String)
    case project(projectID: String, hostID: String)
    case worktree(worktreeID: String, hostID: String)
    case workspaces(hostID: String?)
    case automations
    case createWorkspace(kind: WorkspaceCreationKind, session: SessionCreationPrefill? = nil)
    case sessionDetail(sessionID: String)
    case terminal(sessionID: String, siblingIDs: [String], messageID: String? = nil, openChat: Bool = false)
    case chat(conversationID: String)
    case dailyChat(chatID: String?)
    case workArchived
    case workbench(WorkbenchTool)
}

@Observable @MainActor final class NavigationCoordinator {
    let compact: Bool
    init(compact: Bool = UIDevice.current.userInterfaceIdiom != .pad) {
        self.compact = compact
    }

    var world: AppWorld = .work
    var shareImportGeneration = 0

    enum ComposerIntent: Equatable {
        case beginVoice
        case text(String)

        func appending(to draft: String) -> String {
            guard case let .text(text) = self, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return draft }
            return draft.isEmpty ? text : draft + "\n" + text
        }
    }

    private struct ComposerRequest {
        let scope: ConversationScope
        let intent: ComposerIntent
        let generation: UUID
    }
    private var composerRequest: ComposerRequest?
    private(set) var composerRequestID = UUID()

    func openComposer(_ chatID: String?, intent: ComposerIntent?, store: WorkspaceStore) {
        if compact { openDailyChat(chatID) }
        else {
            dismissOverlays()
            if selectedTab != .chat || chatPath.last != .dailyChat(chatID: chatID) {
                push(.dailyChat(chatID: chatID))
            }
        }
        composerRequest = intent.map {
            ComposerRequest(scope: store.dailyScope(chatID), intent: $0, generation: store.connectionGeneration)
        }
        composerRequestID = UUID()
    }

    func takeComposerIntent(for scope: ConversationScope, store: WorkspaceStore) -> ComposerIntent? {
        guard let request = composerRequest else { return nil }
        guard request.generation == store.connectionGeneration else { composerRequest = nil; return nil }
        guard request.scope == scope, selectedTab == .chat else { return nil }
        composerRequest = nil
        return request.intent
    }

    /// A create receipt belongs to one particular blank iPad page. A user may
    /// already have popped it and opened a different blank page in the meantime.
    func createdDailyChat(_ id: String, replacing pathID: UUID) {
        guard !compact, chatPathID == pathID, chatPath.last == .dailyChat(chatID: nil) else { return }
        chatPath[chatPath.count - 1] = .dailyChat(chatID: id)
        activeDailyChatID = id
    }

    var workRootPage: WorkRootPage = .home
    /// A nil ID shows the blank Chat home.
    var activeDailyChatID: String? {
        didSet { if oldValue != activeDailyChatID { composerRequest = nil } }
    }

    var showFullSearch = false
    var showFullSettings = false
    var fullSettingsPath: [SystemRoute] = []
    var showQuotaSheet = false
    var showNewWork = false
    var newWorkPrefill: SessionCreationPrefill? = nil
    var newWorkTargetBoardColumnID: String? = nil
    var showNewBot = false

    var selectedTab: AppTab = .feed {
        didSet { if selectedTab != .chat { composerRequest = nil } }
    }
    var feedPath: [PrimaryRoute] = []
    private(set) var chatPathID = UUID()
    var chatPath: [PrimaryRoute] = [] {
        didSet {
            if oldValue != chatPath {
                chatPathID = UUID()
                composerRequest = nil
            }
        }
    }
    var botPath: [PrimaryRoute] = []
    var systemPath: [SystemRoute] = []
    var drawerOpen = false
    /// Temporary single-host override on Home; clearing restores persisted multi-host selection.
    var soloHostID: String? = nil
    var homeShowsBoard = false
    var boardColumn: SessionBoardColumn = .waiting
    var boardColumnID: String? = nil
    var homeQuery = ""

    var showsBottomBar: Bool {
        switch selectedTab {
        case .feed: feedPath.isEmpty
        case .chat: chatPath.isEmpty
        case .bot: botPath.isEmpty
        case .system: systemPath.isEmpty
        }
    }

    var currentHostID: String? {
        guard selectedTab == .feed else { return nil }
        for route in feedPath.reversed() {
            switch route {
            case .server(let hostID): return hostID
            case .project(_, let hostID): return hostID
            case .worktree(_, let hostID): return hostID
            case .workspaces(let hostID): if let hostID { return hostID }
            default: continue
            }
        }
        return nil
    }

    func openDrawer() {
        withAnimation(.spring(response: 0.30, dampingFraction: 0.88)) {
            drawerOpen = true
        }
    }

    func closeDrawer() {
        withAnimation(.spring(response: 0.26, dampingFraction: 0.90)) {
            drawerOpen = false
        }
    }

    /// Clear only destinations belonging to the previous workspace. The
    /// app-level notification and Uplink requests are resolved separately.
    func workspaceChanged(to generation: UUID) {
        feedPath = []
        botPath = []
        if composerRequest?.generation != generation {
            composerRequest = nil
            activeDailyChatID = nil
            chatPath = []
        }
        soloHostID = nil
        homeQuery = ""
        boardColumnID = nil
        newWorkPrefill = nil
        newWorkTargetBoardColumnID = nil
        showNewWork = false
        showNewBot = false
        showFullSearch = false
        showQuotaSheet = false
        drawerOpen = false
    }

    func switchWorld(_ next: AppWorld, keepDrawer: Bool = true) {
        composerRequest = nil
        // Reselecting a world pops only its own navigation stack.
        if world == next {
            switch next {
            case .work where workRootPage != .home || homeShowsBoard || !feedPath.isEmpty:
                feedPath = []
                drawerOpen = false
            case .chat where activeDailyChatID != nil || !chatPath.isEmpty:
                chatPath = []
                drawerOpen = false
            default:
                break
            }
        }
        world = next
        workRootPage = .home
        homeShowsBoard = false
        activeDailyChatID = nil
        selectedTab = next == .chat ? .chat : .feed
        dismissOverlays()
        if !keepDrawer { drawerOpen = false }
    }

    private func dismissOverlays() {
        closeFullSearch()
        closeFullSettings()
        showQuotaSheet = false
        showNewWork = false
        newWorkTargetBoardColumnID = nil
        showNewBot = false
    }

    private func openWorkRoot(_ page: WorkRootPage) {
        world = .work
        workRootPage = page
        drawerOpen = false
        dismissOverlays()
        switch page {
        case .home, .board:
            homeShowsBoard = page == .board
            feedPath = []
            selectedTab = .feed
        case .bots:
            homeShowsBoard = false
            selectedTab = .bot
            botPath = []
        }
    }

    func openWorkHome() {
        openWorkRoot(.home)
    }

    func openWorkBoard(column: SessionBoardColumn? = nil) {
        openWorkRoot(.board)
        if let column { boardColumn = column }
    }

    func openBotsList() {
        openWorkRoot(.bots)
    }

    func openNewBot() {
        world = .work
        showNewBot = true
        drawerOpen = false
    }

    func openNewWork(prefill: SessionCreationPrefill? = nil, targetBoardColumnID: String? = nil) {
        world = .work
        newWorkPrefill = prefill
        newWorkTargetBoardColumnID = targetBoardColumnID
        showNewWork = true
        drawerOpen = false
    }

    func openFullSearch() {
        showFullSearch = true
        drawerOpen = false
    }

    func closeFullSearch() {
        showFullSearch = false
    }

    func openFullSettings(initialRoute: SystemRoute? = nil) {
        drawerOpen = false
        fullSettingsPath = initialRoute.map { [$0] } ?? []
        showFullSettings = true
    }

    func closeFullSettings() {
        showFullSettings = false
        fullSettingsPath = []
    }

    func openDailyChat(_ id: String?) {
        composerRequest = nil
        world = .chat
        activeDailyChatID = id
        chatPath = []
        selectedTab = .chat
        drawerOpen = false
        dismissOverlays()
    }

    func openBotConversation(_ conversationID: String) {
        world = .work
        workRootPage = .bots
        homeShowsBoard = false
        selectedTab = .bot
        dismissOverlays()
        botPath = [.chat(conversationID: conversationID)]
        showNewBot = false
        closeFullSearch()
        drawerOpen = false
    }

    func selectTab(_ tab: AppTab) {
        drawerOpen = false
        selectedTab = tab
        guard compact else { return }
        switch tab {
        case .feed: showWorkStack()
        case .chat: openDailyChat(nil)
        case .bot: openBotsList()
        case .system: openFullSettings(initialRoute: systemPath.last)
        }
    }

    private func showWorkStack() {
        world = .work
        selectedTab = .feed
        if workRootPage == .bots {
            workRootPage = .home
            homeShowsBoard = false
        }
        drawerOpen = false
        dismissOverlays()
    }

    func push(_ route: PrimaryRoute) {
        drawerOpen = false
        switch route {
        case .dailyChat(let id):
            if compact { openDailyChat(id) }
            else {
                world = .chat
                activeDailyChatID = id
                selectedTab = .chat
                chatPath.append(route)
            }
        case .chat:
            world = .work
            workRootPage = .bots
            homeShowsBoard = false
            selectedTab = .bot
            dismissOverlays()
            botPath.append(route)
        default:
            showWorkStack()
            feedPath.append(route)
        }
    }

    func openServer(_ hostID: String) {
        push(.server(hostID: hostID))
    }

    func openProject(_ projectID: String, hostID: String) {
        push(.project(projectID: projectID, hostID: hostID))
    }

    func openWorktree(_ worktreeID: String, hostID: String) {
        push(.worktree(worktreeID: worktreeID, hostID: hostID))
    }

    func openWorkspaces(hostID: String? = nil) {
        push(.workspaces(hostID: hostID))
    }

    func openAutomations() {
        push(.automations)
    }

    func openCreateWorkspace(_ kind: WorkspaceCreationKind = .host, session: SessionCreationPrefill? = nil) {
        push(.createWorkspace(kind: kind, session: session))
    }

    /// Keep hidden IDs in their persisted order, after the visible list.
    private func mergedOrder(_ visible: [String], existing: [String]) -> [String] {
        let included = Set(visible)
        return visible + existing.filter { !included.contains($0) }
    }

    private func movedOrder(_ visible: [String], existing: [String], id: String, target: String, after: Bool) -> [String]? {
        guard id != target else { return nil }
        var order = mergedOrder(visible, existing: existing)
        guard let from = order.firstIndex(of: id) else { return nil }
        order.remove(at: from)
        guard let to = order.firstIndex(of: target) else { return nil }
        order.insert(id, at: after ? to + 1 : to)
        return order
    }

    func moveHosts(visibleHostIDs: [String], from source: IndexSet, to destination: Int, store: WorkspaceStore) {
        var reordered = visibleHostIDs
        reordered.move(fromOffsets: source, toOffset: destination)
        let existing = store.preferences.hostOrder ?? store.hosts.map(\.id)
        let merged = mergedOrder(reordered, existing: existing)
        if merged != existing { store.preferences.hostOrder = merged }
    }

    func moveHost(_ hostID: String, relativeTo targetID: String, placeAfter: Bool, visibleHostIDs: [String], store: WorkspaceStore) {
        let existing = store.preferences.hostOrder ?? store.hosts.map(\.id)
        if let order = movedOrder(visibleHostIDs, existing: existing, id: hostID, target: targetID, after: placeAfter), order != existing {
            store.preferences.hostOrder = order
        }
    }

    private func updateOrder(_ key: WritableKeyPath<Preferences, [String: [String]]?>, parent: String,
                             store: WorkspaceStore, change: ([String]) -> [String]?) {
        var map = store.preferences[keyPath: key] ?? [:]
        guard let next = change(map[parent] ?? []), next != map[parent] else { return }
        map[parent] = next
        store.preferences[keyPath: key] = map
    }

    func moveFolders(hostID: String, visibleProjectIDs: [String], from source: IndexSet, to destination: Int, store: WorkspaceStore) {
        var reordered = visibleProjectIDs
        reordered.move(fromOffsets: source, toOffset: destination)
        updateOrder(\.folderOrderByHost, parent: hostID, store: store) { mergedOrder(reordered, existing: $0) }
    }

    func moveFolder(hostID: String, projectID: String, relativeTo targetID: String, placeAfter: Bool, visibleProjectIDs: [String], store: WorkspaceStore) {
        updateOrder(\.folderOrderByHost, parent: hostID, store: store) {
            movedOrder(visibleProjectIDs, existing: $0, id: projectID, target: targetID, after: placeAfter)
        }
    }

    func moveWorktrees(projectID: String, visibleWorktreeIDs: [String], from source: IndexSet, to destination: Int, store: WorkspaceStore) {
        var reordered = visibleWorktreeIDs
        reordered.move(fromOffsets: source, toOffset: destination)
        updateOrder(\.worktreeOrderByProject, parent: projectID, store: store) { mergedOrder(reordered, existing: $0) }
    }

    func moveWorktree(projectID: String, worktreeID: String, relativeTo targetID: String, placeAfter: Bool, visibleWorktreeIDs: [String], store: WorkspaceStore) {
        updateOrder(\.worktreeOrderByProject, parent: projectID, store: store) {
            movedOrder(visibleWorktreeIDs, existing: $0, id: worktreeID, target: targetID, after: placeAfter)
        }
    }

    func openPendingBoard() {
        openWorkBoard(column: .waiting)
    }

    func openTerminal(_ sessionID: String, siblings: [String] = [], messageID: String? = nil, openChat: Bool = false) {
        world = .work
        let ids = siblings.isEmpty ? [sessionID] : siblings
        push(.terminal(sessionID: sessionID, siblingIDs: ids, messageID: messageID, openChat: openChat))
    }

    func searchDestination(for hit: GlobalSearchHit, topology: WorkspaceTopology) -> PrimaryRoute? {
        if let id = hit.sessionId, let item = topology.sessionsByID[id] {
            guard hit.hostId == nil || hit.hostId == item.session.hostID else { return nil }
            if hit.messageId == nil, !item.isOpenable { return .sessionDetail(sessionID: id) }
            let siblings = topology.siblings(for: id).map(\.id)
            return .terminal(sessionID: id, siblingIDs: siblings.isEmpty ? [id] : siblings, messageID: hit.messageId)
        }
        guard let hostID = hit.hostId else { return nil }
        if let path = hit.directory, !path.isEmpty,
           let project = topology.projectsByHost[hostID]?.first(where: { project in
               project.worktrees.contains { $0.path == path }
           }) {
            return .project(projectID: project.id, hostID: hostID)
        }
        if let item = topology.sessions.first(where: { $0.session.hostID == hostID && $0.session.directory == hit.directory }) {
            return route(for: item, topology: topology)
        }
        return .server(hostID: hostID)
    }

    func openSessionDetail(_ sessionID: String) {
        push(.sessionDetail(sessionID: sessionID))
    }

    /// A cached row can still be visible during a refresh. Resolve again by
    /// connection and host before opening, even when the session ID was reused.
    func openProjectedSession(_ id: String, hostID: String, connection: UUID, store: WorkspaceStore) {
        guard connection == store.connectionGeneration, store.session(id)?.hostID == hostID else { return }
        let topology = store.topology
        guard let resolved = topology.sessionsByID[id] else { return }
        if resolved.column == .failed || resolved.column == .unavailable {
            openSessionDetail(id)
        } else {
            openSession(resolved, topology: topology)
        }
    }

    func openSession(_ resolved: ResolvedSession, topology: WorkspaceTopology) {
        world = .work
        push(route(for: resolved, topology: topology))
    }

    /// The page a session opens: its terminal when it can be reached, else its details.
    func route(for resolved: ResolvedSession, topology: WorkspaceTopology) -> PrimaryRoute {
        if resolved.isOpenable, resolved.worktree != nil {
            let siblings = topology.siblings(for: resolved.id).map(\.id)
            return .terminal(sessionID: resolved.id, siblingIDs: siblings.isEmpty ? [resolved.id] : siblings)
        }
        return .sessionDetail(sessionID: resolved.id)
    }

    /// Leaves whatever is open and shows one server's sessions.
    func showServer(_ hostID: String) {
        showWorkStack()
        feedPath = [.server(hostID: hostID)]
    }

    func effectiveHostIDs(store: WorkspaceStore) -> Set<String>? {
        guard soloHostID != nil || store.navigationPreferences.selectedServerIDs != nil else { return nil }
        let validIDs = Set(store.hosts.lazy.map(\.id))
        if let soloHostID, validIDs.contains(soloHostID) {
            return [soloHostID]
        }
        guard let saved = store.navigationPreferences.selectedServerIDs else { return nil }
        let filtered = Set(saved).intersection(validIDs)
        guard !filtered.isEmpty, filtered.count < validIDs.count else { return nil }
        return filtered
    }

    func selectedHostIDsForSheet(store: WorkspaceStore) -> Set<String> {
        selectedHosts(in: Set(store.hosts.lazy.map(\.id)), saved: store.navigationPreferences.selectedServerIDs)
    }

    func selectedHosts(in all: Set<String>, saved: [String]?) -> Set<String> {
        guard let saved else { return all }
        let filtered = all.intersection(saved)
        return filtered.isEmpty ? all : filtered
    }

    func toggleHostSelection(_ hostID: String, store: WorkspaceStore) {
        let all = Set(store.hosts.lazy.map(\.id))
        guard all.contains(hostID) else { return }
        var next = selectedHosts(in: all, saved: store.navigationPreferences.selectedServerIDs)
        if next.contains(hostID) {
            guard next.count > 1 else { return }
            next.remove(hostID)
        } else {
            next.insert(hostID)
        }
        soloHostID = nil
        store.preferences.selectedServerIDs = next.count == all.count ? nil : Array(next).sorted()
    }

    func selectAllHosts(store: WorkspaceStore) {
        soloHostID = nil
        if store.navigationPreferences.selectedServerIDs != nil { store.preferences.selectedServerIDs = nil }
    }

    func setSoloHost(_ hostID: String) {
        soloHostID = hostID
    }

    func clearSoloHost() {
        soloHostID = nil
    }
}
