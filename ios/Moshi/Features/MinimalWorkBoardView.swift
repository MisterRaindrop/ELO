import SwiftUI
import MoshiCore

struct WorkBoardProjection: Sendable {
    let columns: [SessionBoardColumn]
    let sessionsByColumn: [SessionBoardColumn: [ResolvedSession]]

    init(sessions: [ResolvedSession], archivedIDs: Set<String>) {
        var grouped: [SessionBoardColumn: [ResolvedSession]] = [:]
        for item in sessions where !archivedIDs.contains(item.id) {
            grouped[item.column, default: []].append(item)
        }
        sessionsByColumn = grouped
        let optional: [SessionBoardColumn] = [.failed, .unavailable]
        columns = [.waiting, .running, .paused, .done] + optional.filter { grouped[$0] != nil }
    }
}

/// Selecting a column only looks up a prepared array.
struct MinimalWorkBoardView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    @Environment(WorkProjectionCache.self) private var cache
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var largeText: Bool { typeSize >= .xxLarge }

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        let key = cache.workspaceKey(store)
        let board = cache.board?.key.connection == key.connection ? cache.board?.value : nil
        let columns = board?.columns ?? []
        let sessionsByColumn = board?.sessionsByColumn ?? [:]
        let activeColumn: SessionBoardColumn = columns.contains(coordinator.boardColumn)
            ? coordinator.boardColumn
            : .waiting
        let visibleSessions = sessionsByColumn[activeColumn, default: []]

        VStack(spacing: 0) {
            EloTopNavBar(showBorder: true) {
                EloNavIconButton(
                    icon: .menu,
                    size: 19,
                    lineWidth: 1.9,
                    accessibilityLabel: "打开侧边栏",
                    accessibilityIdentifier: "workBoard.menu"
                ) {
                    coordinator.openDrawer()
                }
            } center: {
                EloNavTitle(title: "看板")
            } trailing: {
                EloNavIconButton(
                    icon: .plus,
                    size: 18,
                    lineWidth: 2.0,
                    accessibilityLabel: "新建 Work",
                    accessibilityIdentifier: "workBoard.newWork"
                ) {
                    coordinator.openNewWork()
                }
            }

            columnPillsBar(
                columns: columns,
                sessionsByColumn: sessionsByColumn,
                activeColumn: activeColumn
            )

            ScrollView(.vertical) {
                if store.isFederated, !store.workTasks.isEmpty {
                    FederatedTasksView(coordinator: coordinator).padding(.horizontal, 18)
                }
                if board == nil {
                    ProgressView().padding()
                } else if visibleSessions.isEmpty {
                    emptyColumnState(activeColumn)
                } else {
                    LazyVStack(spacing: 10) {
                        ForEach(visibleSessions) { item in
                            boardCard(item, connection: key.connection)
                        }
                    }
                    .padding(.horizontal, 18)
                    .padding(.top, 6)
                    .padding(.bottom, 28)
                }
            }
            .scrollIndicators(.hidden)
            .refreshable {
                await store.refreshRemote()
                cache.updateArchive(SessionArchiveStore.archivedIDs())
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task(id: key) { await cache.prepareBoard(key, store: store) }
        .onChange(of: columns, initial: true) { _, available in
            if !available.isEmpty, !available.contains(coordinator.boardColumn) {
                coordinator.boardColumn = .waiting
            }
        }
    }

    // MARK: - Column Pills

    private func columnPillsBar(
        columns: [SessionBoardColumn],
        sessionsByColumn: [SessionBoardColumn: [ResolvedSession]],
        activeColumn: SessionBoardColumn
    ) -> some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(columns) { column in
                        let count = sessionsByColumn[column, default: []].count
                        let selected = column == activeColumn
                        columnPill(column, count: count, selected: selected)
                            .id(column)
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 10)
                .padding(.bottom, 8)
            }
            .scrollIndicators(.hidden)
            .onChange(of: activeColumn, initial: true) { _, column in
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                    proxy.scrollTo(column, anchor: .center)
                }
            }
        }
    }

    private func columnPill(_ column: SessionBoardColumn, count: Int, selected: Bool) -> some View {
        Button {
            Haptics.select()
            coordinator.boardColumn = column
        } label: {
            HStack(spacing: 5) {
                Text(column.statusLabel)
                    .font(.footnote.weight(.semibold))
                    .tracking(-0.1)
                Text("\(count)")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .opacity(0.72)
            }
            .foregroundStyle(selected ? palette.invertedFg : palette.secondary)
            .fixedSize()
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(selected ? palette.invertedBg : palette.fill, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(column.statusLabel)
        .accessibilityValue("\(count) 条会话")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("workBoard.pill.\(column.rawValue)")
    }

    // MARK: - Board Cards

    private func boardCard(_ item: ResolvedSession, connection: UUID) -> some View {
        let opensTerminal = item.isOpenable && item.worktree != nil && item.column != .failed
        let layout = largeText ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        return Button {
            coordinator.openProjectedSession(item.id, hostID: item.session.hostID, connection: connection, store: store)
        } label: {
            VStack(alignment: .leading, spacing: 7) {
                layout {
                    Text(SessionTitleStore.shared.resolvedTitle(for: item.session))
                        .font(.subheadline.weight(.semibold))
                        .tracking(-0.2)
                        .foregroundStyle(palette.ink)
                        .lineLimit(largeText ? nil : 2)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    statusBadge(for: item)
                }

                Text(item.locationLabel)
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(largeText ? nil : 1)

                Text(item.summaryText)
                    .font(.footnote)
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(3)
                    .lineLimit(largeText ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)

                layout {
                    if let branch = branchLabel(for: item) {
                        Text(branch)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(largeText ? nil : 1)
                            .truncationMode(.middle)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(
                                palette.fill,
                                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                            )
                    }

                    if !largeText { Spacer(minLength: 4) }

                    HStack(spacing: 2) {
                        Text(opensTerminal ? "进入终端" : "查看归属")
                            .font(.caption.weight(.semibold))
                        EloLineIcon(kind: .chevronRight, size: 11, lineWidth: 2.1)
                    }
                    .foregroundStyle(palette.secondary)
                    .fixedSize()
                }
                .padding(.top, 2)
            }
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(BoardCardButtonStyle(cardFill: palette.settingsCard, pressedFill: palette.bgSoft, border: palette.subtleLine))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("workBoard.card.\(item.id)")
    }

    private func statusBadge(for item: ResolvedSession) -> some View {
        let title = item.column == .unavailable
            ? (item.linkIssue?.title ?? item.column.statusLabel)
            : item.column.statusLabel

        return HStack(spacing: 5) {
            EloStatusDot(column: item.column, size: 7)
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(statusColor(for: item.column))
        }
        .fixedSize()
    }

    private func statusColor(for column: SessionBoardColumn) -> Color {
        switch column {
        case .waiting: palette.dotWait
        case .running: palette.dotRun
        case .done: palette.dotOk
        case .failed: palette.bad
        case .paused, .unavailable: palette.secondary
        }
    }

    private func branchLabel(for item: ResolvedSession) -> String? {
        guard let worktree = item.worktree else { return nil }
        let trimmedBranch = worktree.branch.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedBranch.isEmpty { return trimmedBranch }
        let trimmedName = worktree.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmedName.isEmpty ? nil : trimmedName
    }

    private func emptyColumnState(_ column: SessionBoardColumn) -> some View {
        Text("没有「\(column.statusLabel)」的会话")
            .font(.footnote)
            .foregroundStyle(palette.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 24)
            .padding(.vertical, 28)
    }
}

private struct BoardCardButtonStyle: ButtonStyle {
    let cardFill: Color
    let pressedFill: Color
    let border: Color

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        configuration.label
            .background(configuration.isPressed ? pressedFill : cardFill, in: shape)
            .overlay(shape.strokeBorder(border, lineWidth: 0.8))
            .contentShape(shape)
            .scaleEffect(configuration.isPressed ? 0.99 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// Keep projected and cached cards reachable even when their host has no live sessions.
struct FederatedTasksView: View {
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var selected: WorkTask?

    var body: some View {
        DisclosureGroup(lang.t("Board tasks · \(store.workTasks.count)", zh: "看板任务 · \(store.workTasks.count)")) {
            ForEach(store.workTasks) { task in
                let host = store.hostForTask(task)
                let stage = store.stages.first { $0.id == task.stageID }?.title ?? task.stageID
                Button {
                    if let session = store.session(task.sessionID), host?.online == true {
                        coordinator.openProjectedSession(session.id, hostID: session.hostID,
                            connection: store.connectionGeneration, store: store)
                    } else { selected = task }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(task.title).lineLimit(2).foregroundStyle(palette.ink)
                        Text([stage, host?.name, host?.online == false ? lang.t("Offline", zh: "离线") : nil]
                            .compactMap { $0 }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(palette.muted)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 5)
                }
                .buttonStyle(.plain)
            }
        }
        .font(.subheadline.weight(.medium))
        .padding(.vertical, 8)
        .sheet(item: $selected) { task in NavigationStack { TaskInfoView(taskID: task.id) } }
    }
}
