import SwiftUI
import MoshiCore

struct DailyChatListRowV2: View, Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.chat == rhs.chat }

    let chat: DailyChatSummary
    @Environment(\.moshiPalette) private var palette

    private var status: (label: LocalizedStringKey, color: Color)? {
        if chat.hasPendingPrompt || chat.status == "waiting" { return ("等你回复", palette.need) }
        switch chat.status {
        case "working": return ("工作中", palette.working)
        case "error": return ("出错", palette.bad)
        default: return nil
        }
    }

    private var metadata: Text? {
        if let count = chat.promotedTargets?.count, count > 0 { return Text("已转入 \(count)") }
        if chat.permission == "approve-each" { return Text("逐步确认") }
        return nil
    }

    private var updatedDate: Date? {
        (try? Date(chat.updatedAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(chat.updatedAt, strategy: .iso8601))
    }

    var body: some View {
        HStack(spacing: 12) {
            providerBadge
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    if chat.pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(palette.secondary)
                            .accessibilityLabel("已置顶")
                    }
                    Text(chat.title)
                        .font(.body.weight(chat.unread ? .semibold : .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if let status {
                        Text(status.label)
                            .font(.caption2.weight(.semibold))
                            .fixedSize()
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .foregroundStyle(status.color)
                            .background(status.color.opacity(0.12), in: .capsule)
                    }
                    if let updatedDate {
                        TimelineView(.periodic(from: .now, by: 60)) { clock in
                            Text(relativeTime(updatedDate, now: clock.date))
                                .font(.caption.monospacedDigit())
                                .fixedSize()
                                .foregroundStyle(palette.secondary)
                                .accessibilityLabel(Text(updatedDate, format: .relative(presentation: .named)))
                        }
                    }
                }
                HStack(spacing: 6) {
                    Text(chat.shortModelLabel)
                        .font(.subheadline)
                        .lineLimit(1)
                    if let metadata {
                        metadata
                            .font(.caption2)
                            .fixedSize()
                            .padding(.horizontal, 5)
                            .padding(.vertical, 2)
                            .background(palette.fill, in: .capsule)
                    }
                }
                .foregroundStyle(palette.secondary)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .accessibilityValue(chat.unread ? Text("未读") : Text(verbatim: ""))
    }

    private var providerBadge: some View {
        DailyChatProviderBadge(provider: chat.providerKey, size: 18, showContainer: true)
            .overlay(alignment: .bottomTrailing) {
                if let color = chat.unread ? palette.accent : status?.color {
                    Group {
                        if chat.status == "working" {
                            ProgressView()
                                .tint(palette.working)
                                .scaleEffect(0.48)
                        } else {
                            Circle().fill(color).frame(width: 8, height: 8)
                        }
                    }
                    .frame(width: 13, height: 13)
                    .background(palette.background, in: .circle)
                }
            }
            .accessibilityHidden(true)
    }

    private func relativeTime(_ date: Date, now: Date) -> String {
        let minutes = Int(max(0, now.timeIntervalSince(date)) / 60)
        if minutes == 0 { return "刚刚" }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 1440 { return "\(minutes / 60)h" }
        return "\(minutes / 1440)d"
    }
}

struct DailyChatHeaderTitle: View {
    let title: String
    let provider: String
    let subtitle: String
    let onTapModel: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(spacing: 1) {
            Text(title)
                .font(.headline.weight(.bold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            Button(action: onTapModel) {
                HStack(spacing: 4) {
                    DailyChatProviderBadge(provider: provider, size: 10)
                    Text(subtitle)
                        .font(.caption2.weight(.medium))
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8, weight: .semibold))
                }
                .foregroundStyle(palette.secondary)
                .padding(.horizontal, 5)
                .padding(.vertical, 3)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("模型设置")
            .accessibilityValue(Text(subtitle))
        }
    }
}

struct DailyChatUnavailableView: View {
    let isConnected: Bool
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        ContentUnavailableView {
            Label("日常 Chat 暂不可用", systemImage: "bubble.left")
                .foregroundStyle(palette.ink)
        } description: {
            Text(isConnected ? "请更新 Mac 上的 ELO。" : "请先在设置中连接 Mac。")
                .foregroundStyle(palette.secondary)
        }
    }
}
