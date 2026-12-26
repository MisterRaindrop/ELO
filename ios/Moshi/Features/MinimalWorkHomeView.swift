import SwiftUI
import MoshiCore

/// Minimalist Work Home screen structured as a compact 3-bucket Inbox:
/// 1. 收件箱 (Inbox): waiting approvals / failed / interrupted / newly completed items (swipe left -> red 归档)
/// 2. 工作中 (Working): currently running Agent & Bot workers
/// 3. 已归档 (Archived): navigation entry pushing to the searchable `WorkArchivedListView` subpage
struct MinimalWorkHomeView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.scenePhase) private var scenePhase

    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }
    private var inboxStore: WorkInboxStore { .shared }

    @State private var selectedAccessItem: MobileInboxItem?

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        let topology = store.topology
        let projection = WorkHomeEngine.buildInbox(
            inboxSnapshot: inboxStore.activeSnapshot(for: store),
            topology: topology,
            isRemote: store.isRemote,
            macName: store.macName,
            botSnapshot: BotMonitor.shared.snapshot,
            localBots: store.snapshot.bots,
            localMessages: store.snapshot.messages,
            archivedSessionIDs: inboxStore.archivedSessionIDs,
            localArchivedEvents: inboxStore.localArchivedEvents,
            optimisticallyArchivedIDs: inboxStore.optimisticallyArchivedIDs,
            optimisticallyUnarchivedIDs: inboxStore.optimisticallyUnarchivedIDs
        )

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
                if let notice = discovery.autoSwitchedNotice {
                    autoSwitchedBanner(notice)
                        .listRowInsets(EdgeInsets(top: 10, leading: 22, bottom: 4, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                }

                if store.isRemote, let connectionError = store.connectionError {
                    connectionWarningBanner(errorText: connectionError)
                        .listRowInsets(EdgeInsets(top: 10, leading: 22, bottom: 8, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                }

                // MARK: Section 1 — 收件箱
                sectionHeader("收件箱 · \(projection.inbox.count)", topPadding: 14)

                if projection.inbox.isEmpty {
                    emptyInboxRow(showNewWorkButton: projection.working.isEmpty)
                        .listRowInsets(EdgeInsets(top: 4, leading: 22, bottom: 8, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                } else {
                    ForEach(Array(projection.inbox.enumerated()), id: \.element.id) { index, item in
                        let isLast = index == projection.inbox.count - 1
                        WorkInboxCompactRow(
                            item: item,
                            dimmed: false,
                            showBottomDivider: !isLast
                        ) {
                            openItem(item, topology: topology)
                        }
                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if item.canArchive {
                                Button {
                                    Haptics.select()
                                    Task { await inboxStore.archive(item, store: store) }
                                } label: {
                                    Label("归档", systemImage: "archivebox")
                                }
                                .tint(palette.bad)
                            }
                        }
                    }
                }

                // MARK: Section 2 — 工作中
                if !projection.working.isEmpty {
                    sectionDividerRow
                    sectionHeader("工作中 · \(projection.working.count)", topPadding: 2)

                    ForEach(Array(projection.working.enumerated()), id: \.element.id) { index, item in
                        let isLast = index == projection.working.count - 1
                        WorkInboxCompactRow(
                            item: item,
                            dimmed: false,
                            showBottomDivider: !isLast
                        ) {
                            openItem(item, topology: topology)
                        }
                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                    }
                }

                // MARK: Section 3 — 已归档入口
                sectionDividerRow
                archivedEntryRow(count: projection.archived.count)
                    .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 24, trailing: 22))
                    .listRowSeparator(.hidden)
                    .listRowBackground(palette.background)
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .scrollIndicators(.hidden)
            .environment(\.defaultMinListRowHeight, 10)
            .background(palette.background)
            .refreshable {
                await store.refreshRemote()
                await BotMonitor.shared.poll(store)
                await inboxStore.refresh(store: store, silent: false)
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onAppear {
            inboxStore.syncClientIfNeeded(store)
        }
        .task(id: "\(store.connectionGeneration)-\(scenePhase == .active)") {
            inboxStore.syncClientIfNeeded(store)
            guard scenePhase == .active, store.isRemote else { return }
            while !Task.isCancelled {
                await inboxStore.refresh(store: store, silent: inboxStore.activeSnapshot(for: store) != nil)
                try? await Task.sleep(for: .seconds(6))
            }
        }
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
                .font(.system(size: 14, weight: .regular))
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
                            .font(.system(size: 13, weight: .medium))
                            .tracking(-0.15)
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 13)
                    .frame(height: 32)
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
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 8)
                EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                    .foregroundStyle(palette.secondary)
            }
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("workHome.archivedEntry")
    }

    // MARK: - Banners

    private func autoSwitchedBanner(_ notice: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 9) {
                EloLineIcon(kind: .branch, size: 14, lineWidth: 1.8)
                    .foregroundStyle(palette.ink)
                    .padding(.top, 2)
                Text(notice)
                    .font(.system(size: 12.5, weight: .regular))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    discovery.dismissAutoSwitchedNotice()
                } label: {
                    EloLineIcon(kind: .close, size: 12, lineWidth: 2.0)
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }

            if let macNode = discovery.catalog?.macNode, !discovery.isNodeActive(macNode, in: store) {
                HStack {
                    Spacer(minLength: 0)
                    Button {
                        Task { _ = await discovery.switchToNode(macNode, store: store, verifyFirst: true) }
                    } label: {
                        HStack(spacing: 4) {
                            if discovery.switchingNodeID == macNode.id {
                                ProgressView().controlSize(.mini)
                            }
                            Text(lang.t("Try Mac", zh: "切回 Mac"))
                                .font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 11)
                        .frame(height: 26)
                        .background(palette.fill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(discovery.switchingNodeID != nil)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.bgSoft, in: shape)
        .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workHome.autoSwitchedBanner")
    }

    private func connectionWarningBanner(errorText: String) -> some View {
        let diagnosis = store.localizedConnectionDiagnosis(in: lang)
        let headline = diagnosis?.cause ?? "与 \(store.macName) 断开连接"
        let detail = diagnosis?.check ?? errorText
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let relayCandidate = !store.isUplink ? discovery.onlineCoreReadyUplinkNodes.first : nil

        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 10) {
                Button {
                    coordinator.openFullSettings(initialRoute: .connection)
                } label: {
                    HStack(alignment: .top, spacing: 9) {
                        EloStatusDot(tone: .waiting, size: 7.5)
                            .padding(.top, 5)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(headline)
                                .font(.system(size: 13, weight: .medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                            Text(detail)
                                .font(.system(size: 11.5, weight: .regular))
                                .foregroundStyle(palette.secondary)
                                .lineLimit(2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button {
                    Task {
                        await store.refreshRemote()
                        await BotMonitor.shared.poll(store)
                        await inboxStore.refresh(store: store, silent: false)
                    }
                } label: {
                    Text(lang.t("Retry", zh: "重试"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 10)
                        .frame(height: 26)
                        .background(palette.fill, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("workHome.connectionRetry")
            }

            if let onlineNode = relayCandidate {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    Button {
                        coordinator.openFullSettings(initialRoute: .connection)
                    } label: {
                        Text(lang.t("Settings", zh: "连接设置"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(palette.secondary)
                            .padding(.horizontal, 10)
                            .frame(height: 26)
                            .background(palette.fill, in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button {
                        Task { _ = await discovery.switchToNode(onlineNode, store: store, verifyFirst: true) }
                    } label: {
                        HStack(spacing: 4) {
                            if discovery.switchingNodeID == onlineNode.id {
                                ProgressView().controlSize(.mini).tint(palette.invertedFg)
                            }
                            Text(lang.t("Relay: \(onlineNode.name)", zh: "经中继直连：\(onlineNode.name)"))
                                .font(.system(size: 12, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(palette.invertedFg)
                        .padding(.horizontal, 11)
                        .frame(height: 26)
                        .background(palette.invertedBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(discovery.switchingNodeID != nil)
                    .accessibilityIdentifier("workHome.connectRelay")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.bgSoft, in: shape)
        .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workHome.connectionBanner")
    }

    // MARK: - Navigation

    private func openItem(_ item: WorkInboxRowItem, topology: WorkspaceTopology) {
        Haptics.select()
        if item.unread {
            Task { await inboxStore.markReadIfNeeded(item, store: store) }
        }
        switch item.target {
        case .session(let id):
            if let resolved = topology.sessionsByID[id] {
                coordinator.openSession(resolved, topology: topology)
            } else {
                coordinator.openSessionDetail(id)
            }
        case .botConversation(let id):
            coordinator.openBotConversation(id)
        case .connectorAccess:
            if let accessItem = item.inboxItem {
                selectedAccessItem = accessItem
            }
        }
    }
}

// MARK: - Level-2 Archived Subpage

/// Searchable Level-2 list of archived & settled Work items pushed from `已归档 · N >`.
struct WorkArchivedListView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var query = ""

    private var inboxStore: WorkInboxStore { .shared }

    var body: some View {
        let topology = store.topology
        let projection = WorkHomeEngine.buildInbox(
            inboxSnapshot: inboxStore.activeSnapshot(for: store),
            topology: topology,
            isRemote: store.isRemote,
            macName: store.macName,
            botSnapshot: BotMonitor.shared.snapshot,
            localBots: store.snapshot.bots,
            localMessages: store.snapshot.messages,
            archivedSessionIDs: inboxStore.archivedSessionIDs,
            localArchivedEvents: inboxStore.localArchivedEvents,
            optimisticallyArchivedIDs: inboxStore.optimisticallyArchivedIDs,
            optimisticallyUnarchivedIDs: inboxStore.optimisticallyUnarchivedIDs
        )
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let rows = needle.isEmpty ? projection.archived : projection.archived.filter { row in
            row.title.lowercased().contains(needle)
                || row.projectLabel.lowercased().contains(needle)
                || row.hostLabel.lowercased().contains(needle)
                || row.statusLabel.lowercased().contains(needle)
        }

        List {
            if rows.isEmpty {
                ContentUnavailableView(
                    needle.isEmpty ? "暂无已归档任务" : "没有匹配的归档任务",
                    systemImage: "archivebox",
                    description: Text(needle.isEmpty ? "在收件箱左滑任意条目并点「归档」，会收进这里。" : "换个名称、项目或主机名试试。")
                )
                .listRowSeparator(.hidden)
                .listRowBackground(palette.background)
            } else {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, item in
                    let isLast = index == rows.count - 1
                    WorkInboxCompactRow(
                        item: item,
                        dimmed: true,
                        showBottomDivider: !isLast
                    ) {
                        openArchivedItem(item, topology: topology)
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
                    .listRowSeparator(.hidden)
                    .listRowBackground(palette.background)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if item.canUnarchive {
                            Button {
                                Haptics.select()
                                Task { await inboxStore.unarchive(item, store: store) }
                            } label: {
                                Label("移回收件箱", systemImage: "tray.and.arrow.up")
                            }
                            .tint(palette.dotRun)
                        }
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
        .refreshable {
            await store.refreshRemote()
            await BotMonitor.shared.poll(store)
            await inboxStore.refresh(store: store, silent: false)
        }
        .onAppear {
            inboxStore.reloadLocalArchives()
        }
    }

    private func openArchivedItem(_ item: WorkInboxRowItem, topology: WorkspaceTopology) {
        Haptics.select()
        switch item.target {
        case .session(let id):
            if let resolved = topology.sessionsByID[id] {
                coordinator.openSession(resolved, topology: topology)
            } else {
                coordinator.openSessionDetail(id)
            }
        case .botConversation(let id):
            coordinator.openBotConversation(id)
        case .connectorAccess:
            break
        }
    }
}

// MARK: - Shared Compact 2-Line Row

private struct WorkInboxCompactRow: View {
    let item: WorkInboxRowItem
    let dimmed: Bool
    let showBottomDivider: Bool
    let onTap: () -> Void

    @Environment(\.moshiPalette) private var palette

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
        VStack(spacing: 0) {
            Button(action: onTap) {
                HStack(alignment: .top, spacing: 12) {
                    EloStatusDot(tone: dotTone, size: 7.5)
                        .padding(.top, 6)

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(item.title)
                                .font(.system(size: 15, weight: dimmed ? .medium : .semibold))
                                .tracking(-0.25)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            Text(item.statusLabel)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(statusColor)
                                .fixedSize()
                        }

                        HStack(alignment: .center, spacing: 8) {
                            Text(item.metaMonoText)
                                .font(EloTypography.monoMeta)
                                .foregroundStyle(palette.muted)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            if !item.timeText.isEmpty {
                                Text(item.timeText)
                                    .font(.system(size: 12, weight: .regular))
                                    .foregroundStyle(palette.muted)
                                    .fixedSize()
                            }
                        }
                    }
                }
                .padding(.vertical, 13)
                .opacity(dimmed ? 0.72 : 1.0)
                .contentShape(Rectangle())
            }
            .buttonStyle(WorkHomePressOpacityStyle())
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("workHome.row.\(item.id)")

            if showBottomDivider {
                Rectangle()
                    .fill(palette.subtleLine)
                    .frame(height: 0.5)
            }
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
