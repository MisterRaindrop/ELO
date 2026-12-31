import SwiftUI
import MoshiCore

/// One server: its sessions grouped by project, plus the unified MoshiHub Inbox under the bell toggle.
struct ServerDetailView: View {
    let hostID: String
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.eloLanguage) private var lang
    @State private var query = ""
    @State private var bellFilterOnly = false
    @State private var showsBoard = false
    @State private var localBoardColumn: SessionBoardColumn = .waiting
    @State private var sortsProjects = false
    @State private var managesHost = false
    @State private var attachedSessionID: String?
    @State private var creation = SessionCreationFlow()
    @State private var approvals = ApprovalWatcher()
    @State private var inboxSnapshot: MobileInboxSnapshot?
    @State private var inboxClient: MacClient?
    @State private var inboxLoading = false
    @State private var inboxRequest = UUID()
    @State private var inboxError: String?
    @State private var inboxUnreadOnly = false
    @State private var inboxAllHosts = false
    @State private var settledExpanded = false
    @State private var inboxActionBusyKey: String?
    @State private var inboxPreviewLoader = InboxPreviewLoader()
    @AppStorage("moshi.inboxDisplayMode") private var inboxDisplayModeRaw = InboxDisplayMode.card.rawValue
    @State private var inboxDiffTarget: InboxDiffTarget?
    @State private var selectedAccessItem: MobileInboxItem?
    /// Projects opened under 其他项目, kept so the page looks the same next time.
    @AppStorage("moshi.expandedProjects") private var expandedProjects = ""

    init(hostID: String, coordinator: NavigationCoordinator) {
        self.hostID = hostID
        self.coordinator = coordinator
    }

    private struct InboxDiffTarget: Identifiable {
        let id = UUID()
        let hostID: String
        let path: String
    }

    private var inboxDisplayMode: InboxDisplayMode {
        InboxDisplayMode(rawValue: inboxDisplayModeRaw) ?? .card
    }

    private var inboxAiSummaryEnabled: Bool {
        inboxSnapshot?.aiSummaryEnabled ?? store.capabilities.contains("mobile:activity-preview")
    }

    private struct ProjectGroup: Identifiable {
        let project: DerivedProject
        let sessions: [ResolvedSession]

        var id: String { project.id }
        var isActive: Bool { sessions.contains(where: \.isCurrent) }
    }

    private struct InboxPollIdentity: Equatable {
        let client: ObjectIdentifier?
        let connection: UUID
        let hostID: String
        let active: Bool
        let showingInbox: Bool
    }

    private var searching: Bool { query.contains { !$0.isWhitespace } }

    private var effectiveInbox: MobileInboxSnapshot {
        if let direct = store.federatedInbox { return direct }
        if inboxClient === store.macClient, let inboxSnapshot {
            return inboxSnapshot
        }
        return MobileInboxSnapshot.fallback(workspace: store.snapshot)
    }

    private var inboxHostFilter: String? {
        inboxAllHosts ? nil : hostID
    }

    var body: some View {
        let topology = store.topology
        let host = topology.hosts.first { $0.id == hostID }
        let items = searching ? topology.resolvedSessions(hostIDs: [hostID], query: query) : topology.sessions(for: hostID)
        let inbox = effectiveInbox
        let inboxFiltered = inbox.filter(hostID: inboxHostFilter, unreadOnly: inboxUnreadOnly, query: query)
        let inboxBadge = inbox.badgeCount(hostID: inboxHostFilter)
        let watchedSessionIDs = watchedApprovalSessionIDs(sessions: items, inboxItems: inboxFiltered)

        Group {
            if let host {
                list(host, items: items, inbox: inbox, inboxItems: inboxFiltered, topology: topology)
            } else {
                ContentUnavailableView("找不到这台服务器", systemImage: "server.rack", description: Text("下拉刷新，或返回服务器列表。"))
            }
        }
        .background(palette.background)
        .navigationTitle(host?.name ?? "服务器")
        .navigationBarTitleDisplayMode(.large)
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    Haptics.select()
                    bellFilterOnly.toggle()
                    showsBoard = false
                } label: {
                    Image(systemName: bellFilterOnly ? "bell.fill" : "bell")
                        .overlay(alignment: .topTrailing) {
                            if inboxBadge > 0 && !bellFilterOnly {
                                Circle().fill(palette.needDot).frame(width: 7, height: 7).offset(x: 2, y: -1)
                            }
                        }
                }
                .accessibilityLabel("收件箱")
                .accessibilityValue(Text("\(inboxBadge) 条待处理"))
                .accessibilityAddTraits(bellFilterOnly ? .isSelected : [])
                .accessibilityIdentifier("server.bellFilter")

                Menu {
                    Button(showsBoard ? "列表视图" : "看板视图", systemImage: showsBoard ? "list.bullet" : "square.grid.2x2") {
                        showsBoard.toggle()
                        bellFilterOnly = false
                    }
                    .accessibilityIdentifier("server.viewToggle")
                    Button("全部项目", systemImage: "folder") { coordinator.openWorkspaces(hostID: hostID) }
                    if host != nil {
                        Button("主机连接与 Mosh 设置…", systemImage: "network") { managesHost = true }
                    }
                    if topology.projects(for: hostID).count > 1 {
                        Button("调整项目顺序…", systemImage: "arrow.up.arrow.down") { sortsProjects = true }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("更多")
                .accessibilityIdentifier("server.more")
            }

            ToolbarItem(placement: .topBarTrailing) {
                ServerCreateMenuButton(
                    state: CreateSessionMenuState.resolve(store: store, hostID: hostID, creating: creation.creating),
                    hostOnline: host?.online == true,
                    onQuickCreate: { defaults in creation.quickCreate(defaults, store: store, coordinator: coordinator) },
                    onPick: { createWorktree in creation.pick(hostID: hostID, createWorktree: createWorktree) }
                )
                .equatable()
            }
        }
        .sessionCreation(creation, coordinator: coordinator)
        .sheet(isPresented: $managesHost, onDismiss: openAttachedSession) {
            NavigationStack {
                HostRouterView(hostID: hostID) { session in
                    attachedSessionID = session.id
                    managesHost = false
                }
            }
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .sheet(isPresented: $sortsProjects) {
            NavigationStack {
                ProjectOrderSheet(hostID: hostID, coordinator: coordinator)
            }
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
            .presentationDetents([.medium, .large])
            .presentationBackground(palette.sheet)
        }
        .sheet(item: $inboxDiffTarget) { target in
            NavigationStack {
                RemoteGitView(hostID: target.hostID, initialPath: target.path)
            }
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
        }
        .sheet(item: $selectedAccessItem) { accessItem in
            BotAccessRequestSheet(
                item: accessItem,
                onOpenBotConversation: { conversationID in
                    coordinator.push(.chat(conversationID: conversationID))
                },
                onDecided: {
                    await refreshInbox(silent: true)
                }
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .task(id: ApprovalScope(sessionIDs: watchedSessionIDs, active: scenePhase == .active)) {
            guard scenePhase == .active else { return }
            await approvals.run(store: store, sessionIDs: watchedSessionIDs)
        }
        .task(id: InboxPollIdentity(
            client: store.macClient.map(ObjectIdentifier.init),
            connection: store.connectionGeneration,
            hostID: hostID,
            active: scenePhase == .active,
            showingInbox: bellFilterOnly
        )) {
            if inboxClient !== store.macClient {
                inboxClient = store.macClient
                inboxSnapshot = nil
                inboxError = nil
            }
            guard scenePhase == .active, store.isRemote else { return }
            let interval: Duration = bellFilterOnly ? .seconds(5) : .seconds(15)
            while !Task.isCancelled {
                if inboxActionBusyKey == nil { await refreshInbox(silent: inboxSnapshot != nil) }
                try? await Task.sleep(for: interval)
            }
        }
    }

    private func watchedApprovalSessionIDs(sessions: [ResolvedSession], inboxItems: [MobileInboxItem]) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []
        for item in inboxItems where item.source == .session && item.state == .waiting {
            if let sid = item.sessionId, seen.insert(sid).inserted {
                result.append(sid)
                if result.count == 6 { return result }
            }
        }
        for item in sessions where item.column == .waiting && seen.insert(item.id).inserted {
            result.append(item.id)
            if result.count == 6 { break }
        }
        return result
    }

    private func openAttachedSession() {
        guard let sessionID = attachedSessionID else { return }
        attachedSessionID = nil
        let topology = store.topology
        coordinator.openTerminal(sessionID, siblings: topology.siblings(for: sessionID).map(\.id))
    }

    private func refreshInbox(silent: Bool = false) async {
        guard store.isRemote else { return }
        let client = store.macClient
        let request = UUID()
        inboxRequest = request
        if !silent { inboxLoading = true }
        defer { if request == inboxRequest, inboxLoading { inboxLoading = false } }
        do {
            let next = try await store.mobileInbox()
            guard request == inboxRequest, store.macClient === client, !Task.isCancelled else { return }
            if inboxClient !== client { inboxClient = client }
            // The polling timestamp alone has no visible effect.
            if inboxSnapshot?.items != next.items || inboxSnapshot?.badgeCount != next.badgeCount
                || inboxSnapshot?.aiSummaryEnabled != next.aiSummaryEnabled || inboxSnapshot?.isFallback != next.isFallback {
                inboxSnapshot = next
            }
            if inboxError != nil { inboxError = nil }
        } catch {
            guard request == inboxRequest, store.macClient === client, !Task.isCancelled else { return }
            if inboxError != error.localizedDescription {
                inboxError = error.localizedDescription
            }
        }
    }

    private func list(_ host: Host, items: [ResolvedSession], inbox: MobileInboxSnapshot, inboxItems: [MobileInboxItem], topology: WorkspaceTopology) -> some View {
        List {
            statusLine(host, count: searching ? topology.sessions(for: hostID).count : items.count)
            if showsBoard {
                SessionKanbanView(
                    sessions: items,
                    topology: topology,
                    singleHost: true,
                    selectedColumn: $localBoardColumn,
                    onSelect: { coordinator.openSession($0, topology: topology) }
                )
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 16, trailing: 16))
                .listRowBackground(palette.background)
            } else if bellFilterOnly {
                inboxSections(host: host, inbox: inbox, filtered: inboxItems, topology: topology)
            } else {
                groupedSections(host: host, items: items, topology: topology)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .searchable(text: $query, prompt: bellFilterOnly ? "搜索收件箱、会话、Bot 或项目" : "搜索会话、项目或分支")
        .refreshable {
            await store.refreshRemote()
            await refreshInbox(silent: false)
        }
    }

    private func statusLine(_ host: Host, count: Int) -> some View {
        let transport = host.isMac(macName: store.macName) ? "本机" : host.preferredTransport == "mosh" ? "Mosh" : "SSH"
        let state = host.online ? "在线" : "离线"
        return HStack(spacing: 6) {
            Circle().fill(host.online ? palette.okDot : palette.faint).frame(width: 7, height: 7).accessibilityHidden(true)
            Text("\(state) · \(transport) · \(count == 0 ? "没有会话" : "\(count) 个会话")")
                .font(.subheadline)
                .foregroundStyle(palette.secondary)
            if !host.online {
                Spacer(minLength: 8)
                Button("连接设置") { managesHost = true }
                    .font(.footnote.weight(.medium))
                    .buttonStyle(.borderless)
            }
        }
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 4, trailing: 16))
        .listRowBackground(palette.background)
        .accessibilityElement(children: .contain)
    }

    // MARK: MoshiHub Inbox Sections

    @ViewBuilder
    private func inboxSections(host: Host, inbox: MobileInboxSnapshot, filtered: [MobileInboxItem], topology: WorkspaceTopology) -> some View {
        let groups = ServerInboxGroups(filtered)
        let inboxBucket = groups.inbox
        let workingBucket = groups.working
        let settledBucket = groups.settled

        inboxControlBar(host: host, inbox: inbox, unreadEvents: groups.unread)

        if let inboxError, store.connectionError == nil {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(palette.need)
                Text("收件箱同步异常：\(inboxError)")
                    .font(.footnote)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(2)
                Spacer(minLength: 8)
                Button("重试") { Task { await refreshInbox(silent: false) } }
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.borderless)
            }
            .listRowSeparator(.hidden)
            .listRowBackground(palette.background)
        }

        Section {
            if inboxLoading && inboxSnapshot == nil {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("正在同步收件箱…").font(.subheadline).foregroundStyle(palette.secondary)
                }
                .listRowSeparator(.hidden)
                .listRowBackground(palette.background)
            } else if inboxBucket.isEmpty {
                emptyRow(searching ? "没有匹配的收件箱事项" : (workingBucket.isEmpty && settledBucket.isEmpty ? "没有待处理事项" : "收件箱已清空"))
            } else {
                ForEach(inboxBucket) { item in
                    inboxRow(item, isFallback: inbox.isFallback, topology: topology)
                }
            }
        } header: {
            ListHeader(title: "收件箱", detail: inboxBucket.isEmpty ? nil : "\(inboxBucket.count)")
        }
        .listSectionSeparator(.hidden)

        if !workingBucket.isEmpty {
            Section {
                ForEach(workingBucket) { item in
                    inboxRow(item, isFallback: inbox.isFallback, topology: topology)
                }
            } header: {
                ListHeader(title: "工作中", detail: "\(workingBucket.count)")
            }
            .listSectionSeparator(.hidden)
        }

        if !settledBucket.isEmpty {
            Section {
                DisclosureGroup(isExpanded: Binding(
                    get: { searching || settledExpanded },
                    set: { settledExpanded = $0 }
                )) {
                    ForEach(settledBucket) { item in
                        inboxRow(item, isFallback: inbox.isFallback, topology: topology)
                    }
                } label: {
                    HStack(spacing: 8) {
                        Text("已归档")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.secondary)
                        Spacer()
                        Text("\(settledBucket.count)")
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(palette.secondary)
                    }
                }
                .listRowBackground(palette.background)
            }
            .listSectionSeparator(.hidden)
        }
    }

    private func inboxControlBar(host: Host, inbox: MobileInboxSnapshot, unreadEvents: [InboxEventReference]) -> some View {
        HStack(spacing: 8) {
            inboxFilterChip(title: "仅未读", active: inboxUnreadOnly) {
                Haptics.select()
                inboxUnreadOnly.toggle()
            }
            inboxFilterChip(title: inboxAllHosts ? "全部主机" : host.name, active: inboxAllHosts) {
                Haptics.select()
                inboxAllHosts.toggle()
            }
            inboxFilterChip(title: inboxDisplayMode == .card ? "卡片" : "紧凑", active: false) {
                Haptics.select()
                inboxDisplayModeRaw = (inboxDisplayMode == .card ? InboxDisplayMode.compact : .card).rawValue
            }
            Spacer(minLength: 4)
            if !inbox.isFallback && !unreadEvents.isEmpty {
                Button("全部已读") {
                    Task { await performBatchInboxAction(.markAllRead, items: unreadEvents) }
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.ink)
                .buttonStyle(.borderless)
                .disabled(inboxActionBusyKey != nil)
            }
        }
        .padding(.vertical, 2)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
        .listRowBackground(palette.background)
    }

    private func inboxFilterChip(title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(active ? palette.onAccent : palette.ink2)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(active ? palette.accent : palette.fill, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func inboxRow(_ item: MobileInboxItem, isFallback: Bool, topology: WorkspaceTopology) -> some View {
        let canAnswerSession = item.source == .session && item.state == .waiting && item.sessionId.map { approvals.canAnswer($0) } == true
        let canAnswerConnector = item.source == .connectorAccess && item.accessRequestId != nil && item.actions.contains(.approve)
        let canInlineApprove = canAnswerSession || canAnswerConnector
        let isBusy = inboxActionBusyKey == item.threadKey || (item.sessionId != nil && approvals.deciding == item.sessionId)
        let suppressAutoAi = MobileDataSaver.shared.shouldSuppressAutoAiSummary
        let useAi = inboxAiSummaryEnabled && !suppressAutoAi && InboxPreviewLoader.isAiEligible(item)
        let preview = inboxPreviewLoader.resolvedPreview(for: item, useAiSummary: useAi)
        let isLoadingPreview = inboxPreviewLoader.isLoading(for: item, useAiSummary: useAi)
        let approvalPhrase = item.source == .session ? item.sessionId.flatMap { approvals.phrase(for: $0) } : nil
        let reviewDiffAction: (() -> Void)? = {
            guard item.canReviewDiff == true, let dir = item.directory, !dir.isEmpty else { return nil }
            return {
                Haptics.select()
                if !isFallback && item.unread && item.actions.contains(.markRead) {
                    Task { await performInboxItemAction(.markRead, item: item) }
                }
                inboxDiffTarget = InboxDiffTarget(hostID: item.hostId ?? hostID, path: dir)
            }
        }()

        return InboxSummaryCardRow(
            item: item,
            sessionTitle: item.sessionId.flatMap { topology.sessionsByID[$0]?.session }.flatMap {
                SessionTitleStore.cleanTitle($0.title, agentSessionID: $0.agentSessionID)
            },
            preview: preview,
            isLoadingPreview: isLoadingPreview,
            displayMode: inboxDisplayMode,
            aiSummaryEnabled: inboxAiSummaryEnabled,
            currentHostID: hostID,
            approvalPhrase: approvalPhrase,
            canInlineApprove: canInlineApprove,
            isBusy: isBusy,
            onOpen: { openInboxItem(item, isFallback: isFallback, topology: topology) },
            onReviewDiff: reviewDiffAction,
            onApprove: canInlineApprove ? { Task { await decideInboxApproval(item, allow: true) } } : nil,
            onDeny: canInlineApprove ? { Task { await decideInboxApproval(item, allow: false) } } : nil
        )
        .task(id: "\(item.threadKey)|\(item.eventId)|\(inboxDisplayModeRaw)|\(useAi)") {
            guard store.isRemote, inboxDisplayMode == .card, InboxPreviewLoader.isPreviewable(item) else { return }
            await inboxPreviewLoader.loadIfNeeded(item: item, store: store, useAiSummary: useAi)
        }
        .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(palette.background)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if !isFallback {
                if item.unread && item.actions.contains(.markRead) {
                    Button(lang.t("Mark Read", zh: "标为已读"), systemImage: "envelope.open") {
                        Task { await performInboxItemAction(.markRead, item: item) }
                    }
                    .tint(palette.accent)
                } else if !item.unread && item.actions.contains(.markUnread) {
                    Button(lang.t("Mark Unread", zh: "标为未读"), systemImage: "envelope.badge") {
                        Task { await performInboxItemAction(.markUnread, item: item) }
                    }
                    .tint(palette.need)
                }
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if !isFallback {
                if item.actions.contains(.archive) {
                    Button(lang.t("Archive", zh: "归档"), systemImage: "archivebox") {
                        Task { await performInboxItemAction(.archive, item: item) }
                    }
                    .tint(palette.secondary)
                } else if item.actions.contains(.unarchive) {
                    Button(lang.t("Move to Inbox", zh: "移回收件箱"), systemImage: "tray.and.arrow.down") {
                        Task { await performInboxItemAction(.unarchive, item: item) }
                    }
                    .tint(palette.accent)
                }
            }
            if canInlineApprove {
                Button(lang.t("Approve", zh: "批准")) { Task { await decideInboxApproval(item, allow: true) } }
                    .tint(palette.okDot)
                Button(lang.t("Deny", zh: "拒绝")) { Task { await decideInboxApproval(item, allow: false) } }
                    .tint(palette.bad)
            }
        }
        .contextMenu {
            Button(lang.t("Open", zh: "打开"), systemImage: "arrow.up.right.square") {
                openInboxItem(item, isFallback: isFallback, topology: topology)
            }
            if !isFallback {
                if item.unread && item.actions.contains(.markRead) {
                    Button(lang.t("Mark Read", zh: "标为已读"), systemImage: "envelope.open") {
                        Task { await performInboxItemAction(.markRead, item: item) }
                    }
                } else if !item.unread && item.actions.contains(.markUnread) {
                    Button(lang.t("Mark Unread", zh: "标为未读"), systemImage: "envelope.badge") {
                        Task { await performInboxItemAction(.markUnread, item: item) }
                    }
                }
                if item.actions.contains(.archive) {
                    Button(lang.t("Archive", zh: "归档"), systemImage: "archivebox") {
                        Task { await performInboxItemAction(.archive, item: item) }
                    }
                } else if item.actions.contains(.unarchive) {
                    Button(lang.t("Move to Inbox", zh: "移回收件箱"), systemImage: "tray.and.arrow.down") {
                        Task { await performInboxItemAction(.unarchive, item: item) }
                    }
                }
            }
            if canInlineApprove {
                Divider()
                Button(lang.t("Approve", zh: "批准"), systemImage: "checkmark") { Task { await decideInboxApproval(item, allow: true) } }
                Button(lang.t("Deny", zh: "拒绝"), systemImage: "xmark", role: .destructive) { Task { await decideInboxApproval(item, allow: false) } }
            }
        }
        .accessibilityIdentifier("inbox.item.\(item.threadKey)")
    }

    private func openInboxItem(_ item: MobileInboxItem, isFallback: Bool, topology: WorkspaceTopology) {
        Haptics.select()
        if !isFallback && item.unread && item.actions.contains(.markRead) {
            Task { await performInboxItemAction(.markRead, item: item) }
        }
        switch item.source {
        case .session, .structuredChat:
            if let sessionID = item.sessionId {
                if let resolved = topology.sessionsByID[sessionID] {
                    coordinator.openSession(resolved, topology: topology)
                } else {
                    coordinator.openTerminal(sessionID, siblings: topology.siblings(for: sessionID).map(\.id))
                }
            }
        case .bot:
            if let conversationID = item.botConversationId, !conversationID.isEmpty {
                coordinator.push(.chat(conversationID: conversationID))
            } else if let sessionID = item.sessionId {
                coordinator.openTerminal(sessionID, siblings: topology.siblings(for: sessionID).map(\.id))
            }
        case .dailyChat:
            coordinator.push(.dailyChat(chatID: item.chatId))
        case .connectorAccess:
            selectedAccessItem = item
        }
    }

    private func performInboxItemAction(_ action: InboxActionKind, item: MobileInboxItem) async {
        await updateInbox(key: item.threadKey, batch: false) {
            try await store.performInboxAction(action, event: item.event)
        }
    }

    private func performBatchInboxAction(_ action: InboxActionKind, items: [InboxEventReference]) async {
        await updateInbox(key: action.rawValue, batch: true) {
            try await store.performInboxAction(action, hostID: inboxHostFilter, items: items)
        }
    }

    private func updateInbox(key: String, batch: Bool, perform: () async throws -> MobileInboxSnapshot) async {
        guard inboxActionBusyKey == nil, store.isRemote else { return }
        let client = store.macClient
        inboxActionBusyKey = key
        defer { inboxActionBusyKey = nil }
        do {
            let next = try await perform()
            guard !Task.isCancelled, client === store.macClient else { return }
            // A read started before the mutation cannot replace its response.
            inboxRequest = UUID()
            inboxLoading = false
            inboxClient = client
            inboxSnapshot = next
            inboxError = nil
            if batch { Haptics.success() } else { Haptics.select() }
        } catch {
            guard !Task.isCancelled, client === store.macClient else { return }
            inboxError = error.localizedDescription
        }
    }

    private func decideInboxApproval(_ item: MobileInboxItem, allow: Bool) async {
        if item.source == .session, let sid = item.sessionId {
            await approvals.decide(allow, sessionID: sid, store: store)
            await refreshInbox(silent: true)
            return
        }
        if item.source == .connectorAccess, let requestID = item.accessRequestId {
            guard inboxActionBusyKey == nil else { return }
            inboxActionBusyKey = item.threadKey
            defer { inboxActionBusyKey = nil }
            let connection = store.connectionGeneration
            if allow {
                let verified = await BiometricSecurityManager.shared.authenticateForApproval(
                    reason: lang.t("Authenticate to approve connector access", zh: "验证身份以批准连接器接入请求")
                )
                guard verified else { return }
            }
            guard !Task.isCancelled, store.connectionGeneration == connection else { return }
            do {
                _ = try await store.command("mobile:bot-access-decide", input: [
                    "requestId": .string(requestID),
                    "grant": .bool(allow),
                ])
                Haptics.success()
                await refreshInbox(silent: true)
            } catch {
                inboxError = error.localizedDescription
            }
        }
    }

    // MARK: Project Sections

    private func projectGroups(host: Host, items: [ResolvedSession], topology: WorkspaceTopology)
        -> (active: [ProjectGroup], other: [ProjectGroup]) {
        let byProject = Dictionary(grouping: items, by: { $0.project?.id })
        let filtering = searching
        var active: [ProjectGroup] = []
        var other: [ProjectGroup] = []
        for project in topology.projects(for: hostID) {
            let sessions = byProject[project.id, default: []]
            if filtering && sessions.isEmpty {
                let fields = [host.name, topology.hostNumber(for: hostID), project.name]
                    + project.worktrees.flatMap { [$0.name, $0.branch, $0.path] }
                guard WorkspaceTopology.matches(query, fields: fields) else { continue }
            }
            let group = ProjectGroup(project: project, sessions: sessions)
            if filtering ? !sessions.isEmpty : group.isActive { active.append(group) }
            else { other.append(group) }
        }
        return (active, other)
    }

    @ViewBuilder
    private func groupedSections(host: Host, items: [ResolvedSession], topology: WorkspaceTopology) -> some View {
        let groups = projectGroups(host: host, items: items, topology: topology)
        let active = groups.active
        let other = groups.other
        let standalone = items.filter { $0.worktree == nil }

        if active.isEmpty && other.isEmpty && standalone.isEmpty {
            if searching {
                ContentUnavailableView.search(text: query).listRowSeparator(.hidden).listRowBackground(palette.background)
            } else {
                ContentUnavailableView("这台服务器还没有会话", systemImage: "terminal",
                                       description: Text(host.online ? "点右上角的加号新建一个。" : "主机上线后可以新建会话。"))
                    .listRowSeparator(.hidden).listRowBackground(palette.background)
            }
        }

        ForEach(active) { group in
            Section {
                ForEach(group.sessions) { item in
                    sessionLink(item, topology: topology)
                }
            } header: {
                projectHeader(group)
            }
            .listSectionSeparator(.hidden)
        }

        if !standalone.isEmpty {
            Section {
                ForEach(standalone) { item in
                    sessionLink(item, topology: topology)
                }
            } header: {
                ListHeader(title: "未关联项目", detail: "\(standalone.count) 个会话")
            }
            .listSectionSeparator(.hidden)
        }

        if !other.isEmpty {
            Section {
                ForEach(other) { group in
                    otherProjectRow(group, topology: topology)
                }
            } header: {
                ListHeader(title: active.isEmpty && standalone.isEmpty ? "项目" : "其他项目")
            }
            .listSectionSeparator(.hidden)
        }
    }

    private func projectHeader(_ group: ProjectGroup) -> some View {
        Button {
            coordinator.openProject(group.id, hostID: hostID)
        } label: {
            HStack(spacing: 4) {
                Text(group.project.name)
                Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(palette.faint)
                    .accessibilityHidden(true)
                Spacer(minLength: 8)
                Text("\(group.sessions.count) 个会话").monospacedDigit()
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(palette.secondary)
            .textCase(nil)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("打开项目的全部 Worktree")
        .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder
    private func otherProjectRow(_ group: ProjectGroup, topology: WorkspaceTopology) -> some View {
        if group.sessions.isEmpty {
            NavigationLink(value: PrimaryRoute.project(projectID: group.id, hostID: hostID)) {
                folderLabel(group.project.name, detail: "没有会话")
            }
            .listRowBackground(palette.background)
        } else {
            DisclosureGroup(isExpanded: expansion(group.id)) {
                ForEach(group.sessions) { item in
                    sessionLink(item, topology: topology)
                }
            } label: {
                folderLabel(group.project.name, detail: "\(group.sessions.count) 个可继续")
            }
            .listRowBackground(palette.background)
            .contextMenu {
                Button("打开项目", systemImage: "folder") { coordinator.openProject(group.id, hostID: hostID) }
            }
        }
    }

    private func folderLabel(_ name: String, detail: String) -> some View {
        HStack(spacing: 12) {
            RowGlyph(symbol: "folder")
            Text(name).font(.body).foregroundStyle(palette.ink).lineLimit(1)
            Spacer(minLength: 8)
            Text(detail).font(.subheadline).foregroundStyle(palette.secondary).monospacedDigit()
        }
        .padding(.vertical, 4)
    }

    private func expansion(_ id: String) -> Binding<Bool> {
        Binding {
            expandedProjects.split(separator: "\n").contains(Substring(id))
        } set: { open in
            var ids = expandedProjects.split(separator: "\n").map(String.init).filter { $0 != id }
            if open { ids.append(id) }
            expandedProjects = ids.suffix(40).joined(separator: "\n")
        }
    }

    // MARK: Rows

    private func sessionLink(_ item: ResolvedSession, topology: WorkspaceTopology, context: String? = nil) -> some View {
        let answerable = item.column == .waiting && approvals.canAnswer(item.id)
        var subtitle = item.detailLine(request: approvals.phrase(for: item.id))
        if let context { subtitle = "\(context) · \(subtitle)" }
        return NavigationLink(value: coordinator.route(for: item, topology: topology)) {
            SessionListRow(item: item, subtitle: subtitle)
        }
        .listRowBackground(palette.background)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if answerable {
                Button(lang.t("Approve", zh: "批准")) { Task { await approvals.decide(true, sessionID: item.id, store: store) } }
                    .tint(palette.okDot)
                Button(lang.t("Deny", zh: "拒绝")) { Task { await approvals.decide(false, sessionID: item.id, store: store) } }
                    .tint(palette.bad)
            } else {
                Button(lang.t("Details", zh: "详情"), systemImage: "info.circle") { coordinator.openSessionDetail(item.id) }
                    .tint(palette.secondary)
            }
        }
        .contextMenu {
            if item.isOpenable, item.worktree != nil {
                Button(lang.t("Open Terminal", zh: "打开终端"), systemImage: "terminal") {
                    coordinator.openTerminal(item.id, siblings: topology.siblings(for: item.id).map(\.id))
                }
            }
            Button(lang.t("Session Details", zh: "会话详情"), systemImage: "info.circle") { coordinator.openSessionDetail(item.id) }
            if let worktree = item.worktree {
                Button(lang.t("View Worktree", zh: "所在 Worktree"), systemImage: "arrow.triangle.branch") { coordinator.openWorktree(worktree.id, hostID: hostID) }
            }
            if answerable {
                Divider()
                Button(lang.t("Approve", zh: "批准"), systemImage: "checkmark") { Task { await approvals.decide(true, sessionID: item.id, store: store) } }
                Button(lang.t("Deny", zh: "拒绝"), systemImage: "xmark", role: .destructive) { Task { await approvals.decide(false, sessionID: item.id, store: store) } }
            }
        }
        .accessibilityIdentifier("directory.session.\(item.id)")
    }

    private func emptyRow(_ title: String) -> some View {
        Text(title)
            .font(.subheadline)
            .foregroundStyle(palette.secondary)
            .listRowSeparator(.hidden)
            .listRowBackground(palette.background)
    }
}

struct ServerInboxGroups {
    private(set) var inbox: [MobileInboxItem] = []
    private(set) var working: [MobileInboxItem] = []
    private(set) var settled: [MobileInboxItem] = []
    private(set) var unread: [InboxEventReference] = []

    init(_ items: [MobileInboxItem]) {
        for item in items {
            switch item.bucket {
            case .inbox: inbox.append(item)
            case .working: working.append(item)
            case .settled: settled.append(item)
            }
            if item.unread, item.actions.contains(.markRead) { unread.append(item.event) }
        }
    }
}

/// Drag the projects of one server into the order they are listed in.
private struct ProjectOrderSheet: View {
    let hostID: String
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let projects = store.topology.projects(for: hostID)
        List {
            ForEach(projects) { project in
                Text(project.name).listRowBackground(palette.sheet)
            }
            .onMove { source, destination in
                Haptics.select()
                coordinator.moveFolders(hostID: hostID, visibleProjectIDs: projects.map(\.id), from: source, to: destination, store: store)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.sheet)
        .environment(\.editMode, .constant(.active))
        .navigationTitle("项目顺序")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.fontWeight(.semibold) }
        }
    }
}
