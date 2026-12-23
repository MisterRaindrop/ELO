import SwiftUI
import WidgetKit

// MARK: - Shared Timeline Provider

struct MoshiWidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: MoshiWidgetSnapshot?
}

struct MoshiSnapshotProvider: TimelineProvider {
    var showsQuotaCountdowns = false

    func placeholder(in context: Context) -> MoshiWidgetEntry {
        MoshiWidgetEntry(date: .now, snapshot: Self.sampleSnapshot)
    }

    func getSnapshot(in context: Context, completion: @escaping (MoshiWidgetEntry) -> Void) {
        let snapshot = MoshiWidgetStore.load() ?? (context.isPreview ? Self.sampleSnapshot : nil)
        completion(MoshiWidgetEntry(date: .now, snapshot: snapshot))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<MoshiWidgetEntry>) -> Void) {
        let now = Date()
        let snapshot = MoshiWidgetStore.load()
        // Only quota countdowns change between two snapshot publications.
        let advances = showsQuotaCountdowns && snapshot?.quotas.contains { quota in
            (quota.fiveHourResetAt ?? .distantPast) > now || (quota.weeklyResetAt ?? .distantPast) > now
        } == true
        let entries = (0..<(advances ? 4 : 1)).map { step in
            MoshiWidgetEntry(date: now.addingTimeInterval(TimeInterval(step * 900)), snapshot: snapshot)
        }
        let refresh = now.addingTimeInterval(3600)
        completion(Timeline(entries: entries, policy: .after(refresh)))
    }

    private static let sampleSnapshot = MoshiWidgetSnapshot(
        updatedAt: .now,
        macName: "Mac Studio",
        connected: true,
        waitingCount: 1,
        runningCount: 2,
        sessions: [
            MoshiWidgetSessionItem(
                id: "sample-1", name: "moshihub-ios", hostName: "Mac Studio",
                agentType: "claude", status: .waiting, subtitle: "等待确认执行 xcodebuild"
            ),
            MoshiWidgetSessionItem(
                id: "sample-2", name: "core-refactor", hostName: "Mac Studio",
                agentType: "codex", status: .running, subtitle: "正在运行单元测试"
            ),
            MoshiWidgetSessionItem(
                id: "sample-3", name: "docs-sync", hostName: "Linux Dev",
                agentType: "antigravity", status: .done, subtitle: "已完成更新"
            ),
        ],
        quotas: [
            MoshiWidgetQuotaItem(
                provider: .claude, displayName: "Claude", accountLabel: "Team",
                remainingPercent: 81, resetLabel: "3h26m",
                fiveHourUsedPercent: 19, fiveHourResetShort: "3h26m",
                weeklyUsedPercent: 33, weeklyResetShort: "5d8h"
            ),
            MoshiWidgetQuotaItem(
                provider: .codex, displayName: "Codex", accountLabel: "Prolite",
                remainingPercent: 92, resetLabel: "6d3h", canResetCredit: true,
                fiveHourUsedPercent: nil, fiveHourResetShort: nil,
                weeklyUsedPercent: 8, weeklyResetShort: "6d3h", resetCreditsCount: 2
            ),
            MoshiWidgetQuotaItem(
                provider: .gemini, displayName: "Gemini", accountLabel: "Pro",
                remainingPercent: 85, resetLabel: "2h52m",
                fiveHourUsedPercent: 15, fiveHourResetShort: "2h52m",
                weeklyUsedPercent: 53, weeklyResetShort: "1d21h"
            ),
        ]
    )
}

// MARK: - Agent Status Home Widget

struct MoshiAgentStatusWidget: Widget {
    static let kind = "MoshiAgentStatusWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: MoshiSnapshotProvider()) { entry in
            AgentStatusWidgetView(entry: entry)
                .containerBackground(for: .widget) { WidgetSurfaceBackground() }
        }
        .configurationDisplayName("Agent 状态")
        .description("实时查看待确认和运行中的 Agent 会话。")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

private struct AgentStatusWidgetView: View {
    let entry: MoshiWidgetEntry
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var scheme

    private var palette: WidgetPalette { WidgetPalette(dark: scheme == .dark) }

    var body: some View {
        switch family {
        case .accessoryCircular:
            lockCircular(entry.snapshot)
        case .accessoryRectangular:
            lockRectangular(entry.snapshot)
        case .accessoryInline:
            lockInline(entry.snapshot)
        default:
            homeBody
        }
    }

    @ViewBuilder
    private var homeBody: some View {
        if let snapshot = entry.snapshot {
            VStack(alignment: .leading, spacing: family == .systemSmall ? 8 : 7) {
                header(snapshot)
                if snapshot.sessions.isEmpty {
                    Spacer(minLength: 0)
                    Text(snapshot.connected ? "当前没有活跃会话" : "尚未连接 ELO")
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                    Spacer(minLength: 0)
                } else {
                    let limit = family == .systemSmall ? 2 : 3
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(snapshot.sessions.prefix(limit)) { item in
                            sessionRow(item)
                        }
                    }
                    Spacer(minLength: 0)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else {
            emptyState(title: "ELO", subtitle: "打开应用并连接 Mac 端 ELO 以同步状态")
        }
    }

    private func lockCircular(_ snapshot: MoshiWidgetSnapshot?) -> some View {
        let waiting = snapshot?.waitingCount ?? 0
        let running = snapshot?.runningCount ?? 0
        return ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                Image(systemName: waiting > 0 ? "hand.raised.fill" : "terminal")
                    .font(.caption.weight(.bold))
                Text("\(waiting > 0 ? waiting : running)")
                    .font(.headline.monospacedDigit().weight(.bold))
            }
        }
        .widgetURL(lockBoardURL)
    }

    private func lockRectangular(_ snapshot: MoshiWidgetSnapshot?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Image(systemName: "terminal")
                    .font(.caption2.weight(.bold))
                Text("ELO")
                    .font(.caption.weight(.bold))
                Spacer(minLength: 2)
                if let snapshot, snapshot.waitingCount > 0 {
                    Text("\(snapshot.waitingCount) 待确认")
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                }
            }
            if let first = snapshot?.sessions.first {
                Text(first.name)
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
                Text(first.subtitle.isEmpty ? statusText(first.status) : first.subtitle)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            } else {
                Text("无待确认会话")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .widgetURL(lockBoardURL)
    }

    private func lockInline(_ snapshot: MoshiWidgetSnapshot?) -> some View {
        let waiting = snapshot?.waitingCount ?? 0
        let running = snapshot?.runningCount ?? 0
        return Label(
            waiting > 0 ? "ELO · \(waiting) 待确认" : "ELO · \(running) 运行中",
            systemImage: waiting > 0 ? "hand.raised.fill" : "terminal"
        )
        .widgetURL(lockBoardURL)
    }

    private var lockBoardURL: URL? {
        let bundle = Bundle.main.bundleIdentifier ?? ""
        let scheme: String
        if bundle.contains(".dev3") { scheme = "moshi-dev3" }
        else if bundle.contains(".dev2") { scheme = "moshi-dev2" }
        else if bundle.contains(".dev") { scheme = "moshi-dev" }
        else { scheme = "moshi" }
        return URL(string: "\(scheme)://board/waiting")
    }

    private func header(_ snapshot: MoshiWidgetSnapshot) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(snapshot.connected ? palette.ok : palette.faint)
                .frame(width: 7, height: 7)
            Text(snapshot.macName)
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            Spacer(minLength: 4)
            if snapshot.waitingCount > 0 {
                Text("\(snapshot.waitingCount) 待确认")
                    .font(.caption2.weight(.bold))
                    .monospacedDigit()
                    .foregroundStyle(palette.need)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(palette.need.opacity(0.16), in: Capsule())
            } else if snapshot.runningCount > 0 {
                Text("\(snapshot.runningCount) 运行中")
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(palette.secondary)
            }
        }
    }

    @ViewBuilder
    private func sessionRow(_ item: MoshiWidgetSessionItem) -> some View {
        let rowContent = HStack(spacing: 7) {
            Circle()
                .fill(statusColor(item.status))
                .frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    Text(item.name)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if family == .systemMedium, let badge = agentShortTag(item.agentType) {
                        Text(badge)
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(palette.secondary)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(palette.fill, in: .rect(cornerRadius: 4))
                    }
                }
                if !item.subtitle.isEmpty {
                    Text(item.subtitle)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if family == .systemMedium {
                Text(statusText(item.status))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(statusColor(item.status))
            }
        }
        if let url = item.deepLinkURL {
            Link(destination: url) { rowContent }
        } else {
            rowContent
        }
    }

    private func statusColor(_ status: MoshiWidgetSessionItem.Status) -> Color {
        switch status {
        case .waiting: palette.need
        case .running: palette.ink
        case .idle: .teal
        case .done: palette.ok
        case .failed: palette.bad
        case .offline: palette.faint
        }
    }

    private func statusText(_ status: MoshiWidgetSessionItem.Status) -> String {
        switch status {
        case .waiting: "待确认"
        case .running: "运行中"
        case .idle: "空闲"
        case .done: "已完成"
        case .failed: "失败"
        case .offline: "离线"
        }
    }

    private func agentShortTag(_ raw: String?) -> String? {
        switch (raw ?? "").lowercased() {
        case "claude", "claude-code": "Claude"
        case "codex", "openai": "Codex"
        case "gemini": "Gemini"
        case "antigravity", "agy": "AGY"
        case "opencode": "OpenCode"
        default: nil
        }
    }

    private func emptyState(title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.headline).foregroundStyle(palette.ink)
            Text(subtitle).font(.caption).foregroundStyle(palette.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

// MARK: - Subscription Quota Home Widget

struct MoshiQuotaWidget: Widget {
    static let kind = "MoshiQuotaWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: MoshiSnapshotProvider(showsQuotaCountdowns: true)) { entry in
            QuotaWidgetView(entry: entry)
                .containerBackground(for: .widget) { WidgetSurfaceBackground() }
        }
        .configurationDisplayName("用量与额度")
        .description("随时查看 Claude、Codex 和 Gemini 的 5 小时与每周已用额度。")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

private struct QuotaWidgetView: View {
    let entry: MoshiWidgetEntry
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var scheme

    private var palette: WidgetPalette { WidgetPalette(dark: scheme == .dark) }

    var body: some View {
        let quotas = entry.snapshot?.quotas ?? []
        VStack(alignment: .leading, spacing: family == .systemSmall ? 7 : 8) {
            HStack(spacing: 5) {
                Image(systemName: "gauge.medium")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Text("额度已用")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let updated = entry.snapshot?.updatedAt {
                    Text(updated.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .fixedSize()
                }
            }

            if quotas.isEmpty {
                Spacer(minLength: 0)
                Text("打开「用量与账号」同步实时额度")
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 0)
            } else {
                VStack(alignment: .leading, spacing: family == .systemSmall ? 7 : 9) {
                    ForEach(quotas.prefix(3), id: \.provider) { quota in
                        if family == .systemSmall {
                            smallQuotaRow(quota)
                        } else {
                            mediumQuotaRow(quota)
                        }
                    }
                }
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(usageURL)
    }

    private func smallQuotaRow(_ quota: MoshiWidgetQuotaItem) -> some View {
        let primaryUsed = quota.primaryUsedPercent
        let barColor = usedColor(primaryUsed)
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                providerIcon(quota.provider, size: 12)
                Text(shortProviderName(quota.provider))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 2)
                Text(smallWindowSummary(quota))
                    .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(primaryUsed == nil ? palette.secondary : barColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            usedBar(percent: primaryUsed, color: barColor, height: 4.5)
        }
    }

    private func mediumQuotaRow(_ quota: MoshiWidgetQuotaItem) -> some View {
        let has5h = quota.fiveHourUsedPercent != nil
        let hasWeekly = quota.weeklyUsedPercent != nil
        return HStack(alignment: .center, spacing: 8) {
            HStack(spacing: 6) {
                providerIcon(quota.provider, size: 14)
                Text(shortProviderName(quota.provider))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
            }
            .frame(width: 68, alignment: .leading)

            if has5h && hasWeekly {
                HStack(spacing: 8) {
                    windowColumn(label: "5h", used: quota.fiveHourUsedPercent, reset: quota.fiveHourResetDisplay(at: entry.date))
                    windowColumn(label: "周", used: quota.weeklyUsedPercent, reset: quota.weeklyResetDisplay(at: entry.date))
                }
            } else if hasWeekly {
                windowColumn(
                    label: "周",
                    used: quota.weeklyUsedPercent,
                    reset: quota.weeklyResetDisplay(at: entry.date),
                    badge: quota.resetCreditsCount.flatMap { $0 > 0 ? "重置\($0)次" : nil }
                )
            } else if has5h {
                windowColumn(label: "5h", used: quota.fiveHourUsedPercent, reset: quota.fiveHourResetDisplay(at: entry.date))
            } else {
                windowColumn(label: "额度", used: quota.primaryUsedPercent, reset: nil)
            }
        }
    }

    private func windowColumn(label: String, used: Int?, reset: String?, badge: String? = nil) -> some View {
        let color = usedColor(used)
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 3) {
                Text(label)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                if let reset, !reset.isEmpty {
                    Text(reset)
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
                if let badge {
                    Text(badge)
                        .font(.system(size: 9, weight: .medium))
                        .foregroundStyle(palette.ok)
                        .lineLimit(1)
                }
                Spacer(minLength: 2)
                Text(used.map { "\($0)%" } ?? "--")
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(used == nil ? palette.secondary : color)
                    .lineLimit(1)
                    .fixedSize()
            }
            usedBar(percent: used, color: color, height: 4.5)
        }
        .frame(maxWidth: .infinity)
    }

    private func usedBar(percent: Int?, color: Color, height: CGFloat) -> some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(palette.fill)
                if let percent {
                    Capsule()
                        .fill(color)
                        .frame(width: max(percent > 0 ? 4 : 0, geo.size.width * CGFloat(min(100, max(0, percent))) / 100))
                }
            }
        }
        .frame(height: height)
    }

    private func smallWindowSummary(_ quota: MoshiWidgetQuotaItem) -> String {
        switch (quota.fiveHourUsedPercent, quota.weeklyUsedPercent) {
        case let (h?, w?):
            return "5h \(h)% · 周 \(w)%"
        case let (h?, nil):
            return "5h \(h)%"
        case let (nil, w?):
            return "周 \(w)%"
        case (nil, nil):
            return quota.primaryUsedPercent.map { "\($0)%" } ?? "--"
        }
    }

    private func shortProviderName(_ provider: MoshiWidgetQuotaItem.Provider) -> String {
        switch provider {
        case .claude: "Claude"
        case .codex: "Codex"
        case .gemini: "Gemini"
        }
    }

    private func providerIcon(_ provider: MoshiWidgetQuotaItem.Provider, size: CGFloat) -> some View {
        let assetName: String = switch provider {
        case .claude: "agent-claude"
        case .codex: "agent-codex"
        case .gemini: "agent-gemini"
        }
        return Image(assetName)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .foregroundStyle(providerAccent(provider))
            .frame(width: size, height: size)
    }

    private func providerAccent(_ provider: MoshiWidgetQuotaItem.Provider) -> Color {
        switch provider {
        case .claude: Color(red: 0.851, green: 0.467, blue: 0.341)
        case .codex: palette.ink
        case .gemini: Color(red: 0.169, green: 0.498, blue: 1.0)
        }
    }

    private func usedColor(_ used: Int?) -> Color {
        guard let used else { return palette.faint }
        if used >= 85 { return palette.bad }
        if used >= 70 { return palette.need }
        return palette.ok
    }

    private var usageURL: URL? {
        let bundle = Bundle.main.bundleIdentifier ?? ""
        let scheme: String
        if bundle.contains(".dev3") { scheme = "moshi-dev3" }
        else if bundle.contains(".dev2") { scheme = "moshi-dev2" }
        else if bundle.contains(".dev") { scheme = "moshi-dev" }
        else { scheme = "moshi" }
        return URL(string: "\(scheme)://usage")
    }
}

// MARK: - Shared Widget Chrome

private struct WidgetSurfaceBackground: View {
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        scheme == .dark ? Color.black : Color.white
    }
}

private struct WidgetPalette {
    let dark: Bool
    var ink: Color { dark ? .white : Color(red: 0.04, green: 0.04, blue: 0.05) }
    var secondary: Color { dark ? Color(white: 0.62) : Color(white: 0.45) }
    var faint: Color { dark ? Color(white: 0.35) : Color(white: 0.75) }
    var fill: Color { dark ? Color(white: 0.14) : Color(white: 0.93) }
    var need: Color { dark ? Color(red: 1, green: 0.624, blue: 0.039) : Color(red: 0.753, green: 0.353, blue: 0) }
    var ok: Color { dark ? Color(red: 0.188, green: 0.820, blue: 0.345) : Color(red: 0.141, green: 0.541, blue: 0.239) }
    var bad: Color { dark ? Color(red: 1, green: 0.271, blue: 0.227) : Color(red: 1, green: 0.231, blue: 0.188) }
}
