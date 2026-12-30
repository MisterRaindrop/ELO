import SwiftUI
import MoshiCore

extension ResolvedSession {
    func detailLine(request: String? = nil, includeHost: Bool = false) -> String {
        var parts: [String] = []
        if includeHost { parts.append(host?.name ?? "主机待确认") }
        if session.cloudProvider != nil, let project { parts.append(session.cloudRepo ?? project.name) }
        else if let worktree { parts.append(worktree.branch.isEmpty ? worktree.name : worktree.branch) }
        else if !originalDirectory.isEmpty { parts.append(SessionNaming.shortPath(originalDirectory)) }

        let live = [request, session.pendingTool, session.programStatusLabel, session.preview, task?.note, task?.title]
            .lazy.compactMap { $0?.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
            .first { !$0.isEmpty && $0 != session.name && $0 != session.displayTitle }
        if let live { parts.append(live) }
        return parts.isEmpty ? (session.kind == .tmux ? "tmux 会话" : "普通终端") : parts.joined(separator: " · ")
    }
}

struct CloudSessionBadge: View {
    let provider: String
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Text(WorkCloudProvider(rawValue: provider)?.label ?? "云端")
            .font(.caption2.weight(.medium))
            .foregroundStyle(palette.secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(palette.fill, in: Capsule())
            .fixedSize()
    }
}

struct SessionListRow: View {
    let item: ResolvedSession
    let subtitle: String
    var onWake: (() -> Void)? = nil
    @Environment(\.moshiPalette) private var palette

    private func statusColor(_ status: SessionListStatus) -> Color {
        switch status {
        case .waiting: palette.need
        case .working: palette.working
        case .completed: palette.ok
        case .idle: .teal
        case .failed: palette.bad
        case .connecting: palette.accent
        case .ready, .offline: palette.secondary
        }
    }

    var body: some View {
        let status = item.status
        let statusColor = statusColor(status)
        let icon = MoshiAgentBrandIcon.spec(for: item.session.agentType ?? item.task?.assistant, palette: palette)
        HStack(spacing: 10) {
            AgentGlyphImage(glyph: icon.glyph, color: icon.color, size: 16).equatable()
                .frame(width: 34, height: 34)
                .background(icon.color.opacity(0.10), in: .rect(cornerRadius: 9))
                .overlay(alignment: .bottomTrailing) {
                    Group {
                        if status == .working || status == .connecting {
                            ProgressView().tint(statusColor).scaleEffect(0.48)
                        } else {
                            Circle().fill(status == .offline ? palette.faint : statusColor)
                                .frame(width: 8, height: 8)
                        }
                    }.frame(width: 13, height: 13).background(palette.background, in: .circle)
                }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                SessionHeading(name: item.session.displayTitle, status: status, tint: statusColor,
                               count: item.session.subagentCount, timestamp: item.session.lastActivityAt,
                               palette: palette).equatable()
                HStack(spacing: 6) {
                    Text(subtitle).font(.caption).foregroundStyle(palette.secondary).lineLimit(1)
                    if let provider = item.session.cloudProvider {
                        CloudSessionBadge(provider: provider)
                    } else if let envState = WorktreeEnvironmentState.resolve(host: item.host, session: item.session) {
                        WorktreeEnvironmentBadge(
                            state: envState,
                            onWake: envState.isHibernated ? onWake : nil
                        )
                    }
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

private struct SessionHeading: View, Equatable {
    let name: String
    let status: SessionListStatus
    let tint: Color
    let count: Int?
    let timestamp: String?
    let palette: Palette

    var body: some View {
        HStack(spacing: 6) {
            Text(name).font(.subheadline.weight(.semibold)).lineLimit(1)
                .foregroundStyle(status == .offline ? palette.secondary : palette.ink)
            Spacer(minLength: 0)
            Text(status.label).font(.caption2.weight(.semibold)).fixedSize()
                .padding(.horizontal, 6).padding(.vertical, 3)
                .foregroundStyle(tint).background(tint.opacity(0.12), in: .capsule)
            if let count, count > 0 {
                Text("+\(count)").font(.caption2.monospacedDigit()).fixedSize()
                    .foregroundStyle(tint).accessibilityLabel("\(count) 个子代理")
            }
            if let timestamp, let date = SessionTimestamp.parse(timestamp) {
                TimelineView(.periodic(from: .now, by: 60)) { clock in
                    Text(SessionTimestamp.relativeTime(date, now: clock.date)).font(.caption2.monospacedDigit()).fixedSize()
                        .foregroundStyle(palette.secondary)
                }
            }
        }
    }
}

enum SessionTimestamp: Sendable {
    private static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let plain = Date.ISO8601FormatStyle()

    static func parse(_ value: String) -> Date? {
        (try? fractional.parse(value)) ?? (try? plain.parse(value))
    }

    static func relativeTime(_ date: Date, now: Date) -> String {
        let minutes = Int(max(0, now.timeIntervalSince(date)) / 60)
        if minutes == 0 { return "刚刚" }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 1440 { return "\(minutes / 60)h" }
        return "\(minutes / 1440)d"
    }
}
