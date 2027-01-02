import SwiftUI
import MoshiCore

enum AppRoute: Hashable {
    case session(id: String, siblingIDs: [String]), terminal(String), chat(String)
}
enum AppSheet: Identifiable {
    case settings, storage, stages, focus, addHost, newBot, macConnection, newTask, hostOrder
    case host(String), taskDetail(String), editTask(String), sessionPicker, sessionDetail(String)

    var id: String {
        switch self {
        case .settings: "settings"
        case .storage: "storage"
        case .stages: "stages"
        case .focus: "focus"
        case .addHost: "add-host"
        case .newBot: "new-bot"
        case .macConnection: "mac-connection"
        case .newTask: "new-task"
        case .hostOrder: "host-order"
        case .host(let id): "host-\(id)"
        case .taskDetail(let id): "task-\(id)"
        case .editTask(let id): "edit-\(id)"
        case .sessionPicker: "session-picker"
        case .sessionDetail(let id): "session-\(id)"
        }
    }
}

struct HomeView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.eloLanguage) private var lang
    @Environment(SimulatorPreviewSession.self) private var simulatorPreview
    @State private var coordinator = NavigationCoordinator()
    @State private var dailyChats = DailyChatStore()
    @State private var didChooseInitialTab = false
    @State private var restoredSession = false
    @State private var routingError: String?
    @State private var showIncomingShare = false
    @State private var showCommandPalette = false
    @State private var showTriageInbox = false
    @State private var showArchivedSessions = false
    @State private var citationPreview: RemoteFilePreview.Request?

    var body: some View {
        lifecycleShell
            .alert(lang.t("Session and Navigation", zh: "会话与导航提示"), isPresented: Binding(get: { routingError != nil }, set: { if !$0 { routingError = nil } })) {
                Button(lang.t("OK", zh: "知道了"), role: .cancel) { routingError = nil }
            } message: { Text(routingError ?? "") }
            .onChange(of: MoshiDeepLinkRouter.shared.pending, initial: true) { _, _ in
                drainDeepLinks()
            }
            .task(id: PromptLinkInbox.shared.threadRequestID) {
                guard PromptLinkInbox.shared.threadRequestID != nil else { return }
                restoredSession = true
                await PromptLinkInbox.shared.resolveThread(in: store, coordinator: coordinator, allowed: { canHandleDeepLinks })
            }
            .onChange(of: store.connectionGeneration) { _, generation in
                coordinator.workspaceChanged(to: generation)
                citationPreview = nil
                showCommandPalette = false
                showTriageInbox = false
                showArchivedSessions = false
            }
            .onChange(of: canHandleDeepLinks) { _, allowed in
                if allowed { drainDeepLinks() }
            }
            .sheet(isPresented: $showIncomingShare) {
                IncomingShareSheet(coordinator: coordinator)
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
            }
            .sheet(isPresented: $showCommandPalette) {
                GlobalCommandPaletteSheet(coordinator: coordinator)
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
            }
            .sheet(isPresented: $showTriageInbox) {
                TriageInboxView(coordinator: coordinator)
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
            }
            .sheet(isPresented: $showArchivedSessions) {
                ArchivedSessionsSheet(coordinator: coordinator)
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
            }
            .sheet(item: $citationPreview) { req in
                RemoteFilePreview(file: req)
                    .environment(\.moshiPalette, palette)
                    .tint(palette.link)
            }
            .background {
                Button("") { showCommandPalette = true }
                    .keyboardShortcut("k", modifiers: .command)
                    .opacity(0)
                    .accessibilityHidden(true)
            }
    }

    private var lifecycleShell: some View {
        HomeNavigationShell(coordinator: coordinator, dailyChats: dailyChats,
                            showCommandPalette: $showCommandPalette, showTriageInbox: $showTriageInbox,
                            showArchivedSessions: $showArchivedSessions)
            .onChange(of: scenePhase, initial: true) { _, phase in
                handleScenePhaseChange(phase)
            }
            .onChange(of: store.dailyChatEventVersion) { _, _ in
                guard scenePhase == .active, DailyChatStore.supported(store) else { return }
                Task { await dailyChats.refresh(store, force: true) }
            }
            .task(id: DailyChatPollingKey(phase: scenePhase, connection: store.connectionGeneration,
                                          instance: store.remoteInstanceID, supported: DailyChatStore.supported(store),
                                          streaming: store.isEventStreamConnected)) {
                dailyChats.reset(for: store)
                guard scenePhase == .active, DailyChatStore.supported(store) else { return }
                await dailyChats.refresh(store, force: true)
                while !Task.isCancelled {
                    let seconds = store.isEventStreamConnected ? 30 : (coordinator.selectedTab == .chat ? 3 : 8)
                    try? await Task.sleep(for: .seconds(seconds))
                    if !Task.isCancelled { await dailyChats.refresh(store) }
                }
            }
            .onAppear {
                guard !didChooseInitialTab else { return }
                didChooseInitialTab = true
                if !restoredSession, SessionNavigation.shared.requestedSessionID == nil,
                   BotMonitor.shared.requestedConversationID == nil,
                   coordinator.feedPath.isEmpty, coordinator.botPath.isEmpty {
                    if UIDevice.current.userInterfaceIdiom == .pad {
                        coordinator.selectTab(store.navigationPreferences.mode == .chat ? .bot : .feed)
                    } else {
                        coordinator.openWorkHome()
                    }
                }
                openRequestedSession()
                restoreLastSession()
            }
            .onChange(of: coordinator.selectedTab) { _, tab in
                if tab == .feed, store.navigationPreferences.mode != .task { store.preferences.mode = .task }
                if tab == .bot, store.navigationPreferences.mode != .chat { store.preferences.mode = .chat }
                if tab != .feed { restoredSession = true }
            }
            .onChange(of: coordinator.feedPath.isEmpty) { _, empty in
                if !empty { restoredSession = true }
            }
            .onChange(of: SessionNavigation.shared.requestedSessionID, initial: true) { _, _ in
                openRequestedSession()
            }
            .background {
                SessionAvailabilityObserver(restored: restoredSession) {
                    openRequestedSession()
                    restoreLastSession()
                }
            }
            .onChange(of: store.hasCompletedInitialSync) { _, synced in
                if synced { openRequestedSession() }
            }
            .onChange(of: simulatorPreview.restoreRequest, initial: true) { _, request in
                guard request != nil, !simulatorPreview.isViewVisible else { return }
                let route = PrimaryRoute.workbench(.simulator)
                coordinator.selectTab(.feed)
                if coordinator.feedPath.last != route { coordinator.feedPath.append(route) }
            }
            .onChange(of: BotMonitor.shared.requestedConversationID, initial: true) { _, id in
                guard let id else { return }
                BotMonitor.shared.requestedConversationID = nil
                restoredSession = true
                if UIDevice.current.userInterfaceIdiom == .pad {
                    coordinator.selectTab(.bot)
                    let route = PrimaryRoute.chat(conversationID: id)
                    if coordinator.botPath.last != route { coordinator.botPath = [route] }
                } else {
                    coordinator.openBotConversation(id)
                }
            }
    }

    private func handleScenePhaseChange(_ phase: ScenePhase) {
        if phase == .active {
            if let route = MoshiWidgetStore.takePendingControlRoute() {
                switch route {
                case .pendingBoard: MoshiDeepLinkRouter.shared.enqueue(.pendingBoard)
                case .voicePrompt: MoshiDeepLinkRouter.shared.enqueue(.voicePrompt)
                }
            }
            Task {
                let pending = await Task.detached(priority: .utility) {
                    let inbox = MoshiShareInboxStore()
                    try? inbox.collectOrphans()
                    return !inbox.pending().isEmpty
                }.value
                if pending, scenePhase == .active { showIncomingShare = true }
            }
        } else {
            DraftPersistenceHelper.shared.flush()
        }
    }

    @Environment(\.moshiPalette) private var palette

    private var canHandleDeepLinks: Bool {
        let security = BiometricSecurityManager.shared
        return scenePhase == .active && !security.isLocked && !security.needsForegroundRelock()
    }

    private func drainDeepLinks() {
        guard canHandleDeepLinks else { return }
        while let link = MoshiDeepLinkRouter.shared.dequeue() {
            restoredSession = true
            switch link {
            case .session(let id):
                let warning = MoshiDeepLinkRouter.shared.takeLaunchError(for: id)
                if store.session(id) != nil {
                    openLinkedSession(id, warning: warning)
                } else if store.isRemote {
                    let generation = store.connectionGeneration
                    Task {
                        await store.refreshRemote()
                        guard canHandleDeepLinks, store.connectionGeneration == generation else { return }
                        openLinkedSession(id, warning: warning)
                    }
                } else {
                    openLinkedSession(id, warning: warning)
                }
            case .pendingBoard:
                coordinator.openPendingBoard()
            case .dailyChat(let id, let prompt):
                coordinator.openComposer(id, intent: prompt.map(NavigationCoordinator.ComposerIntent.text), store: store)
            case .newTask(let hostID, let worktreePath, let prompt):
                if let prompt, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    if UIDevice.current.userInterfaceIdiom == .pad {
                        coordinator.selectTab(.feed)
                        coordinator.openCreateWorkspace(.session, session: .init(hostID: hostID, directory: worktreePath, prompt: prompt))
                    } else {
                        coordinator.openNewWork(prefill: .init(hostID: hostID, directory: worktreePath, prompt: prompt))
                    }
                } else if let hostID, !hostID.isEmpty, let worktreePath, !worktreePath.isEmpty {
                    coordinator.selectTab(.feed)
                    let folderName = (worktreePath as NSString).lastPathComponent
                    let connection = store.connectionGeneration
                    Task {
                        guard canHandleDeepLinks, connection == store.connectionGeneration else { return }
                        do {
                            let session = try await store.openSession(
                                hostID: hostID,
                                name: folderName.isEmpty ? "session" : folderName,
                                directory: worktreePath,
                                kind: .tmux
                            )
                            guard canHandleDeepLinks, connection == store.connectionGeneration,
                                  session.hostID == hostID, store.session(session.id)?.hostID == hostID else { return }
                            let siblings = store.topology
                                .siblings(for: session.id).map(\.id)
                            coordinator.openTerminal(session.id, siblings: siblings)
                        } catch {
                            guard connection == store.connectionGeneration else { return }
                            routingError = "无法在指定 Worktree 中创建会话：\(error.localizedDescription)"
                        }
                    }
                } else if UIDevice.current.userInterfaceIdiom == .pad {
                    coordinator.selectTab(.feed)
                    coordinator.openCreateWorkspace(.session)
                } else {
                    coordinator.openNewWork()
                }
            case .usage:
                if UIDevice.current.userInterfaceIdiom == .pad {
                    coordinator.systemPath = [.usage]
                    coordinator.selectTab(.system)
                } else {
                    coordinator.openFullSettings(initialRoute: .usage)
                }
            case .incomingShare:
                showIncomingShare = true
            case .voicePrompt:
                coordinator.openComposer(nil, intent: .beginVoice, store: store)
            case .triage:
                showTriageInbox = true
            case .diagnostics:
                if UIDevice.current.userInterfaceIdiom == .pad {
                    coordinator.systemPath = [.diagnostics]
                    coordinator.selectTab(.system)
                } else {
                    coordinator.openFullSettings(initialRoute: .diagnostics)
                }
            case .archived:
                showArchivedSessions = true
            case .fileCitation(let hostID, let path, let line):
                let resolvedHost = hostID ?? store.chatLinkHostID ?? store.hosts.first?.id ?? "local"
                citationPreview = RemoteFilePreview.Request(
                    hostID: resolvedHost,
                    path: path,
                    workingDirectory: path.hasPrefix("/") ? nil : "~",
                    highlightLine: line
                )
            }
        }
    }

    private func openLinkedSession(_ id: String, warning: String?) {
        guard store.session(id) != nil else {
            routingError = "找不到指定的会话，请确认 Mac Hub 已连接。"
            return
        }
        coordinator.selectTab(.feed)
        coordinator.openTerminal(id, siblings: store.topology.siblings(for: id).map(\.id))
        if let warning { routingError = warning }
    }

    private struct DailyChatPollingKey: Equatable {
        let phase: ScenePhase
        let connection: UUID
        let instance: String?
        let supported: Bool
        let streaming: Bool
    }

    private func restoreLastSession() {
        guard didChooseInitialTab, !restoredSession, coordinator.selectedTab == .feed,
              store.navigationPreferences.mode == .task, coordinator.feedPath.isEmpty,
              SessionNavigation.shared.requestedSessionID == nil,
              BotMonitor.shared.requestedConversationID == nil,
              let id = store.navigationPreferences.lastTerminalSessionID, store.session(id) != nil,
              store.navigationPreferences.lastTerminalMacFingerprint == store.client(forSessionID: id)?.credentials.fingerprint else { return }
        restoredSession = true
        coordinator.openTerminal(id, siblings: store.topology.siblings(for: id).map(\.id))
    }

    private func openRequestedSession() {
        let navigation = SessionNavigation.shared
        guard let id = navigation.requestedSessionID, !store.isRestoringCache else { return }
        guard navigation.requestedMacFingerprint == store.macClient?.credentials.fingerprint else {
            restoredSession = true
            coordinator.selectTab(.feed)
            routingError = lang.t("This notification came from another Mac. Connect to that Mac first.", zh: "此通知来自另一台 Mac，请先连接对应的 Mac。")
            navigation.requestedSessionID = nil
            SessionActivity.expectedHostID = nil
            return
        }
        guard let session = store.session(id) else {
            if store.lastSyncedAt != nil || !store.isRemote {
                routingError = lang.t("The session from this notification is closed or unavailable.", zh: "通知所指的会话已关闭或不可用。")
                navigation.requestedSessionID = nil
                SessionActivity.expectedHostID = nil
            }
            return
        }
        restoredSession = true
        coordinator.selectTab(.feed)
        defer {
            navigation.requestedSessionID = nil
            SessionActivity.expectedHostID = nil
        }
        if let host = SessionActivity.expectedHostID, host != session.hostID {
            routingError = lang.t("The session from this notification has changed. Open it from the list instead.", zh: "通知所指的会话已变化，请从列表重新打开。")
            return
        }
        if case .terminal(let currentID, _, _, _) = coordinator.feedPath.last,
           currentID == id, store.navigationPreferences.lastTerminalSessionID == id { return }
        coordinator.openTerminal(id, siblings: store.topology.siblings(for: id).map(\.id))
    }
}

/// Stop observing workspace updates once the pending target is resolved.
private struct SessionAvailabilityObserver: View {
    @Environment(WorkspaceStore.self) private var store
    let restored: Bool
    let resolve: () -> Void

    var body: some View {
        let requested = SessionNavigation.shared.requestedSessionID
        let target = requested ?? (restored ? nil : store.navigationPreferences.lastTerminalSessionID)
        Color.clear
            .onChange(of: target.flatMap { store.session($0)?.hostID }) { _, _ in resolve() }
    }
}

/// The system tab bar insets scrolling content on its own, so nothing is reserved here.
enum BottomTabBar {
    nonisolated static let clearance: CGFloat = 0
}

struct AppDestination: View {
    let route: AppRoute
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        switch route {
        case .session(let id, let siblingIDs):
            SessionPagerView(sessionID: id, sessionIDs: siblingIDs)
        case .terminal(let id):
            SessionPagerView(sessionID: id, sessionIDs: [id])
        case .chat(let id):
            Group {
                if store.isRemote { RemoteBotConversationView(conversationID: id) }
                else { BotConversationView(botID: id) }
            }
            .toolbar(.hidden, for: .tabBar)
        }
    }
}

struct HomeSearchBar<Actions: View>: View {
    @Binding var query: String
    let identifier: String
    @ViewBuilder var actions: () -> Actions
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "magnifyingglass").foregroundStyle(palette.secondary)
                .padding(.trailing, 4).accessibilityHidden(true)
            TextField(lang.t("Search", zh: "搜索"), text: $query)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier(identifier)
                .frame(minWidth: 52)
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill").frame(width: 26, height: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(palette.secondary)
                .accessibilityLabel(lang.t("Clear search", zh: "清除搜索"))
            }
            actions()
        }
        .font(.subheadline)
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .frame(minHeight: 44)
        .background(palette.card, in: .rect(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.5).allowsHitTesting(false))
    }
}

struct HomeFilterChip: View {
    let title: String
    let selected: Bool
    var action: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.subheadline.weight(.medium))
                .lineLimit(1)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .foregroundStyle(selected ? palette.link : palette.ink)
                .background(selected ? palette.runBackground : palette.card, in: Capsule())
                .overlay(Capsule().strokeBorder(selected ? Color.clear : palette.line, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

extension View {
    /// The tabs hide the navigation bar, so rows scrolled up would run under the
    /// clock; a strip of page color fills just the status bar.
    func statusBarScrim() -> some View {
        modifier(StatusBarScrim())
    }
}

private struct StatusBarScrim: ViewModifier {
    @Environment(\.moshiPalette) private var palette
    func body(content: Content) -> some View {
        content.safeAreaInset(edge: .top, spacing: 0) {
            Color.clear.frame(height: 0).background(palette.background.opacity(0.96), ignoresSafeAreaEdges: .top)
        }
    }
}

/// The round + at the top right of a tab's title row.
struct HeaderPlus: View {
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        Image(systemName: "plus").font(.system(size: 18, weight: .semibold))
            .foregroundStyle(palette.onAccent)
            .frame(width: 44, height: 44)
            .background(palette.accent, in: Circle())
    }
}

private enum BotSheet: String, Identifiable {
    case newConversation, newBot
    var id: String { rawValue }
}

struct BotHomeView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Binding var path: [PrimaryRoute]
    @State private var sheet: BotSheet?
    @State private var searchText = ""
    @State private var rows: [LocalBotListInput.Row]?

    var body: some View {
        let local = store.isRemote ? nil : LocalBotListInput(
            bots: store.bots, messages: store.messages,
            pinnedIDs: store.navigationPreferences.pinnedConversationIDs ?? [], query: searchText
        )
        NavigationStack(path: $path) {
            List {
                if let local {
                    localBots(query: local.query)
                } else {
                    RemoteBotList(query: searchText, open: openConversation)
                }
            }
            .task(id: local) {
                let result = await local?.rows()
                if !Task.isCancelled { rows = result }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .refreshable {
                await store.refreshRemote()
                await BotMonitor.shared.poll(store)
            }
            .navigationTitle("Bot")
            .navigationBarTitleDisplayMode(.large)
            .searchable(text: $searchText, placement: .navigationBarDrawer(displayMode: .always), prompt: lang.t("Search", zh: "搜索"))
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button(lang.t("Choose Bot", zh: "选择 Bot"), systemImage: "bubble.left") { sheet = .newConversation }
                            .accessibilityIdentifier("newConversation")
                        Button(lang.t("New Bot", zh: "新建 Bot"), systemImage: "plus") { sheet = .newBot }
                            .accessibilityIdentifier("newBot")
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }
                    .accessibilityLabel(lang.t("New", zh: "新建"))
                    .accessibilityIdentifier("bot.add")
                }
            }
            .navigationDestination(for: PrimaryRoute.self) { route in
                if case .chat(let id) = route {
                    AppDestination(route: .chat(id))
                }
            }
            .sheet(item: $sheet) { item in
                NavigationStack {
                    switch item {
                    case .newConversation:
                        if store.isRemote {
                            RemoteBotContactPicker { id in sheet = nil; openConversation(id) }
                        } else {
                            LocalConversationPickerView { id in sheet = nil; openConversation(id) }
                        }
                    case .newBot:
                        if store.isRemote {
                            NewRemoteBotView { id in sheet = nil; openConversation(id) }
                        } else {
                            NewBotView { bot in sheet = nil; openConversation(bot.id) }
                        }
                    }
                }
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
                .presentationDragIndicator(.visible)
                .presentationBackground(palette.sheet)
            }
        }
    }

    private func openConversation(_ id: String) {
        path.append(.chat(conversationID: id))
    }

    @ViewBuilder private func localBots(query: String) -> some View {
        Section {
            if rows?.isEmpty == true {
                ContentUnavailableView(
                    query.isEmpty ? lang.t("No Bots Yet", zh: "还没有 Bot") : lang.t("No Matching Results", zh: "没有匹配结果"),
                    systemImage: query.isEmpty ? "bubble.left.and.sparkles" : "magnifyingglass",
                    description: Text(query.isEmpty ? lang.t("Tap the top-right button to create a Bot or start a conversation.", zh: "点右上角加号，新建 Bot 或开始对话。") : lang.t("Try a different search keyword.", zh: "换一个关键词试试。"))
                )
            }
            ForEach(rows ?? []) { row in
                let bot = row.bot
                Button { openConversation(bot.id) } label: {
                    LocalBotLabel(row: row).equatable()
                }
                .buttonStyle(.plain)
                .listRowBackground(palette.card)
                .accessibilityIdentifier("bot.\(bot.id)")
            }
        }
        .listSectionSeparator(.hidden)
    }
}

private struct LocalBotLabel: View, Equatable {
    let row: LocalBotListInput.Row
    var body: some View {
        let bot = row.bot
        BotListRow(name: bot.name, preview: row.last?.text ?? bot.responsibility,
                   time: row.last.map { BotListTime.label($0.createdAt) } ?? "", pinned: row.pinned) {
            BotAvatar(bot: ["id": .string(bot.id), "name": .string(bot.name), "avatar": .string(bot.symbol), "avatarKind": "symbol"])
        }
    }
}

struct LocalBotListInput: Equatable, Sendable {
    struct Row: Identifiable, Equatable, Sendable {
        let bot: Bot
        let last: ChatMessage?
        let pinned: Bool
        var id: String { bot.id }
    }

    let bots: [Bot]
    let messages: [ChatMessage]
    let pinnedIDs: [String]
    let query: String

    init(bots: [Bot], messages: [ChatMessage], pinnedIDs: [String], query: String) {
        self.bots = bots
        self.messages = messages
        self.pinnedIDs = pinnedIDs
        self.query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    @concurrent func rows() async -> [Row] {
        let pinned = Set(pinnedIDs)
        var last: [String: ChatMessage] = [:]
        for message in messages { last[message.botID] = message }
        return bots.compactMap { bot -> Row? in
            guard query.isEmpty || bot.name.localizedCaseInsensitiveContains(query)
                    || bot.responsibility.localizedCaseInsensitiveContains(query) else { return nil }
            return Row(bot: bot, last: last[bot.id], pinned: pinned.contains(bot.id))
        }.sorted { left, right in
            if left.pinned != right.pinned { return left.pinned }
            return (left.last?.createdAt ?? .distantPast) > (right.last?.createdAt ?? .distantPast)
        }
    }
}

private struct LocalConversationPickerView: View {
    var open: (String) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.eloLanguage) private var lang
    var body: some View {
        List {
            if store.bots.isEmpty {
                ContentUnavailableView(lang.t("No Bots Yet", zh: "还没有 Bot"), systemImage: "person.crop.circle.badge.plus", description: Text(lang.t("Go back and create a Bot first.", zh: "请先返回并新建 Bot。")))
            }
            ForEach(store.bots) { bot in
                Button { open(bot.id) } label: { Label(bot.name, systemImage: bot.symbol).frame(minHeight: 44) }
            }
        }
        .navigationTitle(lang.t("Choose Bot", zh: "选择 Bot"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button(lang.t("Cancel", zh: "取消")) { dismiss() } } }
    }
}
