import MoshiCore
import SwiftUI

struct HomeNavigationShell: View {
    let coordinator: NavigationCoordinator
    let dailyChats: DailyChatStore
    @Binding var showCommandPalette: Bool
    @Binding var showTriageInbox: Bool
    @Binding var showArchivedSessions: Bool
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var compactColumn: NavigationSplitViewColumn = .detail
    @State private var waitingCount = 0
    @State private var chatCount = 0
    @State private var botUpdateCount = 0
    @State private var quotaModel = DualQuotaRingModel()
    @State private var workCache = WorkProjectionCache()

    var body: some View {
        adaptiveShell
            .task(id: "\(store.connectionGeneration)-\(store.capabilities.count)-\(store.topologyRevision)") {
                SessionTitleStore.shared.syncConnectionIfNeeded(store)
                guard store.isRemote,
                      let topology = await store.topology(for: store.topologyRevision) else { return }
                await SessionTitleStore.shared.prefetch(sessions: topology.sessions, store: store)
            }
            .background {
            if UIDevice.current.userInterfaceIdiom == .pad {
                WaitingBadge(coordinator: coordinator, count: $waitingCount)
                ChatBadge(chats: dailyChats, count: $chatCount)
                BotBadge(count: $botUpdateCount)
            } else {
                WorkProjectionLoader(cache: workCache, dailyChats: dailyChats)
            }
        }
    }

    private func content(_ tab: AppTab) -> some View {
        HomeTabContent(tab: tab, coordinator: coordinator, dailyChats: dailyChats, workCache: workCache,
                       routeToken: routeToken(for: tab)).equatable()
    }

    private func routeToken(for tab: AppTab) -> Int {
        switch tab {
        case .feed: coordinator.feedPath.hashValue
        case .chat: coordinator.chatPath.hashValue
        case .bot: coordinator.botPath.hashValue
        case .system: coordinator.systemPath.hashValue
        }
    }

    @ViewBuilder
    private var adaptiveShell: some View {
        if UIDevice.current.userInterfaceIdiom == .pad {
            iPadSplitShell
        } else {
            compactDualWorldShell
        }
    }

    /// Zero-tab-bar Dual-World Minimalist Shell for iPhone (replaces the old 4-tab `TabView`).
    /// Strictly enforces HANDOVER-SPEC §1 & §5:
    /// - Zero bottom tab bar.
    /// - `[ Chat | Work ]` world switching exclusively inside `MinimalSidebarDrawerView`.
    /// - Full-screen native overlays for Search, Settings, New Work, and New Bot.
    private var compactDualWorldShell: some View {
        @Bindable var coordinator = coordinator

        return MinimalSidebarDrawerView(
            coordinator: coordinator, dailyChats: dailyChats, quotaModel: quotaModel,
            cache: workCache, canOpenFromEdge: canOpenDrawerFromEdge,
            protectsListRowSwipes: isWorkHomeRootScreen
        ) {
            Group {
                switch coordinator.world {
                case .work: compactWorkWorld
                case .chat: compactChatWorld
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.background.ignoresSafeArea())
        }
        .task(id: store.macClient.map(ObjectIdentifier.init)) {
            await quotaModel.refreshIfNeeded(store: store)
        }
        .fullScreenCover(isPresented: $coordinator.showFullSearch) {
            MinimalSearchView(
                world: coordinator.world,
                coordinator: coordinator,
                dailyChats: dailyChats,
                onDismiss: { coordinator.closeFullSearch() }
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .fullScreenCover(isPresented: $coordinator.showFullSettings) {
            MinimalSettingsView(
                path: $coordinator.fullSettingsPath,
                coordinator: coordinator,
                quotaSummaryPercent: quotaModel.data.claudePercentText == "—" ? nil : quotaModel.data.claudePercentText,
                onClose: { coordinator.closeFullSettings() }
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .fullScreenCover(isPresented: $coordinator.showNewWork) {
            MinimalNewWorkView(
                prefill: coordinator.newWorkPrefill,
                onCreated: { session in
                    if let targetColumnID = coordinator.newWorkTargetBoardColumnID {
                        let board = WorkBoardStore.shared
                        board.syncScopeIfNeeded(store)
                        board.addSessions([session.id], toColumn: targetColumnID)
                        coordinator.newWorkTargetBoardColumnID = nil
                    }
                    coordinator.showNewWork = false
                    coordinator.newWorkPrefill = nil
                    let siblings = store.topology.siblings(for: session.id).map(\.id)
                    coordinator.openTerminal(session.id, siblings: siblings)
                },
                onDismiss: {
                    coordinator.showNewWork = false
                    coordinator.newWorkPrefill = nil
                    coordinator.newWorkTargetBoardColumnID = nil
                }
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .fullScreenCover(isPresented: $coordinator.showNewBot) {
            MinimalNewBotView(
                onCreated: { conversationID in
                    coordinator.openBotConversation(conversationID)
                },
                onCancel: {
                    coordinator.showNewBot = false
                }
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .sheet(isPresented: $coordinator.showQuotaSheet) {
            MinimalQuotaDetailSheet(quotaModel: quotaModel, coordinator: coordinator)
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
        }
    }

    private var canOpenDrawerFromEdge: Bool {
        if coordinator.world == .work && coordinator.workRootPage == .board { return false }
        return isCompactRootScreen
    }

    private var isCompactRootScreen: Bool {
        switch coordinator.world {
        case .work:
            switch coordinator.workRootPage {
            case .bots: coordinator.botPath.isEmpty
            case .home, .board: coordinator.feedPath.isEmpty
            }
        case .chat:
            coordinator.chatPath.isEmpty
        }
    }

    private var isWorkHomeRootScreen: Bool {
        coordinator.world == .work && coordinator.workRootPage == .home && coordinator.feedPath.isEmpty
    }

    @ViewBuilder
    private var compactWorkWorld: some View {
        @Bindable var coordinator = coordinator
        if coordinator.workRootPage == .bots {
            NavigationStack(path: $coordinator.botPath) {
                MinimalBotsListView(coordinator: coordinator)
                    .navigationDestination(for: PrimaryRoute.self) { route in
                        compactDestination(route)
                    }
            }
        } else {
            NavigationStack(path: $coordinator.feedPath) {
                Group {
                    switch coordinator.workRootPage {
                    case .board:
                        MinimalWorkBoardView(coordinator: coordinator)
                            .id(store.connectionGeneration)
                            .environment(workCache)
                    case .home, .bots:
                        MinimalWorkHomeView(coordinator: coordinator, cache: workCache)
                    }
                }
                .navigationDestination(for: PrimaryRoute.self) { route in
                    compactDestination(route)
                }
            }
        }
    }

    @ViewBuilder
    private var compactChatWorld: some View {
        @Bindable var coordinator = coordinator
        NavigationStack(path: $coordinator.chatPath) {
            Group {
                if let chatID = coordinator.activeDailyChatID {
                    DailyChatConversationView(
                        chatID: chatID,
                        chats: dailyChats,
                        coordinator: coordinator,
                        showDrawerButton: true
                    )
                    .id(store.dailyScope(chatID))
                } else {
                    MinimalChatHomeView(coordinator: coordinator, dailyChats: dailyChats)
                        .id(store.dailyScope(nil))
                        .id(coordinator.shareImportGeneration)
                }
            }
            .navigationDestination(for: PrimaryRoute.self) { route in
                compactDestination(route)
            }
        }
    }

    @ViewBuilder
    private func compactDestination(_ route: PrimaryRoute) -> some View {
        switch route {
        case .server(let hostID):
            ServerDetailView(hostID: hostID, coordinator: coordinator)
        case .project(let projectID, let hostID):
            ProjectWorktreesView(projectID: projectID, hostID: hostID, coordinator: coordinator)
        case .worktree(let worktreeID, let hostID):
            WorktreeDetailView(worktreeID: worktreeID, hostID: hostID, coordinator: coordinator)
        case .workspaces(let hostID):
            WorkspacesDirectoryView(onlyHostID: hostID, coordinator: coordinator)
        case .automations:
            AutomationsListView(coordinator: coordinator)
        case .createWorkspace(let kind, let session):
            WorkspaceCreateView(initialKind: kind, coordinator: coordinator, sessionPrefill: session)
        case .sessionDetail(let sessionID):
            WorkSessionDestination(sessionID: sessionID) {
                SessionLinkDetailView(sessionID: sessionID, coordinator: coordinator)
            }
        case .terminal(let sessionID, let siblingIDs, let messageID, let openChat):
            WorkSessionDestination(sessionID: sessionID) {
                SessionPagerView(sessionID: sessionID, sessionIDs: siblingIDs, coordinator: coordinator,
                                 messageID: messageID, openChat: openChat)
            }
        case .chat(let id):
            AppDestination(route: .chat(id))
        case .dailyChat(let id):
            DailyChatConversationView(chatID: id, chats: dailyChats, coordinator: coordinator)
                .id(store.dailyScope(id))
                .id(coordinator.shareImportGeneration)
        case .workArchived:
            WorkArchivedListView(coordinator: coordinator, cache: workCache)
        case .workbench(let tool):
            switch tool {
            case .reviews: WorkbenchPRMRView()
            case .board:
                WorkbenchTaskBoardView { session, _ in
                    let topology = store.topology
                    if let resolved = topology.sessionsByID[session.id] {
                        coordinator.openSession(resolved, topology: topology)
                    }
                }
            case .automation: WorkbenchAutomationView()
            case .knowledge: WorkbenchKnowledgeView()
            case .web: HostPreviewView()
            case .simulator: SimulatorPreviewView()
            case .mcp: WorkbenchMCPView()
            }
        }
    }

    private var iPadSplitShell: some View {
        NavigationSplitView(preferredCompactColumn: $compactColumn) {
            List {
                Section("导航") {
                    iPadSidebarButton(lang.t("Servers", zh: "服务器"), symbol: "server.rack", badge: waitingCount, selected: coordinator.selectedTab == .feed) {
                        coordinator.selectTab(.feed)
                    }
                    iPadSidebarButton("Chat", symbol: "bubble.left", badge: chatCount, selected: coordinator.selectedTab == .chat) {
                        coordinator.selectTab(.chat)
                    }
                    iPadSidebarButton("Bot", symbol: "cpu", badge: botUpdateCount, selected: coordinator.selectedTab == .bot) {
                        coordinator.selectTab(.bot)
                    }
                    iPadSidebarButton(lang.t("Settings", zh: "设置"), symbol: "gearshape", badge: 0, selected: coordinator.selectedTab == .system) {
                        coordinator.selectTab(.system)
                    }
                }
                Section("快捷操作") {
                    Button {
                        showTriageInbox = true
                    } label: {
                        Label("待办收件箱", systemImage: "tray")
                    }
                    Button {
                        coordinator.openPendingBoard()
                        compactColumn = .detail
                    } label: {
                        Label("待处理看板", systemImage: "square.grid.2x2")
                    }
                    Button {
                        showArchivedSessions = true
                    } label: {
                        Label("已归档会话", systemImage: "archivebox")
                    }
                    Button {
                        showCommandPalette = true
                    } label: {
                        Label("快速命令 (⌘K)", systemImage: "command")
                    }
                }
            }
            .listStyle(.sidebar)
            .navigationTitle("ELO")
        } detail: {
            content(coordinator.selectedTab)
        }
        .onChange(of: coordinator.feedPath) { _, path in if !path.isEmpty { compactColumn = .detail } }
        .onChange(of: coordinator.chatPath) { _, path in if !path.isEmpty { compactColumn = .detail } }
        .onChange(of: coordinator.botPath) { _, path in if !path.isEmpty { compactColumn = .detail } }
        .onChange(of: coordinator.systemPath) { _, path in if !path.isEmpty { compactColumn = .detail } }
    }

    private func iPadSidebarButton(_ title: String, symbol: String, badge: Int, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            action()
            compactColumn = .detail
        } label: {
            HStack {
                Label(title, systemImage: symbol)
                    .fontWeight(selected ? .semibold : .regular)
                Spacer()
                if badge > 0 {
                    Text("\(badge)")
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(palette.needBackground, in: Capsule())
                        .foregroundStyle(palette.need)
                }
            }
        }
        .buttonStyle(.plain)
    }

    private func tabLabel(_ title: String, symbol: String, selected: Bool) -> some View {
        Label(title, systemImage: symbol)
            .environment(\.symbolVariants, selected ? .fill : .none)
    }
}

/// A badge change can update tab labels without rebuilding the four stacks.
/// SwiftUI still observes each stack's own path and environment.
private struct HomeTabContent: View, Equatable {
    let tab: AppTab
    let coordinator: NavigationCoordinator
    let dailyChats: DailyChatStore
    let workCache: WorkProjectionCache
    let routeToken: Int
    @Environment(WorkspaceStore.self) private var store

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.tab == rhs.tab && lhs.routeToken == rhs.routeToken
            && lhs.coordinator === rhs.coordinator && lhs.dailyChats === rhs.dailyChats && lhs.workCache === rhs.workCache
    }

    var body: some View {
        @Bindable var coordinator = coordinator
        switch tab {
        case .feed:
            NavigationStack(path: $coordinator.feedPath) {
                ServerHomeView(coordinator: coordinator)
                    .navigationDestination(for: PrimaryRoute.self, destination: primaryDestination)
            }
        case .chat:
            NavigationStack(path: $coordinator.chatPath) {
                DailyChatListView(chats: dailyChats, coordinator: coordinator)
                    .navigationDestination(for: PrimaryRoute.self, destination: primaryDestination)
            }
        case .bot:
            BotHomeView(path: $coordinator.botPath)
        case .system:
            SystemHomeView(path: $coordinator.systemPath, coordinator: coordinator)
        }
    }

    @ViewBuilder private func primaryDestination(_ route: PrimaryRoute) -> some View {
        switch route {
        case .server(let hostID):
            ServerDetailView(hostID: hostID, coordinator: coordinator)
        case .project(let projectID, let hostID):
            ProjectWorktreesView(projectID: projectID, hostID: hostID, coordinator: coordinator)
        case .worktree(let worktreeID, let hostID):
            WorktreeDetailView(worktreeID: worktreeID, hostID: hostID, coordinator: coordinator)
        case .workspaces(let hostID):
            WorkspacesDirectoryView(onlyHostID: hostID, coordinator: coordinator)
        case .automations:
            AutomationsListView(coordinator: coordinator)
        case .createWorkspace(let kind, let session):
            WorkspaceCreateView(initialKind: kind, coordinator: coordinator, sessionPrefill: session)
        case .sessionDetail(let sessionID):
            WorkSessionDestination(sessionID: sessionID) {
                SessionLinkDetailView(sessionID: sessionID, coordinator: coordinator)
            }
        case .terminal(let sessionID, let siblingIDs, let messageID, let openChat):
            WorkSessionDestination(sessionID: sessionID) {
                SessionPagerView(sessionID: sessionID, sessionIDs: siblingIDs, coordinator: coordinator,
                                 messageID: messageID, openChat: openChat)
            }
        case .chat(let id):
            AppDestination(route: .chat(id))
        case .dailyChat(let id):
            DailyChatConversationView(chatID: id, chats: dailyChats, coordinator: coordinator)
                .id(store.dailyScope(id))
                .id(coordinator.shareImportGeneration)
        case .workArchived:
            WorkArchivedListView(coordinator: coordinator, cache: workCache)
        case .workbench(let tool):
            workbenchDestination(tool)
        }
    }

    @ViewBuilder private func workbenchDestination(_ tool: WorkbenchTool) -> some View {
        switch tool {
        case .reviews: WorkbenchPRMRView()
        case .board:
            WorkbenchTaskBoardView { session, _ in
                let topology = store.topology
                if let resolved = topology.sessionsByID[session.id] {
                    coordinator.openSession(resolved, topology: topology)
                }
            }
        case .automation: WorkbenchAutomationView()
        case .knowledge: WorkbenchKnowledgeView()
        case .web: HostPreviewView()
        case .simulator: SimulatorPreviewView()
        case .mcp: WorkbenchMCPView()
        }
    }
}

/// Work can route an unlinked or failed session to details instead of the
/// pager. Neither path should construct a terminal for a structured chat.
private struct WorkSessionDestination<Fallback: View>: View {
    let sessionID: String
    @ViewBuilder let fallback: () -> Fallback
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        if store.session(sessionID)?.isStructuredChat == true || sessionID.hasPrefix("chat:") {
            RemoteStructuredChatView(sessionID: sessionID)
        } else {
            fallback()
        }
    }
}

private struct WaitingBadge: View {
    let coordinator: NavigationCoordinator
    @Binding var count: Int
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        let scope = coordinator.effectiveHostIDs(store: store)
        let waiting = HomeBadgeCounts.waiting(in: store.topology, hostIDs: scope)
        Color.clear.onChange(of: waiting, initial: true) { _, value in count = value }
    }
}

private struct ChatBadge: View {
    let chats: DailyChatStore
    @Binding var count: Int
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        let unread = DailyChatStore.supported(store) ? chats.unreadCount : 0
        Color.clear.onChange(of: unread, initial: true) { _, value in count = value }
    }
}

private struct BotBadge: View {
    @Binding var count: Int
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        let enabled = store.isRemote && store.capabilities.contains("mobile:bot-snapshot")
        let unread = enabled ? HomeBadgeCounts.botUpdates(in: BotMonitor.shared.snapshot) : 0
        Color.clear.onChange(of: unread, initial: true) { _, value in count = value }
    }
}

enum HomeBadgeCounts {
    static func waiting(in topology: WorkspaceTopology, hostIDs: Set<String>?) -> Int {
        topology.sessions.count { item in
            item.column == .waiting && (hostIDs?.contains(item.session.hostID) ?? true)
        }
    }

    /// Match BotMonitor.status priority without filtering every execution and thread per chat.
    static func botUpdates(in snapshot: JSONValue) -> Int {
        var waiting = Set<String>()
        var running = Set<String>()
        for execution in snapshot["executions"].array {
            guard let id = execution["conversationId"].string else { continue }
            switch execution["state"].string {
            case "waiting_approval": waiting.insert(id)
            case "waiting_user" where execution["waitingFor"].string != "paused": waiting.insert(id)
            case "queued", "understanding", "running", "verifying", "reconnecting": running.insert(id)
            default: break
            }
        }
        for reply in snapshot["replying"].array {
            if let id = reply["conversationId"].string { running.insert(id) }
        }
        var other = false
        for thread in snapshot["threads"].array {
            let pending = thread["status"].string == "waiting"
            if pending || thread["unread"].bool { other = true }
            if pending, let id = thread["parentId"].string, !running.contains(id) { waiting.insert(id) }
        }
        let chats = snapshot["conversations"].array.count { conversation in
            conversation["unread"].bool || (conversation["unreadCount"].number ?? 0) > 0
                || conversation["id"].string.map(waiting.contains) == true
        }
        if chats > 0 { return chats }
        return other || snapshot["needsYou"].array.contains {
            $0["kind"].string != "session" && ($0["conversationId"].string != nil || $0["botId"].string != nil)
        } ? 1 : 0
    }
}

/// Isolate projection invalidation from navigation and interactive dragging.
/// Neither opening the drawer nor collapsing a folder schedules any rebuild.
private struct WorkProjectionLoader: View {
    let cache: WorkProjectionCache
    let dailyChats: DailyChatStore
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        let home = cache.homeKey(store)
        let drawer = cache.drawerKey(store)
        let chats = cache.chatsKey(store, dailyChats)
        Color.clear
            .task(id: home) { await cache.prepareHome(home, store: store) }
            .task(id: drawer) { await cache.prepareDrawer(drawer, store: store) }
            .task(id: chats) { await cache.prepareChats(chats, store: store, daily: dailyChats) }
            .onReceive(NotificationCenter.default.publisher(for: SessionArchiveStore.didChange)
                .receive(on: RunLoop.main)) { _ in
                cache.updateArchive(SessionArchiveStore.archivedIDs())
            }
    }
}
