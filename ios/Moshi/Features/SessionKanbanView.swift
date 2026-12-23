import SwiftUI
import MoshiCore

struct SessionKanbanView: View {
    let sessions: [ResolvedSession]
    let topology: WorkspaceTopology
    let singleHost: Bool
    @Binding var selectedColumn: SessionBoardColumn
    let onSelect: (ResolvedSession) -> Void

    @Environment(\.moshiPalette) private var palette

    init(
        sessions: [ResolvedSession],
        topology: WorkspaceTopology,
        singleHost: Bool,
        selectedColumn: Binding<SessionBoardColumn>,
        onSelect: @escaping (ResolvedSession) -> Void
    ) {
        self.sessions = sessions
        self.topology = topology
        self.singleHost = singleHost
        _selectedColumn = selectedColumn
        self.onSelect = onSelect
    }

    var body: some View {
        let sessionsByColumn = Dictionary(grouping: sessions, by: \.column)
        let columns = SessionBoardColumn.allCases.filter { ($0 != .unavailable && $0 != .failed) || sessionsByColumn[$0] != nil }
        let activeColumn: SessionBoardColumn = columns.contains(selectedColumn) ? selectedColumn : .waiting
        let visibleSessions = sessionsByColumn[activeColumn, default: []]

        VStack(alignment: .leading, spacing: 10) {
            ScrollViewReader { proxy in
                ScrollView(.horizontal) {
                    HStack(spacing: 6) {
                        ForEach(columns) { column in
                            columnPill(column, count: sessionsByColumn[column, default: []].count, selected: column == activeColumn)
                                .id(column)
                        }
                    }
                    .padding(.vertical, 2)
                }
                .scrollIndicators(.hidden)
                .onChange(of: activeColumn, initial: true) { _, column in
                    proxy.scrollTo(column, anchor: .center)
                }
            }
            if visibleSessions.isEmpty {
                emptyColumn(activeColumn)
            } else {
                LazyVStack(spacing: 10) {
                    ForEach(visibleSessions) { item in
                        sessionCard(item)
                    }
                }
            }
        }
        .foregroundStyle(palette.ink)
        .onChange(of: columns, initial: true) { _, available in
            if !available.contains(selectedColumn) {
                selectedColumn = .waiting
            }
        }
    }

    private func columnPill(_ column: SessionBoardColumn, count: Int, selected: Bool) -> some View {
        Button {
            selectedColumn = column
        } label: {
            Text(column.statusLabel)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(selected ? palette.onAccent : palette.ink2)
                .fixedSize()
                .padding(.horizontal, 12)
                .padding(.vertical, 5)
                .frame(minHeight: 32)
                .background(selected ? palette.accent : palette.fill, in: Capsule())
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(column.statusLabel)
        .accessibilityValue("\(count) 条会话")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func sessionCard(_ item: ResolvedSession) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)

        return Button {
            onSelect(item)
        } label: {
            VStack(alignment: .leading, spacing: 7) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(item.session.name)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    statusPill(for: item)
                }
                Text(location(for: item))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(2)
                Text(item.summaryText)
                    .font(.footnote)
                    .foregroundStyle(palette.ink2)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                footer(for: item)
            }
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 1))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
    }

    private func location(for item: ResolvedSession) -> String {
        guard singleHost else { return item.locationLabel }
        guard let worktree = item.worktree else { return "未关联工作区" }
        let projectName = topology.projectsByID[worktree.projectID]?.name ?? worktree.projectName
        return "\(projectName) / \(worktree.name)"
    }

    private func statusPill(for item: ResolvedSession) -> some View {
        let title = item.column == .unavailable ? (item.linkIssue?.title ?? item.column.statusLabel) : item.column.statusLabel
        let foreground: Color = switch item.column {
        case .waiting: palette.need
        case .running: palette.ink2
        case .done: palette.ok
        case .failed: palette.bad
        case .paused, .unavailable: palette.secondary
        }
        return HStack(spacing: 5) {
            SessionStatusMark(column: item.column, width: 12)
            Text(title)
                .font(.footnote.weight(.medium))
                .foregroundStyle(foreground)
        }
        .fixedSize()
    }

    private func footer(for item: ResolvedSession) -> some View {
        let opensTerminal = item.isOpenable && item.worktree != nil

        return HStack(spacing: 8) {
            if let worktree = item.worktree {
                Text(worktree.branch)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(palette.ink2)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(palette.fill, in: .rect(cornerRadius: 5))
            }
            Spacer(minLength: 0)
            Text(opensTerminal ? "进入终端" : "查看归属")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(palette.secondary)
                .fixedSize()
        }
    }

    private func emptyColumn(_ column: SessionBoardColumn) -> some View {
        Text("没有「\(column.statusLabel)」的会话")
            .font(.footnote)
            .foregroundStyle(palette.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 12)
    }
}
