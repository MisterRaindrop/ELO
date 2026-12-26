import SwiftUI
import MoshiCore

/// Full-screen minimalist Session Kanban Board faithfully aligned with `SessionKanbanView.swift`
/// and the finalized dual-world visual spec.
struct MinimalWorkBoardView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    @State private var archivedIDs: Set<String> = SessionArchiveStore.archivedIDs()

    private static let columnDisplayOrder: [SessionBoardColumn] = [
        .waiting,
        .running,
        .paused,
        .done,
        .failed,
        .unavailable,
    ]

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        let topology = store.topology
        let sessions = topology.sessions.filter { !archivedIDs.contains($0.id) }
        let sessionsByColumn = Dictionary(grouping: sessions, by: \.column)
        let columns = Self.columnDisplayOrder.filter { column in
            switch column {
            case .waiting, .running, .paused, .done:
                true
            case .failed, .unavailable:
                !(sessionsByColumn[column] ?? []).isEmpty
            }
        }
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
                if visibleSessions.isEmpty {
                    emptyColumnState(activeColumn)
                } else {
                    LazyVStack(spacing: 10) {
                        ForEach(visibleSessions) { item in
                            boardCard(item, topology: topology)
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
                archivedIDs = SessionArchiveStore.archivedIDs()
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onAppear {
            archivedIDs = SessionArchiveStore.archivedIDs()
        }
        .onChange(of: columns, initial: true) { _, available in
            if !available.contains(coordinator.boardColumn) {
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
                withAnimation(.easeOut(duration: 0.18)) {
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
                    .font(.system(size: 12.5, weight: .semibold))
                    .tracking(-0.1)
                Text("\(count)")
                    .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                    .opacity(0.72)
            }
            .foregroundStyle(selected ? palette.invertedFg : palette.secondary)
            .fixedSize()
            .padding(.horizontal, 12)
            .frame(height: 31)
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

    private func boardCard(_ item: ResolvedSession, topology: WorkspaceTopology) -> some View {
        let opensTerminal = item.isOpenable && item.worktree != nil

        return Button {
            coordinator.openSession(item, topology: topology)
        } label: {
            VStack(alignment: .leading, spacing: 7) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(item.session.name)
                        .font(.system(size: 14.5, weight: .semibold))
                        .tracking(-0.2)
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    statusBadge(for: item)
                }

                Text(item.locationLabel)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)

                Text(item.summaryText)
                    .font(.system(size: 12.5, weight: .regular))
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(3)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 8) {
                    if let branch = branchLabel(for: item) {
                        Text(branch)
                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(
                                palette.fill,
                                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                            )
                    }

                    Spacer(minLength: 4)

                    HStack(spacing: 2) {
                        Text(opensTerminal ? "进入终端" : "查看归属")
                            .font(.system(size: 11.5, weight: .semibold))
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
                .font(.system(size: 12, weight: .medium))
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
            .font(.system(size: 13, weight: .regular))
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
