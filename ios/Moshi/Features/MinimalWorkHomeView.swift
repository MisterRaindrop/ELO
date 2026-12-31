import SwiftUI
import MoshiCore

/// Minimalist Work Home screen structured as a compact 3-bucket Inbox:
/// 1. 收件箱 (Inbox): waiting approvals / failed / interrupted / newly completed items (swipe left or right -> red 归档)
/// 2. 工作中 (Working): currently running Agent & Bot workers
/// 3. 已归档 (Archived): navigation entry pushing to the searchable `WorkArchivedListView` subpage
struct MinimalWorkHomeView: View {
    let coordinator: NavigationCoordinator
    let cache: WorkProjectionCache

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var inboxStore: WorkInboxStore { .shared }

    @State private var selectedAccessItem: MobileInboxItem?

    @Environment(\.dynamicTypeSize) private var typeSize
    private var largeText: Bool { typeSize >= .xxLarge }
    private var adaptiveLayout: AnyLayout {
        largeText ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 10))
    }

    var body: some View {
        let state = WorkInboxState(cache: cache, store: store)

        VStack(spacing: 0) {
            EloTopNavBar(showBorder: false) {
                EloNavIconButton(
                    icon: .menu,
                    size: 19,
                    lineWidth: 1.9,
                    accessibilityLabel: "打开侧边栏",
                    accessibilityIdentifier: "workHome.menu"
                ) {
                    coordinator.openDrawer()
                }
            } center: {
                EloNavTitle(title: "Work")
            } trailing: {
                EloNavIconButton(
                    icon: .plus,
                    size: 18,
                    lineWidth: 2.0,
                    accessibilityLabel: "新建 Work",
                    accessibilityIdentifier: "workHome.newWork"
                ) {
                    coordinator.openNewWork()
                }
            }

            List {
                if store.isFederated {
                    FederationStatusButton(coordinator: coordinator)
                        .listRowInsets(EdgeInsets(top: 2, leading: 22, bottom: 2, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                }

                if let connectionError = store.connectionError {
                    connectionWarningBanner(errorText: connectionError)
                        .listRowInsets(EdgeInsets(top: 10, leading: 22, bottom: 8, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                }
                WorkInboxNotice(state: state, coordinator: coordinator, showsConnectionError: false)
                if store.isFederated, !store.workTasks.isEmpty {
                    FederatedTasksView(coordinator: coordinator)
                        .listRowInsets(EdgeInsets(top: 2, leading: 22, bottom: 2, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                }

                if let projection = state.projection, state.phase != .connecting {
                    buckets(projection, connection: state.connection, showEmpty: state.canShowEmpty)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .scrollIndicators(.hidden)
            .environment(\.defaultMinListRowHeight, 10)
            .background(palette.background)
            .modifier(WorkInboxLoader(cache: cache, key: state.key))
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: state.connection) { _, _ in selectedAccessItem = nil }
        .sheet(item: $selectedAccessItem) { accessItem in
            BotAccessRequestSheet(
                item: accessItem,
                onOpenBotConversation: { conversationID in
                    coordinator.openBotConversation(conversationID)
                },
                onDecided: {
                    await inboxStore.refresh(store: store, silent: true)
                }
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    @ViewBuilder
    private func buckets(_ projection: WorkInboxProjection, connection: UUID, showEmpty: Bool) -> some View {
        if !projection.inbox.isEmpty || showEmpty {
            sectionHeader("收件箱 · \(projection.inbox.count)", topPadding: 14)
            if projection.inbox.isEmpty {
                emptyInboxRow(showNewWorkButton: projection.working.isEmpty)
                    .listRowInsets(EdgeInsets(top: 4, leading: 22, bottom: 8, trailing: 22))
                    .listRowSeparator(.hidden)
                    .listRowBackground(palette.background)
            } else {
                rows(projection.inbox, connection: connection)
            }
        }

        if !projection.working.isEmpty {
            sectionDividerRow
            sectionHeader("工作中 · \(projection.working.count)", topPadding: 2)
            rows(projection.working, connection: connection)
        }

        if !projection.archived.isEmpty || showEmpty {
            sectionDividerRow
            archivedEntryRow(count: projection.archived.count)
                .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 24, trailing: 22))
                .listRowSeparator(.hidden)
                .listRowBackground(palette.background)
        }
    }

    private func rows(_ items: [WorkInboxRowItem], connection: UUID) -> some View {
        ForEach(items) { item in
            WorkInboxCompactRow(item: item, dimmed: false, showBottomDivider: item.id != items.last?.id) {
                guard item.matches(connection: connection, store: store) else { return }
                Haptics.select()
                if item.unread {
                    Task {
                        guard item.matches(connection: connection, store: store) else { return }
                        await inboxStore.toggleRead(item, store: store, silent: true)
                    }
                }
                if case .connectorAccess = item.target {
                    selectedAccessItem = item.inboxItem
                } else {
                    item.open(coordinator: coordinator, connection: connection, store: store)
                }
            }
            .swipeActions(edge: .leading, allowsFullSwipe: false) {
                archiveSwipeButton(for: item, connection: connection)
                WorkReadSwipeButton(item: item, connection: connection)
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                archiveSwipeButton(for: item, connection: connection)
            }
        }
    }

    @ViewBuilder
    private func archiveSwipeButton(for item: WorkInboxRowItem, connection: UUID) -> some View {
        if item.canArchive {
            Button {
                Task {
                    guard item.matches(connection: connection, store: store) else { return }
                    Haptics.select()
                    await inboxStore.archive(item, store: store)
                }
            } label: {
                Label("归档", systemImage: "archivebox")
            }
            .tint(palette.bad)
        }
    }

    // MARK: - Section Chrome

    private func sectionHeader(_ title: String, topPadding: CGFloat) -> some View {
        Text(title)
            .font(EloTypography.sectionKicker)
            .tracking(-0.1)
            .foregroundStyle(palette.secondary)
            .accessibilityAddTraits(.isHeader)
            .listRowInsets(EdgeInsets(top: topPadding, leading: 22, bottom: 6, trailing: 22))
            .listRowSeparator(.hidden)
            .listRowBackground(palette.background)
    }

    private var sectionDividerRow: some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
            .listRowInsets(EdgeInsets(top: 14, leading: 22, bottom: 14, trailing: 22))
            .listRowSeparator(.hidden)
            .listRowBackground(palette.background)
    }

    private func emptyInboxRow(showNewWorkButton: Bool) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("收件箱已清空")
                .font(.subheadline)
                .tracking(-0.15)
                .foregroundStyle(palette.muted)

            if showNewWorkButton {
                Button {
                    Haptics.tap()
                    coordinator.openNewWork()
                } label: {
                    HStack(spacing: 5) {
                        EloLineIcon(kind: .plus, size: 13, lineWidth: 2.0)
                        Text("新建 Work")
                            .font(.subheadline.weight(.medium))
                            .tracking(-0.15)
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 13)
                    .frame(minHeight: 44)
                    .background(palette.fill, in: Capsule())
                }
                .buttonStyle(WorkHomePressOpacityStyle())
                .accessibilityIdentifier("workHome.emptyNewWork")
            }
        }
        .padding(.vertical, 10)
    }

    private func archivedEntryRow(count: Int) -> some View {
        Button {
            Haptics.select()
            coordinator.push(.workArchived)
        } label: {
            HStack(spacing: 8) {
                Text("已归档 · \(count)")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 8)
                EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                    .foregroundStyle(palette.secondary)
            }
            .padding(.vertical, 8)
            .controlHitTarget()
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("workHome.archivedEntry")
    }

    // MARK: - Banners

    private func connectionWarningBanner(errorText: String) -> some View {
        let diagnosis = store.localizedConnectionDiagnosis(in: lang)
        let headline = diagnosis?.cause ?? "与 \(store.macName) 断开连接"
        let detail = diagnosis?.check ?? errorText
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)

        return VStack(alignment: .leading, spacing: 9) {
            adaptiveLayout {
                Button {
                    coordinator.openFullSettings(initialRoute: .connection)
                } label: {
                    HStack(alignment: .top, spacing: 9) {
                        EloStatusDot(tone: .waiting, size: 7.5)
                            .padding(.top, 5)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(headline)
                                .font(.subheadline.weight(.medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(largeText ? nil : 1)
                            Text(detail)
                                .font(.caption)
                                .foregroundStyle(palette.secondary)
                                .lineLimit(largeText ? nil : 2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .controlHitTarget()
                }
                .buttonStyle(.plain)

                Button {
                    retryWorkInbox(store: store, coordinator: coordinator)
                } label: {
                    Text(!store.isRemote ? lang.t("Settings", zh: "连接设置") : lang.t("Retry", zh: "重试"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .background(palette.fill, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("workHome.connectionRetry")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.bgSoft, in: shape)
        .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workHome.connectionBanner")
    }

}

// MARK: - Level-2 Archived Subpage

/// Searchable Level-2 list of archived & settled Work items pushed from `已归档 · N >`.
struct WorkArchivedListView: View {
    let coordinator: NavigationCoordinator
    let cache: WorkProjectionCache

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var query = ""

    private var inboxStore: WorkInboxStore { .shared }

    var body: some View {
        let state = WorkInboxState(cache: cache, store: store)
        let archived = state.projection?.archived ?? []
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let rows = needle.isEmpty ? archived : archived.filter { row in
            row.title.localizedCaseInsensitiveContains(needle)
                || row.summaryText?.localizedCaseInsensitiveContains(needle) == true
                || row.summaryProgress?.localizedCaseInsensitiveContains(needle) == true
                || row.projectLabel.localizedCaseInsensitiveContains(needle)
                || row.hostLabel.localizedCaseInsensitiveContains(needle)
                || row.statusLabel.localizedCaseInsensitiveContains(needle)
        }

        List {
            WorkInboxNotice(state: state, coordinator: coordinator, showsConnectionError: true)
            if rows.isEmpty && state.canShowEmpty {
                ContentUnavailableView(
                    needle.isEmpty ? "暂无已归档任务" : "没有匹配的归档任务",
                    systemImage: "archivebox",
                    description: Text(needle.isEmpty ? "在收件箱左右滑动任意条目并点「归档」，会收进这里。" : "换个名称、项目或主机名试试。")
                )
                .listRowSeparator(.hidden)
                .listRowBackground(palette.background)
            } else {
                ForEach(rows) { item in
                    WorkInboxCompactRow(item: item, dimmed: true, showBottomDivider: item.id != rows.last?.id) {
                        guard item.matches(connection: state.connection, store: store) else { return }
                        Haptics.select()
                        item.open(coordinator: coordinator, connection: state.connection, store: store)
                    }
                    .swipeActions(edge: .leading, allowsFullSwipe: false) {
                        unarchiveSwipeButton(for: item, connection: state.connection)
                        WorkReadSwipeButton(item: item, connection: state.connection)
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        unarchiveSwipeButton(for: item, connection: state.connection)
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .environment(\.defaultMinListRowHeight, 10)
        .background(palette.background)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索已归档任务")
        .navigationTitle("已归档")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(WorkInboxLoader(cache: cache, key: state.key))
    }

    @ViewBuilder
    private func unarchiveSwipeButton(for item: WorkInboxRowItem, connection: UUID) -> some View {
        if item.canUnarchive {
            Button {
                Task {
                    guard item.matches(connection: connection, store: store) else { return }
                    Haptics.select()
                    await inboxStore.unarchive(item, store: store)
                }
            } label: {
                Label("移回收件箱", systemImage: "tray.and.arrow.up")
            }
            .tint(palette.dotRun)
        }
    }
}

private struct WorkReadSwipeButton: View {
    let item: WorkInboxRowItem
    let connection: UUID
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.eloLanguage) private var lang
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if let action = item.readAction, WorkInboxStore.shared.supportsActions(for: item, store: store) {
            Button {
                Task {
                    guard item.matches(connection: connection, store: store) else { return }
                    Haptics.select()
                    await WorkInboxStore.shared.toggleRead(item, store: store)
                }
            } label: {
                Label(action == .markRead ? lang.t("Mark as Read", zh: "标为已读") : lang.t("Mark as Unread", zh: "标为未读"),
                      systemImage: action == .markRead ? "envelope.open" : "envelope.badge")
            }
            .tint(palette.link)
        }
    }
}

private extension WorkInboxRowItem {
    @MainActor func matches(connection: UUID, store: WorkspaceStore) -> Bool {
        guard connection == store.connectionGeneration else { return false }
        if case .session(let id) = target, let current = store.session(id) {
            return current.hostID == hostID
        }
        // A live inbox event may outlive its terminal.
        return inboxItem != nil || sessionID == nil
    }

    @MainActor func open(coordinator: NavigationCoordinator, connection: UUID, store: WorkspaceStore) {
        switch target {
        case .session(let id):
            if let hostID, store.session(id) != nil {
                coordinator.openProjectedSession(id, hostID: hostID, connection: connection, store: store)
            } else if inboxItem != nil {
                coordinator.openSessionDetail(id)
            }
        case .botConversation(let id):
            coordinator.openBotConversation(id)
        case .connectorAccess:
            break
        }
    }
}

// MARK: - Shared compact row with optional summary

private struct WorkInboxCompactRow: View {
    let item: WorkInboxRowItem
    let dimmed: Bool
    let showBottomDivider: Bool
    let onTap: () -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Button(action: onTap) {
            WorkHomeRowLabel(item: item, dimmed: dimmed).equatable()
        }
        .buttonStyle(WorkHomePressOpacityStyle())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("workHome.row.\(item.id)")
        .overlay(alignment: .bottom) {
            if showBottomDivider {
                Rectangle().fill(palette.subtleLine).frame(height: 0.5)
            }
        }
        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
        .listRowSeparator(.hidden)
        .listRowBackground(palette.background)
    }
}

struct WorkHomeRowLabel: View, Equatable {
    let item: WorkInboxRowItem
    let dimmed: Bool
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.eloLanguage) private var lang

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.dimmed == rhs.dimmed
            && lhs.item.id == rhs.item.id
            && lhs.item.title == rhs.item.title
            && lhs.item.summaryText == rhs.item.summaryText
            && lhs.item.summaryProgress == rhs.item.summaryProgress
            && lhs.item.unread == rhs.item.unread
            && lhs.item.projectLabel == rhs.item.projectLabel
            && lhs.item.hostLabel == rhs.item.hostLabel
            && lhs.item.tone == rhs.item.tone
            && lhs.item.statusLabel == rhs.item.statusLabel
            && lhs.item.sortDate == rhs.item.sortDate
            && lhs.item.timeText.isEmpty == rhs.item.timeText.isEmpty
    }

    private var dotTone: EloStatusDot.Tone {
        if dimmed && item.tone == .idle { return .off }
        switch item.tone {
        case .waiting: return .waiting
        case .failed: return .failed
        case .completed: return dimmed ? .off : .ok
        case .running: return .running
        case .idle: return .off
        }
    }

    private var statusColor: Color {
        if dimmed { return palette.muted }
        switch item.tone {
        case .waiting: return palette.dotWait
        case .failed: return palette.bad
        case .completed: return palette.dotOk
        case .running: return palette.secondary
        case .idle: return palette.muted
        }
    }

    var body: some View {
        let stacked = typeSize >= .xxLarge
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
        HStack(alignment: .top, spacing: 12) {
            EloStatusDot(tone: dotTone, canPulse: false).padding(.top, 6)
            VStack(alignment: .leading, spacing: 4) {
                layout {
                    Text(item.title)
                        .font(.subheadline.weight(item.unread ? .bold : dimmed ? .medium : .semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(stacked ? nil : 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityValue(item.unread ? lang.t("Unread", zh: "未读") : "")
                    Text(item.statusLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(statusColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let summary = item.summaryText {
                    Text(summary)
                        .font(.footnote)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(stacked ? nil : 2)
                }
                if let progress = item.summaryProgress {
                    Text(progress)
                        .font(.caption.weight(.medium))
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                        .lineLimit(stacked ? nil : 1)
                }
                layout {
                    Text(item.metaMonoText)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(palette.muted)
                        .lineLimit(stacked ? nil : 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !item.timeText.isEmpty {
                        WorkHomeRelativeTimeLabel(sortDate: item.sortDate)
                    }
                }
            }
        }
        .multilineTextAlignment(.leading)
        .padding(.vertical, 13)
        .opacity(dimmed ? 0.72 : 1.0)
        .contentShape(Rectangle())
    }
}

private struct WorkHomeRelativeTimeLabel: View, Equatable {
    let sortDate: Date
    @Environment(\.moshiPalette) private var palette

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.sortDate == rhs.sortDate
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            Text(WorkHomeEngine.relativeTimeLabel(from: sortDate, now: context.date))
                .font(.caption)
                .foregroundStyle(palette.muted)
        }
    }
}

private struct WorkHomePressOpacityStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.5 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

// MARK: - Shared inbox projection and synchronization

/// Keep the same rows when pushing the archive, but never carry them across connections.
@MainActor @Observable final class WorkInboxProjectionCache {
    struct Key: Equatable, Sendable {
        let home: WorkProjectionCache.HomeKey
        let revision: UInt64

        @MainActor init(cache: WorkProjectionCache, store: WorkspaceStore) {
            home = cache.homeKey(store)
            revision = WorkInboxStore.shared.revision
        }
    }

    struct Entry: Equatable, Sendable {
        let key: Key
        let value: WorkInboxProjection
        let offlineHosts: [String]
    }

    private(set) var entry: Entry?
    /// Tracks the last prepared key without invalidating SwiftUI when rebuilt content is equivalent.
    @ObservationIgnored private(set) var preparedKey: Key?

    func prepare(_ key: Key, cache: WorkProjectionCache, store: WorkspaceStore) async {
        guard preparedKey != key, key == Key(cache: cache, store: store),
              let topology = await store.topology(for: key.home.workspace.topologyRevision),
              key == Key(cache: cache, store: store) else { return }
        let inbox = WorkInboxStore.shared
        let snapshot = inbox.activeSnapshot(for: store)
        let remote = key.home.isRemote
        let useMonitor = remote && key.home.botRevision != nil
        let botSnapshot: JSONValue = useMonitor ? BotMonitor.shared.snapshot : [:]
        let statuses = useMonitor ? BotMonitor.shared.statuses : [:]
        let bots = remote ? [] : store.bots
        let messages = remote ? [] : store.messages
        let titleOverrides = SessionTitleStore.shared.titlesBySessionID
        let result = await Self.project { [archivedIDs = inbox.archivedSessionIDs,
                                           events = inbox.localArchivedEvents,
                                           archived = inbox.optimisticallyArchivedIDs,
                                           unarchived = inbox.optimisticallyUnarchivedIDs,
                                           titleOverrides] in
            let value = WorkHomeEngine.buildInbox(
                inboxSnapshot: snapshot, topology: topology, isRemote: remote,
                macName: key.home.workspace.macName, botSnapshot: botSnapshot, botStatuses: statuses,
                localBots: bots, localMessages: messages, archivedSessionIDs: archivedIDs,
                localArchivedEvents: events, optimisticallyArchivedIDs: archived,
                optimisticallyUnarchivedIDs: unarchived, titleOverrides: titleOverrides
            )
            return Entry(key: key, value: value, offlineHosts: topology.hosts.filter { !$0.online }.map(\.name))
        }
        guard !Task.isCancelled, key == Key(cache: cache, store: store) else { return }
        preparedKey = key
        if let existing = entry,
           existing.key.home.workspace.connection == key.home.workspace.connection,
           existing.value == result.value,
           existing.offlineHosts == result.offlineHosts {
            return
        }
        entry = result
    }

    @concurrent private static func project(_ build: @Sendable () -> Entry) async -> Entry { build() }
}

@MainActor struct WorkInboxState {
    let key: WorkInboxProjectionCache.Key
    let projection: WorkInboxProjection?
    let offlineHosts: [String]
    let phase: WorkHomePhase
    let issue: String?
    var connection: UUID { key.home.workspace.connection }
    var canShowEmpty: Bool { phase == .empty || phase == .active }

    init(cache: WorkProjectionCache, store: WorkspaceStore) {
        let key = WorkInboxProjectionCache.Key(cache: cache, store: store)
        self.key = key
        let entry = cache.inbox.entry
        let visible = entry?.key.home.workspace.connection == key.home.workspace.connection ? entry : nil
        projection = visible?.value
        offlineHosts = store.isFederated ? [] : visible?.offlineHosts ?? []
        let inbox = WorkInboxStore.shared
        let monitor = BotMonitor.shared
        let needsBots = store.isRemote && !store.isFederated && store.capabilities.contains("mobile:bot-snapshot")
        let botsReady = !needsBots || (monitor.matches(store) && monitor.hasSynced)
        let botError = needsBots && monitor.matches(store) ? monitor.error : nil
        let needsInbox = store.isRemote && store.capabilities.contains("mobile:inbox")
        let inboxReady = store.isFederated || !needsInbox || inbox.isLiveSnapshotReady(for: store)
        let inboxError = needsInbox ? inbox.activeErrorMessage(for: store) : nil
        issue = store.connectionError ?? inboxError.map { "收件箱同步失败 · " + $0 } ?? botError.map { "Bot 同步失败 · " + $0 }
        // Keep an already-loaded Work Inbox stable during same-connection background rebuilds
        // instead of transiently dropping back to `.syncingCache` (which inserts/removes a top notice row and flashes the List).
        let synced = visible != nil && !store.isRestoringCache &&
            (!store.isRemote || store.hasCompletedInitialSync || store.isFederated) && botsReady && inboxReady
        let empty = projection?.inbox.isEmpty != false && projection?.working.isEmpty != false
        phase = WorkHomePhase.resolve(
            loaded: visible != nil, hasContent: !empty || projection?.archived.isEmpty == false || !offlineHosts.isEmpty,
            partial: !offlineHosts.isEmpty, empty: empty, synced: synced, failed: issue != nil,
            disconnected: !store.isRemote && !store.isRestoringCache && store.hosts.isEmpty
        )
    }
}

private struct WorkInboxLoader: ViewModifier {
    let cache: WorkProjectionCache
    let key: WorkInboxProjectionCache.Key
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .refreshable { await refreshWorkInbox(store: store) }
            .task(id: key) { await cache.inbox.prepare(key, cache: cache, store: store) }
            .onChange(of: cache.archiveRevision) { _, _ in WorkInboxStore.shared.reloadLocalArchives() }
            .onChange(of: store.federatedInbox, initial: true) { _, value in
                WorkInboxStore.shared.syncClientIfNeeded(store)
                if let value { WorkInboxStore.shared.ingestFederated(value, store: store) }
            }
            .task(id: "\(key.home.workspace.connection)-\(scenePhase == .active)-\(store.isFederated)") {
                let inbox = WorkInboxStore.shared
                inbox.syncClientIfNeeded(store)
                guard scenePhase == .active, store.isRemote, !store.isFederated else { return }
                while !Task.isCancelled {
                    await inbox.refresh(store: store, silent: inbox.activeSnapshot(for: store) != nil)
                    try? await Task.sleep(for: .seconds(6))
                }
            }
    }
}

@MainActor private func refreshWorkInbox(store: WorkspaceStore) async {
    await store.refreshRemote()
    await BotMonitor.shared.poll(store)
    await WorkInboxStore.shared.refresh(store: store, silent: false)
}

@MainActor private func retryWorkInbox(store: WorkspaceStore, coordinator: NavigationCoordinator) {
    guard store.isRemote else {
        coordinator.openFullSettings(initialRoute: .connection)
        return
    }
    Task { await refreshWorkInbox(store: store) }
}

private struct WorkInboxNotice: View {
    let state: WorkInboxState
    let coordinator: NavigationCoordinator
    let showsConnectionError: Bool
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if let issue = state.issue {
            if showsConnectionError || store.connectionError == nil {
                notice(issue, retry: true)
            }
        } else if state.phase == .disconnected {
            notice(lang.t("Connect a Mac to see your work", zh: "连接 Mac 后即可查看任务"), retry: true)
        } else if state.phase == .connecting || state.phase == .syncingCache {
            notice(state.phase == .connecting ? "正在连接工作区…" : "正在同步，显示上次的内容", retry: false)
        }
        if !state.offlineHosts.isEmpty && store.connectionError == nil {
            notice("离线主机 · " + state.offlineHosts.joined(separator: "、"), retry: true)
        }
    }

    private func notice(_ text: String, retry: Bool) -> some View {
        let layout = typeSize >= .xxLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 10))
        return layout {
            if !retry { ProgressView().controlSize(.small) }
            Text(text)
                .font(.subheadline)
                .foregroundStyle(palette.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if retry {
                Button {
                    retryWorkInbox(store: store, coordinator: coordinator)
                } label: {
                    Text(!store.isRemote ? lang.t("Settings", zh: "连接设置") : lang.t("Retry", zh: "重试"))
                        .controlHitTarget()
                }
                .buttonStyle(.borderless)
                .disabled(store.isRefreshing)
            }
        }
        .listRowInsets(EdgeInsets(top: 10, leading: 22, bottom: 8, trailing: 22))
        .listRowSeparator(.hidden)
        .listRowBackground(palette.background)
        .accessibilityIdentifier(retry ? "workHome.syncIssue" : "workHome.syncing")
    }
}

struct FederationStatusButton: View {
    let coordinator: NavigationCoordinator
    var compact = false
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let total = store.federation.nodes.count
        let count = store.isFederated ? store.federatedClientsByHostID.count :
            store.federation.nodes.count { node in
                guard let uid = node.uplinkHostID else { return false }
                return store.federation.discovery.discoveredHost(for: uid)?.online == true
            }
        Button {
            coordinator.closeDrawer()
            coordinator.openFullSettings(initialRoute: .connection)
        } label: {
            HStack(spacing: 6) {
                EloStatusDot(tone: count > 0 ? .ok : .off, size: 6)
                if store.federation.phoneOffline {
                    Text(lang.t("iPhone offline", zh: "手机离线"))
                } else if !store.isFederated {
                    Text(lang.t("\(count) online", zh: "\(count) 台在线"))
                } else if compact {
                    Text(lang.t("\(count)/\(total) direct", zh: "\(count)/\(total) 直连"))
                } else if store.primaryMacClient != nil {
                    Text(lang.t("Primary Mac offline · \(count) direct", zh: "主力 Mac 离线 · 已直连 \(count) 台在线主机"))
                } else {
                    Text(lang.t("\(count) direct hosts", zh: "已直连 \(count) 台在线主机"))
                }
                if !compact { Image(systemName: "chevron.right").font(.caption2) }
            }
            .font(.caption.weight(.medium))
            .monospacedDigit()
            .foregroundStyle(palette.secondary)
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(palette.fill, in: Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(compact ? "drawer.federation" : "workHome.federation")
    }
}
