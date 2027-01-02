import SwiftUI
import MoshiCore

/// Unified Home Triage Inbox sheet backed by Mac's MobileInboxSnapshot + AI summary cards.
struct TriageInboxView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    @State private var inboxSnapshot: MobileInboxSnapshot?
    @State private var inboxClient: MacClient?
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var query = ""
    @State private var unreadOnly = false
    @State private var settledExpanded = false
    @State private var busyKey: String?
    @State private var approvals = ApprovalWatcher()
    @State private var previewLoader = InboxPreviewLoader()
    @State private var diffTarget: DiffTarget?
    @State private var selectedAccessItem: MobileInboxItem?
    @AppStorage("moshi.inboxDisplayMode") private var displayModeRaw = InboxDisplayMode.card.rawValue

    private struct DiffTarget: Identifiable {
        let id = UUID()
        let hostID: String
        let path: String
    }

    private var displayMode: InboxDisplayMode {
        InboxDisplayMode(rawValue: displayModeRaw) ?? .card
    }

    private var effectiveInbox: MobileInboxSnapshot {
        if let direct = store.federatedInbox { return direct }
        if inboxClient === store.macClient, let inboxSnapshot {
            return inboxSnapshot
        }
        return MobileInboxSnapshot.fallback(workspace: store.snapshot)
    }

    private var aiSummaryEnabled: Bool {
        inboxSnapshot?.aiSummaryEnabled ?? store.capabilities.contains("mobile:activity-preview")
    }

    private var searching: Bool {
        query.contains { !$0.isWhitespace }
    }

    var body: some View {
        let topology = store.topology
        let inbox = effectiveInbox
        let filtered = inbox.filter(hostID: nil, unreadOnly: unreadOnly, query: query)
        let inboxBucket = filtered.filter { $0.bucket == .inbox }
        let workingBucket = filtered.filter { $0.bucket == .working }
        let settledBucket = filtered.filter { $0.bucket == .settled }
        let unreadEvents = filtered.filter { $0.unread && $0.actions.contains(.markRead) }.map(\.event)
        let approvalSessionIDs = Array(Set(filtered.compactMap { $0.source == .session && $0.state == .waiting ? $0.sessionId : nil }).prefix(6))

        NavigationStack {
            List {
                controlBar(inbox: inbox, unreadEvents: unreadEvents)

                if let errorMessage, store.connectionError == nil {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.footnote)
                            .foregroundStyle(palette.need)
                        Text("收件箱同步异常：\(errorMessage)")
                            .font(.footnote)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(2)
                        Spacer(minLength: 8)
                        Button("重试") { Task { await refreshInbox(silent: false) } }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .buttonStyle(.borderless)
                    }
                    .listRowSeparator(.hidden)
                    .listRowBackground(palette.background)
                }

                Section {
                    if loading && inboxSnapshot == nil {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("正在同步收件箱…")
                                .font(.subheadline)
                                .foregroundStyle(palette.secondary)
                        }
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                    } else if inboxBucket.isEmpty {
                        ContentUnavailableView(
                            searching ? "没有匹配的收件箱事项" : "收件箱已清空",
                            systemImage: "tray",
                            description: Text(searching ? "尝试换个关键词搜索标题或 AI 摘要。" : "目前没有待确认、报错或刚完成的会话。")
                        )
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                    } else {
                        ForEach(inboxBucket) { item in
                            row(item, isFallback: inbox.isFallback, topology: topology)
                        }
                    }
                } header: {
                    ListHeader(title: "收件箱", detail: inboxBucket.isEmpty ? nil : "\(inboxBucket.count)")
                }
                .listSectionSeparator(.hidden)

                if !workingBucket.isEmpty {
                    Section {
                        ForEach(workingBucket) { item in
                            row(item, isFallback: inbox.isFallback, topology: topology)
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
                                row(item, isFallback: inbox.isFallback, topology: topology)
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
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background(palette.background)
            .searchable(text: $query, prompt: "搜索标题、AI 摘要、会话或项目")
            .navigationTitle("待办收件箱")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(displayMode == .card ? "紧凑" : "卡片") {
                        Haptics.select()
                        displayModeRaw = (displayMode == .card ? InboxDisplayMode.compact : .card).rawValue
                    }
                    .font(.subheadline)
                    .foregroundStyle(palette.secondary)
                }
            }
            .refreshable {
                await store.refreshRemote()
                await refreshInbox(silent: false)
            }
            .sheet(item: $diffTarget) { target in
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
                        dismiss()
                        coordinator.selectTab(.bot)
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
            .task(id: ApprovalScope(sessionIDs: approvalSessionIDs, active: scenePhase == .active)) {
                guard scenePhase == .active else { return }
                await approvals.run(store: store, sessionIDs: approvalSessionIDs)
            }
            .task(id: "\(store.connectionGeneration)-\(scenePhase == .active)") {
                if inboxClient !== store.macClient {
                    inboxClient = store.macClient
                    inboxSnapshot = nil
                    errorMessage = nil
                }
                guard scenePhase == .active, store.isRemote else { return }
                while !Task.isCancelled {
                    await refreshInbox(silent: inboxSnapshot != nil)
                    try? await Task.sleep(for: .seconds(6))
                }
            }
        }
    }

    private func controlBar(inbox: MobileInboxSnapshot, unreadEvents: [InboxEventReference]) -> some View {
        HStack(spacing: 8) {
            filterChip(title: "仅未读", active: unreadOnly) {
                Haptics.select()
                unreadOnly.toggle()
            }
            if aiSummaryEnabled {
                Text("AI 摘要")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.diffBadge)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(palette.diffBadge.opacity(0.14), in: Capsule())
                    .overlay(Capsule().strokeBorder(palette.diffBadge.opacity(0.36), lineWidth: 0.5))
            }
            Spacer(minLength: 4)
            if !inbox.isFallback && !unreadEvents.isEmpty {
                Button("全部已读") {
                    Task { await performBatchAction(.markAllRead, items: unreadEvents) }
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.ink)
                .buttonStyle(.borderless)
                .disabled(busyKey != nil)
            }
        }
        .padding(.vertical, 2)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))
        .listRowBackground(palette.background)
    }

    private func filterChip(title: String, active: Bool, action: @escaping () -> Void) -> some View {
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

    private func row(_ item: MobileInboxItem, isFallback: Bool, topology: WorkspaceTopology) -> some View {
        let canAnswerSession = item.source == .session && item.state == .waiting && item.sessionId.map { approvals.canAnswer($0) } == true
        let canAnswerConnector = item.source == .connectorAccess && item.accessRequestId != nil && item.actions.contains(.approve)
        let canInlineApprove = canAnswerSession || canAnswerConnector
        let isBusy = busyKey == item.threadKey || (item.sessionId != nil && approvals.deciding == item.sessionId)
        let suppressAutoAi = MobileDataSaver.shared.shouldSuppressAutoAiSummary
        let useAi = aiSummaryEnabled && !suppressAutoAi && InboxPreviewLoader.isAiEligible(item)
        let preview = previewLoader.resolvedPreview(for: item, useAiSummary: useAi)
        let isLoadingPreview = previewLoader.isLoading(for: item, useAiSummary: useAi)
        let approvalPhrase = item.source == .session ? item.sessionId.flatMap { approvals.phrase(for: $0) } : nil
        let reviewDiffAction: (() -> Void)? = {
            guard item.canReviewDiff == true, let dir = item.directory, !dir.isEmpty, let hostID = item.hostId else { return nil }
            return {
                Haptics.select()
                if !isFallback && item.unread && item.actions.contains(.markRead) {
                    Task { await performItemAction(.markRead, item: item) }
                }
                diffTarget = DiffTarget(hostID: hostID, path: dir)
            }
        }()

        return InboxSummaryCardRow(
            item: item,
            sessionTitle: item.sessionId.flatMap { topology.sessionsByID[$0]?.session }.flatMap {
                SessionTitleStore.cleanTitle($0.title, agentSessionID: $0.agentSessionID)
            },
            preview: preview,
            isLoadingPreview: isLoadingPreview,
            displayMode: displayMode,
            aiSummaryEnabled: aiSummaryEnabled,
            currentHostID: nil,
            approvalPhrase: approvalPhrase,
            canInlineApprove: canInlineApprove,
            isBusy: isBusy,
            onOpen: { open(item, isFallback: isFallback, topology: topology) },
            onReviewDiff: reviewDiffAction,
            onApprove: canInlineApprove ? { Task { await decideApproval(item, allow: true) } } : nil,
            onDeny: canInlineApprove ? { Task { await decideApproval(item, allow: false) } } : nil
        )
        .task(id: "\(item.threadKey)|\(item.eventId)|\(displayModeRaw)|\(useAi)") {
            guard store.isRemote, displayMode == .card, InboxPreviewLoader.isPreviewable(item) else { return }
            await previewLoader.loadIfNeeded(item: item, store: store, useAiSummary: useAi)
        }
        .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(palette.background)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if !isFallback {
                if item.unread && item.actions.contains(.markRead) {
                    Button(lang.t("Mark Read", zh: "标为已读"), systemImage: "envelope.open") {
                        Task { await performItemAction(.markRead, item: item) }
                    }
                    .tint(palette.accent)
                } else if !item.unread && item.actions.contains(.markUnread) {
                    Button(lang.t("Mark Unread", zh: "标为未读"), systemImage: "envelope.badge") {
                        Task { await performItemAction(.markUnread, item: item) }
                    }
                    .tint(palette.need)
                }
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if !isFallback {
                if item.actions.contains(.archive) {
                    Button(lang.t("Archive", zh: "归档"), systemImage: "archivebox") {
                        Task { await performItemAction(.archive, item: item) }
                    }
                    .tint(palette.secondary)
                } else if item.actions.contains(.unarchive) {
                    Button(lang.t("Move to Inbox", zh: "移回收件箱"), systemImage: "tray.and.arrow.down") {
                        Task { await performItemAction(.unarchive, item: item) }
                    }
                    .tint(palette.accent)
                }
            }
        }
    }

    private func refreshInbox(silent: Bool) async {
        guard store.isRemote else { return }
        let client = store.macClient
        if !silent { loading = true }
        defer { if !silent { loading = false } }
        do {
            let next = try await store.mobileInbox()
            guard store.macClient === client, !Task.isCancelled else { return }
            inboxClient = client
            inboxSnapshot = next
            errorMessage = nil
        } catch {
            guard store.macClient === client, !Task.isCancelled else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func performItemAction(_ action: InboxActionKind, item: MobileInboxItem) async {
        guard busyKey == nil else { return }
        busyKey = item.threadKey
        defer { busyKey = nil }
        do {
            let next = try await store.performInboxAction(action, event: item.event)
            inboxClient = store.macClient
            inboxSnapshot = next
            errorMessage = nil
            Haptics.select()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func performBatchAction(_ action: InboxActionKind, items: [InboxEventReference]) async {
        guard busyKey == nil else { return }
        busyKey = action.rawValue
        defer { busyKey = nil }
        do {
            let next = try await store.performInboxAction(action, hostID: nil, items: items)
            inboxClient = store.macClient
            inboxSnapshot = next
            errorMessage = nil
            Haptics.success()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func decideApproval(_ item: MobileInboxItem, allow: Bool) async {
        if item.source == .session, let sid = item.sessionId {
            await approvals.decide(allow, sessionID: sid, store: store)
            await refreshInbox(silent: true)
            return
        }
        if item.source == .connectorAccess, let requestID = item.accessRequestId {
            guard busyKey == nil else { return }
            busyKey = item.threadKey
            defer { busyKey = nil }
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
                errorMessage = error.localizedDescription
            }
        }
    }

    private func open(_ item: MobileInboxItem, isFallback: Bool, topology: WorkspaceTopology) {
        Haptics.select()
        if !isFallback && item.unread && item.actions.contains(.markRead) {
            Task { await performItemAction(.markRead, item: item) }
        }
        if item.source == .connectorAccess {
            selectedAccessItem = item
            return
        }
        dismiss()
        switch item.source {
        case .session, .structuredChat:
            if let sessionID = item.sessionId {
                coordinator.selectTab(.feed)
                if let resolved = topology.resolvedSessions(hostIDs: nil).first(where: { $0.id == sessionID }) {
                    coordinator.openSession(resolved, topology: topology)
                } else {
                    coordinator.openTerminal(sessionID, siblings: topology.siblings(for: sessionID).map(\.id))
                }
            }
        case .bot:
            if let conversationID = item.botConversationId, !conversationID.isEmpty {
                coordinator.selectTab(.bot)
                coordinator.push(.chat(conversationID: conversationID))
            } else if let sessionID = item.sessionId {
                coordinator.selectTab(.feed)
                coordinator.openTerminal(sessionID, siblings: topology.siblings(for: sessionID).map(\.id))
            }
        case .dailyChat:
            coordinator.selectTab(.chat)
            coordinator.push(.dailyChat(chatID: item.chatId))
        case .connectorAccess:
            break
        }
    }
}
