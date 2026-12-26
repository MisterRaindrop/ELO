import SwiftUI
import MoshiCore

/// The first tab: what waits for you, the sessions you used last, then the servers.
struct ServerHomeView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.eloLanguage) private var lang
    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }
    @State private var editMode: EditMode = .inactive
    @State private var showMissingHosts = false
    @State private var managingHost: Host?
    @State private var attachedSessionID: String?
    @State private var showHistorySheet = false
    @State private var showTriageSheet = false
    @State private var showArchivedSheet = false
    @State private var showGlobalSearch = false
    @State private var selectedSavedViewID: String?
    @State private var customSavedViews: [SavedSessionView] = SavedViewsStore.loadCustom()
    @State private var archivedIDs: Set<String> = SessionArchiveStore.archivedIDs()
    @State private var creation = SessionCreationFlow()
    @State private var approvals = ApprovalWatcher()

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        @Bindable var navigation = coordinator
        let topology = store.topology
        let effectiveIDs = coordinator.effectiveHostIDs(store: store)
        let query = coordinator.homeQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let allSavedViews = SavedViewsEngine.builtInViews + customSavedViews
        let activeSavedView = selectedSavedViewID.flatMap { id in allSavedViews.first { $0.id == id } }
        let baseScopedSessions = topology.resolvedSessions(hostIDs: effectiveIDs, query: query).filter {
            !archivedIDs.contains($0.id)
        }
        let scopedSessions = if let activeSavedView {
            baseScopedSessions.filter { SavedViewsEngine.matches($0, view: activeSavedView) }
        } else {
            baseScopedSessions
        }
        let now = Date()
        let snoozedMap = store.preferences.snoozedSessionUntil ?? [:]
        let activeWaiting = scopedSessions.filter {
            $0.column == .waiting && (snoozedMap[$0.id].map { $0 <= now } ?? true)
        }
        let snoozedWaitingCount = scopedSessions.count {
            $0.column == .waiting && (snoozedMap[$0.id].map { $0 > now } ?? false)
        }
        let quotaAlerts = QuotaAlertCenter.shared.visibleAlerts(for: store)
        let quotaPollingActive = scenePhase == .active
            && (store.capabilities.contains("mobile:usage") || store.capabilities.contains("mobile:quota"))

        List {
            SavedViewsBar(
                selectedViewID: $selectedSavedViewID,
                customViews: $customSavedViews,
                hosts: store.snapshot.hosts
            )
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
            .listRowBackground(palette.background)

            if let notice = discovery.autoSwitchedNotice {
                autoSwitchBanner(notice)
            }
            if store.isRemote, store.connectionError != nil, let diagnosis = store.localizedConnectionDiagnosis(in: lang) {
                connectionCard(diagnosis)
            }
            if !quotaAlerts.isEmpty {
                QuotaAlertBanner(
                    alerts: quotaAlerts,
                    onOpenUsage: {
                        coordinator.systemPath = [.usage]
                        coordinator.selectTab(.system)
                    },
                    onDismiss: { QuotaAlertCenter.shared.dismissCurrent() }
                )
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))
                .listRowBackground(palette.background)
            }
            if let soloHostID = coordinator.soloHostID, let host = store.host(soloHostID) {
                soloBanner(host)
            }
            if activeSavedView != nil, scopedSessions.isEmpty {
                ContentUnavailableView("没有符合当前视图的会话", systemImage: "line.3.horizontal.decrease.circle")
                    .listRowSeparator(.hidden)
                    .listRowBackground(palette.background)
            } else if coordinator.homeShowsBoard {
                SessionKanbanView(
                    sessions: scopedSessions,
                    topology: topology,
                    singleHost: false,
                    selectedColumn: Binding(get: {
                        if activeSavedView != nil, !scopedSessions.contains(where: { $0.column == coordinator.boardColumn }),
                           let first = scopedSessions.first { return first.column }
                        return coordinator.boardColumn
                    }, set: { coordinator.boardColumn = $0 }),
                    onSelect: { coordinator.openSession($0, topology: topology) }
                )
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 16, trailing: 16))
            } else if query.isEmpty && activeSavedView == nil {
                if !activeWaiting.isEmpty {
                    waitingCard(activeWaiting, topology: topology)
                }
                if snoozedWaitingCount > 0 {
                    HStack(spacing: 8) {
                        Image(systemName: "clock.badge.checkmark")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                        Text("已稍后提醒 \(snoozedWaitingCount) 个待确认会话")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                        Spacer()
                        Button("恢复显示") {
                            store.preferences.snoozedSessionUntil = nil
                            Haptics.select()
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.link)
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(palette.fill, in: .rect(cornerRadius: 12))
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 2, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(palette.background)
                }
                recentSection(scopedSessions, topology: topology)
                serverSection(topology: topology, effectiveIDs: effectiveIDs, query: query, scopedSessions: scopedSessions)
                relayNodesSection
                missingHosts(scopedSessions.filter { $0.linkIssue == .missingHost }, topology: topology)
            } else {
                searchResults(scopedSessions, topology: topology, limit: activeSavedView == nil ? 20 : scopedSessions.count)
                if activeSavedView == nil {
                    serverSection(topology: topology, effectiveIDs: effectiveIDs, query: query, scopedSessions: scopedSessions)
                    relayNodesSection
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .environment(\.editMode, $editMode)
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await store.refreshRemote() }
        .navigationTitle(coordinator.homeShowsBoard ? lang.t("Session Board", zh: "会话看板") : lang.t("Servers", zh: "服务器"))
        .navigationBarTitleDisplayMode(.large)
        .task(id: recentPrewarmIDs(scopedSessions)) {
            let ids = recentPrewarmIDs(scopedSessions)
            if !ids.isEmpty {
                WarmSessionPool.shared.prewarm(sessionIDs: ids, store: store)
            }
        }
        .searchable(text: $navigation.homeQuery, placement: .navigationBarDrawer(displayMode: .always), prompt: lang.t("Search", zh: "搜索"))
        .toolbar { toolbar }
        .sessionCreation(creation, coordinator: coordinator)
        .sheet(item: $managingHost, onDismiss: openAttachedSession) { host in
            NavigationStack {
                HostRouterView(hostID: host.id) { session in
                    attachedSessionID = session.id
                    managingHost = nil
                }
            }
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .sheet(isPresented: $showHistorySheet) {
            NavigationStack {
                AgentHistoryView(
                    hostID: coordinator.soloHostID ?? store.snapshot.hosts.first?.id ?? "local"
                ) { newSessionID in
                    let topology = store.topology
                    coordinator.openTerminal(newSessionID, siblings: topology.siblings(for: newSessionID).map(\.id))
                }
            }
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .sheet(isPresented: $showTriageSheet, onDismiss: {
            archivedIDs = SessionArchiveStore.archivedIDs()
        }) {
            TriageInboxView(coordinator: coordinator)
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
        }
        .sheet(isPresented: $showArchivedSheet, onDismiss: {
            archivedIDs = SessionArchiveStore.archivedIDs()
        }) {
            ArchivedSessionsSheet(coordinator: coordinator) {
                archivedIDs = SessionArchiveStore.archivedIDs()
            }
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .sheet(isPresented: $showGlobalSearch) {
            GlobalCommandPaletteSheet(coordinator: coordinator)
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
        }
        .task(id: ApprovalScope(sessionIDs: activeWaiting.prefix(3).map(\.id), active: scenePhase == .active)) {
            guard scenePhase == .active else { return }
            await approvals.run(store: store, sessionIDs: activeWaiting.prefix(3).map(\.id))
        }
        .task(id: quotaPollingActive ? store.macClient.map(ObjectIdentifier.init) : nil) {
            guard quotaPollingActive, store.macClient != nil else { return }
            while !Task.isCancelled {
                await QuotaAlertCenter.shared.refreshIfNeeded(store: store)
                do { try await Task.sleep(for: .seconds(120)) } catch { return }
            }
        }
        .onChange(of: store.macClient.map(ObjectIdentifier.init)) { _, _ in
            QuotaAlertCenter.shared.syncSessionsOnly(store: store)
        }
        .onChange(of: store.hasCompletedInitialSync) { _, synced in
            if synced { QuotaAlertCenter.shared.syncSessionsOnly(store: store) }
        }
        .onChange(of: store.snapshot.sessions) { _, _ in
            QuotaAlertCenter.shared.syncSessionsOnly(store: store)
        }
    }

    private func snoozeSession(_ sessionID: String, minutes: Int = 30) {
        var map = store.preferences.snoozedSessionUntil ?? [:]
        map[sessionID] = Date().addingTimeInterval(TimeInterval(minutes * 60))
        store.preferences.snoozedSessionUntil = map
        Haptics.select()
    }

    private func openAttachedSession() {
        guard let sessionID = attachedSessionID else { return }
        attachedSessionID = nil
        let topology = store.topology
        coordinator.openTerminal(sessionID, siblings: topology.siblings(for: sessionID).map(\.id))
    }

    private func autoSwitchBanner(_ notice: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.triangle.branch")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.accent)
            Text(notice)
                .font(.footnote)
                .foregroundStyle(palette.ink)
            Spacer(minLength: 4)
            if let macNode = discovery.catalog?.macNode, !discovery.isNodeActive(macNode, in: store) {
                Button(lang.t("Try Mac", zh: "切回 Mac")) {
                    Task { _ = await discovery.switchToNode(macNode, store: store, verifyFirst: true) }
                }
                .font(.footnote.weight(.semibold))
                .buttonStyle(.borderless)
            }
            Button {
                discovery.dismissAutoSwitchedNotice()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.card, in: .rect(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.line, lineWidth: 1))
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))
        .listRowBackground(palette.background)
    }

    private func connectionCard(_ diagnosis: ConnectionDiagnosis) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(diagnosis.cause, systemImage: "exclamationmark.triangle")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.bad)
            Text(diagnosis.check)
                .font(.footnote)
                .foregroundStyle(palette.secondary)
            HStack(spacing: 12) {
                if !store.isUplink, let onlineNode = discovery.onlineCoreReadyUplinkNodes.first {
                    Button {
                        Task { _ = await discovery.switchToNode(onlineNode, store: store, verifyFirst: true) }
                    } label: {
                        HStack(spacing: 4) {
                            if discovery.switchingNodeID == onlineNode.id {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "bolt.horizontal.fill")
                            }
                            Text(lang.t("Connect via Relay: \(onlineNode.name)", zh: "经中继直连：\(onlineNode.name)"))
                        }
                    }
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.borderless)
                    .disabled(discovery.switchingNodeID != nil)
                }
                Button(lang.t("Connection Settings", zh: "连接设置")) {
                    coordinator.systemPath = [.connection]
                    coordinator.selectTab(.system)
                }
                .font(.footnote.weight(.medium))
                .buttonStyle(.borderless)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.line, lineWidth: 1))
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 4, trailing: 16))
        .listRowBackground(palette.background)
    }

    // MARK: Toolbar

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if editMode == .active {
            ToolbarItem(placement: .topBarTrailing) {
                Button(lang.t("Done", zh: "完成")) { withAnimation { editMode = .inactive } }.fontWeight(.semibold)
            }
        } else {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    MoshiHaptics.play(.selection)
                    showGlobalSearch = true
                } label: {
                    Image(systemName: "magnifyingglass")
                }
                .accessibilityLabel("全局搜索与跳转")
                .accessibilityIdentifier("home.globalSearch")

                HomeTriageToolbarButton(
                    hasItems: !TriageEngine.build(
                        sessions: store.snapshot.sessions,
                        dismissedIDs: TriageDismissalStore.load(),
                        archivedSessionIDs: archivedIDs
                    ).isEmpty,
                    dotColor: palette.needDot
                ) {
                    MoshiHaptics.play(.selection)
                    showTriageSheet = true
                }
                .equatable()

                Button {
                    Haptics.select()
                    coordinator.homeShowsBoard.toggle()
                } label: {
                    Image(systemName: coordinator.homeShowsBoard ? "list.bullet" : "square.grid.2x2")
                }
                .accessibilityLabel(coordinator.homeShowsBoard ? lang.t("Switch to server list", zh: "切回服务器列表") : lang.t("Switch to session board", zh: "切到会话看板"))
                .accessibilityIdentifier("home.boardToggle")
            }

            ToolbarItem(placement: .topBarTrailing) {
                HomeCreateMenuButton(
                    state: HomeCreateMenuState(
                        session: CreateSessionMenuState.resolve(store: store, creating: creation.creating),
                        archivedCount: archivedIDs.count,
                        canBrowseHistory: RemoteGitActionsClient.canBrowseHistory(store: store),
                        addHostTitle: lang.t("Add Host…", zh: "添加主机…"),
                        newLabel: lang.t("New", zh: "新建")
                    ),
                    onQuickCreate: { defaults in creation.quickCreate(defaults, store: store, coordinator: coordinator) },
                    onPick: { createWorktree in creation.pick(createWorktree: createWorktree) },
                    onTriage: { showTriageSheet = true },
                    onArchived: { showArchivedSheet = true },
                    onHistory: { showHistorySheet = true },
                    onAddHost: { coordinator.openCreateWorkspace(.host) }
                )
                .equatable()
            }
        }
    }

    // MARK: Waiting card

    private func waitingCard(_ waiting: [ResolvedSession], topology: WorkspaceTopology) -> some View {
        let first = waiting[0]
        let detail = approvals.detail(for: first.id)
        let answerable = approvals.canAnswer(first.id)
        let deciding = approvals.deciding == first.id
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Circle().fill(palette.needDot).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(lang.t("Needs Attention · \(waiting.count)", zh: "待确认 · \(waiting.count)")).font(.subheadline.weight(.semibold)).monospacedDigit()
                Spacer(minLength: 8)
                if waiting.count > 1 {
                    Button {
                        coordinator.openPendingBoard()
                    } label: {
                        HStack(spacing: 3) {
                            Text(lang.t("All", zh: "全部"))
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.faint)
                        }
                        .font(.subheadline)
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(lang.t("All waiting sessions", zh: "全部待确认"))
                }
                Button {
                    snoozeSession(first.id, minutes: 30)
                } label: {
                    Image(systemName: "clock")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("稍后提醒 30 分钟")
            }
            .frame(minHeight: 32)

            Button {
                coordinator.openSession(first, topology: topology)
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(first.session.name).font(.headline).lineLimit(1)
                        Spacer(minLength: 8)
                        Text(first.host?.name ?? lang.t("Host pending", zh: "主机待确认")).font(.subheadline).foregroundStyle(palette.secondary).lineLimit(1)
                    }
                    if let detail {
                        Text(detail)
                            .font(.footnote.monospaced())
                            .lineLimit(3)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 10).padding(.vertical, 9)
                            .background(palette.fill, in: .rect(cornerRadius: 10))
                    } else {
                        Text(first.detailLine()).font(.subheadline).foregroundStyle(palette.secondary).lineLimit(2)
                    }
                }
                .padding(.top, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(lang.t("Open this session", zh: "打开这个会话"))

            if let error = approvals.error {
                Text(error).font(.footnote).foregroundStyle(palette.bad).padding(.top, 8)
            }

            Group {
                if answerable {
                    HStack(spacing: 8) {
                        Button(lang.t("Deny", zh: "拒绝")) { Task { await approvals.decide(false, sessionID: first.id, store: store) } }
                            .buttonStyle(SecondaryCapsuleStyle(destructive: true))
                            .accessibilityIdentifier("home.approval.deny")
                        Button {
                            Task { await approvals.decide(true, sessionID: first.id, store: store) }
                        } label: {
                            if deciding { ProgressView().tint(palette.onAccent) } else { Text(lang.t("Approve", zh: "批准")) }
                        }
                        .buttonStyle(PrimaryCapsuleStyle())
                        .accessibilityIdentifier("home.approval.allow")
                    }
                    .disabled(deciding)
                } else {
                    Button(lang.t("Review", zh: "去处理")) { coordinator.openSession(first, topology: topology) }
                        .buttonStyle(PrimaryCapsuleStyle())
                }
            }
            .padding(.top, 12)

            ForEach(waiting.dropFirst().prefix(2)) { item in
                Rectangle().fill(palette.line).frame(height: 0.5).padding(.top, 12).accessibilityHidden(true)
                Button {
                    coordinator.openSession(item, topology: topology)
                } label: {
                    HStack(spacing: 8) {
                        Text(item.session.name).font(.body).lineLimit(1)
                        Spacer(minLength: 8)
                        Text(approvals.phrase(for: item.id) ?? item.host?.name ?? "")
                            .font(.subheadline).foregroundStyle(palette.secondary).lineLimit(1)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.faint)
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: 44)
                    .padding(.bottom, -12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 14)
        .foregroundStyle(palette.ink)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 1))
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 10, trailing: 16))
        .listRowBackground(palette.background)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("home.waitingCard")
    }

    // MARK: Recent sessions

    private func recentSessionCandidates(_ scoped: [ResolvedSession]) -> [ResolvedSession] {
        let byID = Dictionary(scoped.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let remembered = RecentSessions.shared.ids.compactMap { byID[$0] }.filter { $0.column != .waiting }
        return remembered.isEmpty
            ? scoped.filter { $0.column == .running || ($0.isCurrent && $0.column != .waiting) }
            : remembered
    }

    private func recentPrewarmIDs(_ scoped: [ResolvedSession]) -> [String] {
        recentSessionCandidates(scoped)
            .filter { $0.session.kind == .tmux }
            .map(\.id)
    }

    @ViewBuilder
    private func recentSection(_ scoped: [ResolvedSession], topology: WorkspaceTopology) -> some View {
        let items = recentSessionCandidates(scoped)
        if !items.isEmpty {
            Section {
                ForEach(items.prefix(3)) { item in
                    sessionLink(item, topology: topology, includeHost: true)
                }
            } header: {
                ListHeader(title: lang.t("Recent Sessions", zh: "最近会话"))
            }
            .listSectionSeparator(.hidden)
        }
    }

    @ViewBuilder
    private func searchResults(_ scoped: [ResolvedSession], topology: WorkspaceTopology, limit: Int) -> some View {
        if !scoped.isEmpty {
            Section {
                ForEach(scoped.prefix(limit)) { item in
                    sessionLink(item, topology: topology, includeHost: true)
                }
            } header: {
                ListHeader(title: lang.t("Sessions", zh: "会话"), detail: "\(scoped.count)")
            }
            .listSectionSeparator(.hidden)
        }
    }

    private func sessionLink(_ item: ResolvedSession, topology: WorkspaceTopology, includeHost: Bool) -> some View {
        NavigationLink(value: coordinator.route(for: item, topology: topology)) {
            SessionListRow(item: item, subtitle: item.detailLine(request: approvals.phrase(for: item.id), includeHost: includeHost))
        }
        .listRowBackground(palette.background)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                MoshiHaptics.play(.selection)
                archivedIDs = SessionArchiveStore.setArchived(true, sessionID: item.id)
            } label: {
                Label("归档", systemImage: "archivebox")
            }
            .tint(.indigo)
        }
        .accessibilityIdentifier("home.session.\(item.id)")
    }

    // MARK: Servers

    @ViewBuilder
    private func serverSection(
        topology: WorkspaceTopology, effectiveIDs: Set<String>?, query: String, scopedSessions: [ResolvedSession]
    ) -> some View {
        let sessionsByHost = Dictionary(grouping: scopedSessions, by: \.session.hostID)
        let visibleHosts = topology.hosts.filter { host in
            if let effectiveIDs, !effectiveIDs.contains(host.id) { return false }
            let number = topology.hostNumber(for: host.id)
            return WorkspaceTopology.matches(query, fields: [host.name, number, "#\(number)", host.address])
                || sessionsByHost[host.id] != nil
        }
        // Sorting moves whole rows, so it is offered only when every server is listed.
        let canSort = query.isEmpty && effectiveIDs == nil && visibleHosts.count > 1

        Section {
            if visibleHosts.isEmpty {
                if query.isEmpty {
                    ContentUnavailableView(lang.t("No Servers Yet", zh: "还没有服务器"), systemImage: "server.rack", description: Text(lang.t("Tap the top-right + button to add a host.", zh: "点右上角的加号添加主机。")))
                        .listRowSeparator(.hidden)
                } else if scopedSessions.isEmpty {
                    ContentUnavailableView.search(text: query).listRowSeparator(.hidden)
                }
            }
            ForEach(visibleHosts) { host in
                serverRow(host, topology: topology, canSort: canSort)
            }
            .onMove(perform: canSort ? { source, destination in
                Haptics.select()
                coordinator.moveHosts(visibleHostIDs: visibleHosts.map(\.id), from: source, to: destination, store: store)
            } : nil)
        } header: {
            if !visibleHosts.isEmpty { ListHeader(title: lang.t("Servers", zh: "服务器")) }
        }
        .listSectionSeparator(.hidden)
    }

    private func serverRow(_ host: Host, topology: WorkspaceTopology, canSort: Bool) -> some View {
        let sessions = topology.sessions(for: host.id)
        let waiting = sessions.count { $0.column == .waiting }
        return NavigationLink(value: PrimaryRoute.server(hostID: host.id)) {
            HStack(spacing: 12) {
                RowGlyph(symbol: host.symbol(macName: store.macName), dimmed: !host.online)
                VStack(alignment: .leading, spacing: 2) {
                    Text(host.name)
                        .font(.body)
                        .foregroundStyle(host.online ? palette.ink : palette.secondary)
                        .lineLimit(1)
                    HStack(spacing: 5) {
                        Circle().fill(host.online ? palette.okDot : palette.faint).frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        Text(summary(host, sessions: sessions))
                            .font(.subheadline)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                if waiting > 0 {
                    Text("\(waiting)")
                        .font(.body.weight(.semibold)).monospacedDigit()
                        .foregroundStyle(palette.need)
                        .accessibilityLabel(lang.t("\(waiting) waiting", zh: "\(waiting) 个待确认"))
                }
            }
            .padding(.vertical, 4)
        }
        .listRowBackground(palette.background)
        .contextMenu {
            if let directNode = discovery.directUplinkNode(for: host), !discovery.isNodeActive(directNode, in: store) {
                Button(lang.t("Connect Directly via Relay", zh: "经中继直连这台主机"), systemImage: "point.3.connected.trianglepath.dotted") {
                    Task { _ = await discovery.switchToNode(directNode, store: store, verifyFirst: true) }
                }
            }
            Button(lang.t("Host Connection & Mosh…", zh: "主机连接与 Mosh 设置…"), systemImage: "network") { managingHost = host }
            if host.online {
                Button(lang.t("New Session on This Host…", zh: "在这台主机新建会话…"), systemImage: "terminal") { creation.pick(hostID: host.id) }
            }
            if canSort {
                Button(lang.t("Reorder Servers", zh: "调整服务器顺序"), systemImage: "arrow.up.arrow.down") { withAnimation { editMode = .active } }
            }
        }
        .accessibilityIdentifier("home.server.\(host.id)")
    }

    @ViewBuilder
    private var relayNodesSection: some View {
        let nodes = discovery.allNodes
        let showJoinCard = discovery.canOneTapJoinMacSpace
        if showJoinCard || nodes.count > 1 || !discovery.uplinkNodes.isEmpty {
            Section {
                if showJoinCard, let status = discovery.macSpaceStatus {
                    HStack(spacing: 12) {
                        RowGlyph(symbol: "point.3.connected.trianglepath.dotted")
                        VStack(alignment: .leading, spacing: 2) {
                            Text(lang.t("Relay Space Discovered", zh: "发现 Mac 所属中继空间"))
                                .font(.body.weight(.medium))
                                .foregroundStyle(palette.ink)
                            Text(lang.t("\(status.hostCount) server(s) · Join once to connect directly even when Mac is offline",
                                        zh: "含 \(status.hostCount) 台服务器 · 一键加入后无需逐台重连，Mac 离线也能直连"))
                                .font(.caption)
                                .foregroundStyle(palette.secondary)
                        }
                        Spacer(minLength: 8)
                        Button {
                            Task { await discovery.joinMacSpace(store: store) }
                        } label: {
                            if discovery.joiningMacSpace {
                                ProgressView().controlSize(.small)
                            } else {
                                Text(lang.t("Join", zh: "一键加入"))
                                    .font(.footnote.weight(.semibold))
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(discovery.joiningMacSpace)
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(palette.background)
                }

                ForEach(nodes) { node in
                    relayNodeRow(node)
                }

                if let switchError = discovery.lastSwitchError {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(palette.bad)
                        Text(switchError)
                            .font(.caption)
                            .foregroundStyle(palette.bad)
                        Spacer(minLength: 4)
                        Button {
                            discovery.clearErrors()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(palette.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(palette.background)
                }
            } header: {
                HStack {
                    ListHeader(title: lang.t("Discovered Relay Nodes", zh: "中继发现的节点"))
                    Spacer()
                    if discovery.hasSpaceAccount {
                        Button {
                            Task { await discovery.refreshRosterAndPresence(store: store) }
                        } label: {
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(discovery.discovery.connected ? palette.okDot : palette.faint)
                                    .frame(width: 6, height: 6)
                                Text(discovery.discovery.connected ? lang.t("Live", zh: "实时发现") : lang.t("Refresh", zh: "刷新"))
                                    .font(.caption2)
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .listSectionSeparator(.hidden)
        }
    }

    private func relayNodeRow(_ node: PairedNode) -> some View {
        let active = discovery.isNodeActive(node, in: store)
        let switching = discovery.switchingNodeID == node.id
        let discovered = discovery.discoveredHost(for: node)
        let online = discovery.isNodeOnline(node, in: store)
        let subtitle: String = {
            if case .mac = node.endpoint {
                if active {
                    return store.connectionError == nil
                        ? lang.t("Mac Hub · Active (\(store.activeRoute.shortLabel(in: lang)))", zh: "Mac 主控中心 · 当前连接（\(store.activeRoute.shortLabel(in: lang))）")
                        : lang.t("Mac Hub · Disconnected", zh: "Mac 主控中心 · 连接中断")
                }
                return lang.t("Mac Hub · Tap to switch", zh: "Mac 主控中心 · 点击切换")
            }
            guard let discovered else {
                return active
                    ? lang.t("Relay Uplink · Active", zh: "中继直连 · 当前连接")
                    : lang.t("Relay Uplink · Tap to connect directly", zh: "中继直连 · 点击直接连入")
            }
            if discovered.identityConflict {
                return lang.t("Identity conflict on relay", zh: "中继身份冲突，需在主机重置")
            }
            if !discovered.online {
                return lang.t("Offline on relay", zh: "中继离线")
            }
            if discovered.supportsCore == false {
                return lang.t("Online · SSH only (enable --with-core for iPhone)", zh: "在线 · 仅 SSH（需 --with-core 开启手机直连）")
            }
            return active
                ? lang.t("Online · Direct Relay Active", zh: "在线 · 当前通过中继直连")
                : lang.t("Online · Tap to connect directly via relay", zh: "在线 · 点击经中继直接连入")
        }()

        return Button {
            guard !active else { return }
            Task { _ = await discovery.switchToNode(node, store: store, verifyFirst: true) }
        } label: {
            HStack(spacing: 12) {
                RowGlyph(symbol: node.alwaysOn ? "server.rack" : "laptopcomputer", dimmed: online == false)
                VStack(alignment: .leading, spacing: 2) {
                    Text(node.name)
                        .font(.body)
                        .foregroundStyle(online == false ? palette.secondary : palette.ink)
                        .lineLimit(1)
                    HStack(spacing: 5) {
                        Circle()
                            .fill(online == true ? palette.okDot : (online == false ? palette.faint : palette.accent.opacity(0.6)))
                            .frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                if switching {
                    ProgressView().controlSize(.small)
                } else if active {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(palette.accent)
                } else {
                    Image(systemName: "arrow.right.circle")
                        .foregroundStyle(palette.secondary)
                }
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(discovery.switchingNodeID != nil)
        .listRowBackground(palette.background)
        .accessibilityIdentifier("home.relayNode.\(node.id)")
    }

    /// "Online · 3 sessions", or the session that is running right now.
    private func summary(_ host: Host, sessions: [ResolvedSession]) -> String {
        guard host.online else { return lang.t("Offline · Waiting to reconnect", zh: "离线 · 等待重新连接") }
        let running = sessions.filter { $0.column == .running }
        if running.count == 1 { return lang.t("Online · \(running[0].session.name) running", zh: "在线 · \(running[0].session.name) 运行中") }
        if running.count > 1 { return lang.t("Online · \(running.count) running", zh: "在线 · \(running.count) 个运行中") }
        return sessions.isEmpty
            ? lang.t("Online · No sessions", zh: "在线 · 没有会话")
            : lang.t("Online · \(sessions.count) \(sessions.count == 1 ? "session" : "sessions")", zh: "在线 · \(sessions.count) 个会话")
    }

    private func soloBanner(_ host: Host) -> some View {
        HStack(spacing: 8) {
            Text(lang.t("Showing only \(host.name)", zh: "临时只看 \(host.name)"))
                .font(.footnote.weight(.semibold))
                .foregroundStyle(palette.secondary)
            Spacer(minLength: 0)
            Button(lang.t("Restore Group", zh: "恢复原组合"), action: coordinator.clearSoloHost)
                .font(.footnote.weight(.medium))
                .buttonStyle(.borderless)
        }
        .listRowBackground(palette.background)
    }

    // MARK: Sessions whose host is gone

    @ViewBuilder
    private func missingHosts(_ sessions: [ResolvedSession], topology: WorkspaceTopology) -> some View {
        if !sessions.isEmpty {
            Section {
                DisclosureGroup(isExpanded: $showMissingHosts) {
                    ForEach(sessions) { item in
                        NavigationLink(value: coordinator.route(for: item, topology: topology)) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.session.name).font(.body).lineLimit(1)
                                Text(item.summaryText).font(.subheadline).foregroundStyle(palette.secondary).lineLimit(2)
                            }
                            .padding(.vertical, 4)
                        }
                    }
                } label: {
                    HStack(spacing: 12) {
                        RowGlyph(symbol: "questionmark.folder", dimmed: true)
                        Text(lang.t("Sessions with Missing Host", zh: "找不到主机的会话")).foregroundStyle(palette.secondary)
                        Spacer(minLength: 8)
                        Text("\(sessions.count)").foregroundStyle(palette.secondary).monospacedDigit()
                    }
                }
                .listRowBackground(palette.background)
            }
        }
    }
}

struct ServerHostNumberBadge: View {
    let number: String
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Text("#\(number)")
            .font(.system(.caption2, design: .monospaced, weight: .semibold))
            .foregroundStyle(palette.secondary)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(palette.fill, in: .rect(cornerRadius: 5))
            .fixedSize()
    }
}

private struct HomeTriageToolbarButton: View, Equatable {
    let hasItems: Bool
    let dotColor: Color
    let onTap: () -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.hasItems == rhs.hasItems
    }

    var body: some View {
        Button(action: onTap) {
            ZStack(alignment: .topTrailing) {
                Image(systemName: "tray")
                if hasItems {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 7, height: 7)
                        .offset(x: 3, y: -2)
                }
            }
        }
        .accessibilityLabel("待办收件箱")
    }
}

private struct HomeCreateMenuState: Equatable {
    let session: CreateSessionMenuState
    let archivedCount: Int
    let canBrowseHistory: Bool
    let addHostTitle: String
    let newLabel: String
}

private struct HomeCreateMenuButton: View, Equatable {
    let state: HomeCreateMenuState
    let onQuickCreate: (NewSessionDefaults) -> Void
    let onPick: (_ createWorktree: Bool) -> Void
    let onTriage: () -> Void
    let onArchived: () -> Void
    let onHistory: () -> Void
    let onAddHost: () -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.state == rhs.state
    }

    var body: some View {
        Menu {
            CreateSessionMenuItems(state: state.session, onQuickCreate: onQuickCreate, onPick: onPick)
            Divider()
            Button("待办收件箱 (Triage)", systemImage: "tray", action: onTriage)
            Button("已归档会话 (\(state.archivedCount))", systemImage: "archivebox", action: onArchived)
            if state.canBrowseHistory {
                Button("历史会话 (Resume / Fork)", systemImage: "clock.arrow.circlepath", action: onHistory)
            }
            Button(state.addHostTitle, systemImage: "server.rack", action: onAddHost)
                .accessibilityIdentifier("drawer.createWorkspace")
        } label: {
            if state.session.creating { ProgressView() } else { Image(systemName: "plus") }
        }
        .disabled(state.session.creating)
        .accessibilityLabel(state.newLabel)
        .accessibilityIdentifier("home.create")
    }
}
