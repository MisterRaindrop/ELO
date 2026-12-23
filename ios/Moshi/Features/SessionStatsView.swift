import SwiftUI
import MoshiCore

/// Mac-parity Usage Analytics card for iOS (`使用情况分析`):
/// - Time range selector (`今天` / `7 天` / `30 天` / `90 天` / `全部`)
/// - 2×2 KPI overview (`Token 总数`, `预计成本`, `活跃天数`, `缓存读取占比`)
/// - GitHub-style Daily Intensity Green Wall heatmap with tap-to-inspect day detail
/// - Token Mix segmented bar (`新输入` / `缓存写入` / `缓存读取` / `输出` + `推理`)
/// - Per-provider real token/cost summary & recent sessions table (with Token & USD cost)
struct SessionStatsCardView: View {
    let sessions: [TerminalSession]
    var onSelectSession: ((String) -> Void)? = nil
    var showRecentSessionsInline: Bool = false
    var onRecentSessionsChange: (([MobileUsageRecentSession]) -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    @State private var selectedRange: MobileUsageStatsRange = .all
    @State private var report: MobileUsageStatsReport?
    @State private var loading = false
    @State private var error: String?
    @State private var selectedCell: UsageHeatmapGridBuilder.HeatmapCell?
    @State private var showAllRecentSessions = false
    @State private var reloadNonce = 0
    @State private var forceNextReload = false

    private var supportsAnalytics: Bool {
        store.macClient != nil && store.capabilities.contains("mobile:usage-stats")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            headerBar

            if supportsAnalytics {
                rangeSelector

                if let report {
                    overviewGrid(report.overview)
                    dailyHeatmapCard(report)
                    tokenMixCard(report.overview.tokenMix)
                    if !report.providers.isEmpty {
                        providersBreakdownCard(report.providers)
                    }
                    if showRecentSessionsInline, !report.recentSessions.isEmpty {
                        recentSessionsCard(report.recentSessions)
                    }
                } else if loading {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("正在同步 ELO 使用情况分析…")
                            .font(.footnote)
                            .foregroundStyle(palette.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 12)
                } else if let error {
                    VStack(alignment: .leading, spacing: 6) {
                        ErrorText(text: error)
                        Button("重试") {
                            forceNextReload = true
                            reloadNonce += 1
                        }
                        .font(.caption.weight(.semibold))
                    }
                }
            } else {
                fallbackLiveSummary
            }
        }
        .padding(14)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.line, lineWidth: 0.75))
        .task(id: "\(selectedRange.rawValue)-\(supportsAnalytics)-\(store.macClient.map(ObjectIdentifier.init).hashValue)-\(reloadNonce)") {
            guard supportsAnalytics else { return }
            let force = forceNextReload
            forceNextReload = false
            await load(range: selectedRange, force: force)
        }
    }

    // MARK: Header & Range

    private var headerBar: some View {
        HStack(spacing: 8) {
            Label("使用情况分析", systemImage: "chart.bar.xaxis")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)
            Spacer()
            if supportsAnalytics {
                if loading || report?.scanning == true {
                    ProgressView().controlSize(.mini)
                }
                Button {
                    MoshiHaptics.play(.selection)
                    forceNextReload = true
                    reloadNonce += 1
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 26, height: 26)
                        .background(palette.fill, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(loading)
                .accessibilityLabel("刷新使用情况分析")
            } else {
                Text("\(sessions.count) 个活跃会话")
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
            }
        }
    }

    private var rangeSelector: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(MobileUsageStatsRange.allCases) { range in
                    let active = selectedRange == range
                    Button {
                        guard selectedRange != range else { return }
                        MoshiHaptics.play(.selection)
                        selectedRange = range
                        selectedCell = nil
                    } label: {
                        Text(range.title)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(active ? palette.ink : palette.fill, in: Capsule())
                            .foregroundStyle(active ? palette.background : palette.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    // MARK: 2x2 KPI Overview

    private func overviewGrid(_ overview: MobileUsageOverview) -> some View {
        let columns = [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]
        return LazyVGrid(columns: columns, spacing: 8) {
            kpiTile(
                icon: "sparkles",
                title: "Token 总数",
                value: MobileUsageFormatter.tokens(overview.totalTokens)
            )
            kpiTile(
                icon: "dollarsign.circle",
                title: overview.unpriced ? "预计成本 · 仅含已知价格" : "预计成本",
                value: MobileUsageFormatter.cost(overview.estimatedCost)
            )
            kpiTile(
                icon: "calendar",
                title: "活跃天数",
                value: "\(overview.activeDays)"
            )
            kpiTile(
                icon: "bolt.circle",
                title: "缓存读取占比",
                value: MobileUsageFormatter.percent(overview.cacheReadShare)
            )
        }
    }

    private func kpiTile(icon: String, title: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
                Text(value)
                    .font(.headline.monospacedDigit().weight(.bold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            Text(title)
                .font(.caption2)
                .foregroundStyle(palette.secondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 11))
    }

    // MARK: Daily Intensity Green Wall Heatmap

    private func dailyHeatmapCard(_ report: MobileUsageStatsReport) -> some View {
        let weekColumns = UsageHeatmapGridBuilder.buildColumns(from: report.daily, weeks: 16)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("每日强度")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    if let cell = selectedCell {
                        Text("\(MobileUsageFormatter.shortDay(cell.day)) · \(MobileUsageFormatter.tokens(cell.total)) Token")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(Color(hex: 0x22c55e))
                    } else {
                        Text("近 16 周每天使用的 Token")
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                    }
                }
                Spacer()
                if let peakDay = report.overview.peakDay, !peakDay.isEmpty {
                    Text("最多: \(MobileUsageFormatter.shortDay(peakDay))")
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(palette.card, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.6))
                        .foregroundStyle(palette.secondary)
                }
            }

            HStack(alignment: .top, spacing: 6) {
                // Weekday labels column (Mon, Wed, Fri, Sun)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(" ").font(.system(size: 9))
                    ForEach(0..<7, id: \.self) { row in
                        Text(weekdayLabel(row))
                            .font(.system(size: 9))
                            .foregroundStyle(palette.secondary)
                            .frame(height: 11)
                    }
                }
                .frame(width: 14)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 3) {
                        ForEach(weekColumns) { col in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(col.monthLabel ?? " ")
                                    .font(.system(size: 9))
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                                    .frame(height: 11, alignment: .leading)
                                ForEach(col.cells) { cell in
                                    let isSelected = selectedCell?.id == cell.id
                                    RoundedRectangle(cornerRadius: 2.5)
                                        .fill(cell.isPlaceholder ? Color.clear : heatmapColor(level: cell.level))
                                        .frame(width: 11, height: 11)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 2.5)
                                                .strokeBorder(isSelected ? palette.ink : Color.clear, lineWidth: 1)
                                        )
                                        .onTapGesture {
                                            guard !cell.isPlaceholder else { return }
                                            MoshiHaptics.play(.selection)
                                            selectedCell = isSelected ? nil : cell
                                        }
                                }
                            }
                        }
                    }
                }
                .defaultScrollAnchor(.trailing)
            }

            HStack(spacing: 4) {
                if let first = weekColumns.first?.cells.first?.day {
                    Text(MobileUsageFormatter.shortDay(first))
                        .font(.system(size: 10))
                        .foregroundStyle(palette.secondary)
                }
                Spacer()
                Text("较少").font(.system(size: 10)).foregroundStyle(palette.secondary)
                ForEach(0...4, id: \.self) { level in
                    RoundedRectangle(cornerRadius: 2)
                        .fill(heatmapColor(level: level))
                        .frame(width: 9, height: 9)
                }
                Text("更多").font(.system(size: 10)).foregroundStyle(palette.secondary)
            }
        }
        .padding(11)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12))
    }

    private func weekdayLabel(_ index: Int) -> String {
        switch index {
        case 0: "一"
        case 2: "三"
        case 4: "五"
        case 6: "日"
        default: ""
        }
    }

    private func heatmapColor(level: Int) -> Color {
        if palette.dark {
            switch level {
            case 1: return Color(hex: 0x0e4429)
            case 2: return Color(hex: 0x006d32)
            case 3: return Color(hex: 0x26a641)
            case 4: return Color(hex: 0x39d353)
            default: return Color.white.opacity(0.06)
            }
        } else {
            switch level {
            case 1: return Color(hex: 0x9be9a8)
            case 2: return Color(hex: 0x40c463)
            case 3: return Color(hex: 0x30a14e)
            case 4: return Color(hex: 0x216e39)
            default: return Color.black.opacity(0.06)
            }
        }
    }

    // MARK: Token Mix Bar

    private func tokenMixCard(_ mix: MobileUsageTokenMix) -> some View {
        let sum = max(1, mix.input + mix.cacheWrite + mix.cacheRead + mix.output)
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Token 分布")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Spacer()
                if mix.reasoning > 0 {
                    Text("\(MobileUsageFormatter.tokens(mix.reasoning)) 推理")
                        .font(.caption2.monospacedDigit())
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(palette.card, in: Capsule())
                        .foregroundStyle(palette.secondary)
                }
            }

            GeometryReader { geo in
                HStack(spacing: 1) {
                    segment(width: geo.size.width * (mix.input / sum), color: Color(hex: 0x22c55e))
                    segment(width: geo.size.width * (mix.cacheWrite / sum), color: Color(hex: 0xf59e0b))
                    segment(width: geo.size.width * (mix.cacheRead / sum), color: Color(hex: 0x3b82f6))
                    segment(width: geo.size.width * (mix.output / sum), color: Color(hex: 0xa855f7))
                }
                .clipShape(Capsule())
            }
            .frame(height: 8)
            .background(palette.track, in: Capsule())

            let grid = [GridItem(.flexible()), GridItem(.flexible())]
            LazyVGrid(columns: grid, alignment: .leading, spacing: 5) {
                mixLegendRow(color: Color(hex: 0x22c55e), label: "新输入", value: MobileUsageFormatter.tokens(mix.input))
                mixLegendRow(color: Color(hex: 0xf59e0b), label: "缓存写入", value: MobileUsageFormatter.tokens(mix.cacheWrite))
                mixLegendRow(color: Color(hex: 0x3b82f6), label: "缓存读取", value: MobileUsageFormatter.tokens(mix.cacheRead))
                mixLegendRow(color: Color(hex: 0xa855f7), label: "输出", value: MobileUsageFormatter.tokens(mix.output))
            }
        }
        .padding(11)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12))
    }

    @ViewBuilder
    private func segment(width: CGFloat, color: Color) -> some View {
        if width > 0.5 {
            Rectangle().fill(color).frame(width: max(2, width))
        }
    }

    private func mixLegendRow(color: Color, label: String, value: String) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label).font(.caption2).foregroundStyle(palette.secondary)
            Spacer(minLength: 4)
            Text(value).font(.caption2.monospacedDigit().weight(.semibold)).foregroundStyle(palette.ink)
        }
    }

    // MARK: Providers Breakdown

    private func providersBreakdownCard(_ providers: [MobileUsageProviderSummary]) -> some View {
        let activeProviders = providers.filter {
            $0.totalTokens > 0 || $0.sessions > 0 || $0.fiveHourTokens > 0 || $0.weeklyTokens > 0
        }
        let maxTokens = max(1, activeProviders.map(\.totalTokens).max() ?? 1)
        return VStack(alignment: .leading, spacing: 10) {
            Text("供应商统计")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)

            ForEach(activeProviders) { item in
                let brandKey = item.provider == "google" ? "antigravity" : item.provider
                let accentColor = providerBarColor(item.provider)
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 7) {
                        MoshiAgentBrandIcon(agentType: brandKey, size: 15)
                        Text(providerDisplayName(item.provider))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.ink)
                        if let topModel = item.topModel, !topModel.isEmpty {
                            Text(AgentTranscript.shortModelName(topModel))
                                .font(.caption2.monospaced())
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                        }
                        Spacer()
                        Text(MobileUsageFormatter.cost(item.cost))
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .foregroundStyle(palette.ink)
                    }

                    HStack(spacing: 6) {
                        Text("\(MobileUsageFormatter.tokens(item.totalTokens)) Token")
                        Text("· 缓存 \(MobileUsageFormatter.percent(item.cacheHitRate))")
                        Text("· \(item.sessions) 会话 · \(item.activity) 轮")
                    }
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)

                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(palette.track)
                            Capsule()
                                .fill(accentColor)
                                .frame(width: max(6, geo.size.width * min(1, item.totalTokens / maxTokens)))
                        }
                    }
                    .frame(height: 5)

                    if item.fiveHourTokens > 0 || item.weeklyTokens > 0 {
                        HStack(spacing: 8) {
                            if item.fiveHourTokens > 0 {
                                windowPill(
                                    title: "5h",
                                    tokens: item.fiveHourTokens,
                                    cost: item.fiveHourCost
                                )
                            }
                            if item.weeklyTokens > 0 {
                                windowPill(
                                    title: "周",
                                    tokens: item.weeklyTokens,
                                    cost: item.weeklyCost
                                )
                            }
                        }
                    }
                }
                .padding(10)
                .background(palette.fill, in: RoundedRectangle(cornerRadius: 11))
            }
        }
    }

    private func windowPill(title: String, tokens: Double, cost: Double?) -> some View {
        HStack(spacing: 4) {
            Text(title)
                .font(.caption2.weight(.bold))
                .foregroundStyle(palette.ink)
            Text(MobileUsageFormatter.tokens(tokens))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(palette.secondary)
            if let cost {
                Text(MobileUsageFormatter.cost(cost))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(palette.secondary)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(palette.card, in: Capsule())
    }

    // MARK: Recent Sessions Table (Mac Parity)

    private func recentSessionsCard(_ recent: [MobileUsageRecentSession]) -> some View {
        let visible = showAllRecentSessions ? recent : Array(recent.prefix(6))
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("最近会话用量 (\(recent.count))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer()
                if recent.count > 6 {
                    Button(showAllRecentSessions ? "收起" : "展开全部") {
                        withAnimation(.snappy) { showAllRecentSessions.toggle() }
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.link)
                    .buttonStyle(.plain)
                }
            }

            VStack(spacing: 0) {
                ForEach(Array(visible.enumerated()), id: \.element.id) { index, row in
                    if index > 0 {
                        Divider().overlay(palette.line)
                    }
                    let brandKey = row.provider == "google" ? "antigravity" : row.provider
                    HStack(alignment: .center, spacing: 9) {
                        MoshiAgentBrandIcon(agentType: brandKey, size: 15)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(row.directory.isEmpty ? row.id : row.directory)
                                .font(.caption.monospaced().weight(.medium))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            HStack(spacing: 5) {
                                Text(row.lastDate.formatted(.dateTime.month().day().hour().minute()))
                                Text("· \(row.hostLabel)")
                                if let model = row.model, !model.isEmpty {
                                    Text("· \(AgentTranscript.shortModelName(model))")
                                }
                            }
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                        }
                        Spacer(minLength: 6)
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(MobileUsageFormatter.tokens(row.totalTokens))
                                .font(.caption.monospacedDigit().weight(.semibold))
                                .foregroundStyle(palette.ink)
                            Text(MobileUsageFormatter.cost(row.cost))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(palette.secondary)
                        }
                    }
                    .padding(.vertical, 8)
                }
            }
            .padding(.horizontal, 10)
            .background(palette.fill, in: RoundedRectangle(cornerRadius: 11))
        }
    }

    // MARK: Fallback when connected to older Mac without mobile:usage-stats

    private var fallbackLiveSummary: some View {
        let summary = SessionUsageStatsBuilder.build(sessions: sessions)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                kpiTile(icon: "bolt", title: "进行中", value: "\(summary.activeSessions)")
                kpiTile(icon: "hand.raised", title: "待确认", value: "\(summary.waitingApprovalCount)")
            }
            Text("更新 Mac 端 ELO 后，此处将同步显示完整每日绿墙热力图、Token 分布与每个会话的真实 Token/成本明细。")
                .font(.caption)
                .foregroundStyle(palette.secondary)
        }
    }

    // MARK: Helpers

    private func load(range: MobileUsageStatsRange, force: Bool) async {
        guard supportsAnalytics else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            var fetched = try await store.mobileUsageStats(range: range, force: force)
            try Task.checkCancellation()
            report = fetched
            onRecentSessionsChange?(fetched.recentSessions)

            // If Mac Hub is still scanning in the background, poll until scanning settles.
            var remainingPolls = 8
            while fetched.scanning && remainingPolls > 0 && !Task.isCancelled {
                remainingPolls -= 1
                try await Task.sleep(for: .milliseconds(1500))
                try Task.checkCancellation()
                fetched = try await store.mobileUsageStats(range: range, force: false)
                try Task.checkCancellation()
                report = fetched
                onRecentSessionsChange?(fetched.recentSessions)
            }
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled {
                self.error = error.localizedDescription
            }
        }
    }

    private func providerDisplayName(_ raw: String) -> String {
        switch raw.lowercased() {
        case "claude": "Claude"
        case "codex": "Codex"
        case "google", "gemini": "Google"
        default: raw.capitalized
        }
    }

    private func providerBarColor(_ raw: String) -> Color {
        switch raw.lowercased() {
        case "claude": palette.claude
        case "codex": palette.ink.opacity(0.85)
        case "google", "gemini": Color(hex: 0x22c55e)
        default: palette.accent
        }
    }
}
