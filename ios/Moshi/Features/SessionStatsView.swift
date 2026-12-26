import SwiftUI
import MoshiCore

/// The two figures the shared Settings scale has no token for. Everything else on the Usage
/// page and its analytics block uses `EloTypography.settings*` directly.
enum UsageFonts {
    /// Hero figure of a row (quota %, provider cost): 13.5pt Semibold, tabular digits.
    static let figure = Font.system(size: 13.5, weight: .semibold).monospacedDigit()
    /// Working directory / session id line: 12pt Medium Mono, optically level with 13pt text.
    static let path = Font.system(size: 12, weight: .medium, design: .monospaced)
}

/// Mac-parity Usage Analytics card for iOS (`使用情况分析`):
/// - Time range selector (`今天` / `7 天` / `30 天` / `90 天` / `全部`)
/// - 2×2 KPI overview (`Token 总数`, `预计成本`, `活跃天数`, `缓存读取占比`)
/// - GitHub-style Daily Intensity Green Wall heatmap with tap-to-inspect day detail
/// - Token Mix segmented bar (`新输入` / `缓存写入` / `缓存读取` / `输出` + `推理`)
/// - Per-provider real token/cost summary & recent sessions table (with Token & USD cost)
///
/// The view draws its content flush. The Settings list row that hosts it supplies the card
/// surface (`palette.settingsCard`) and insets, so the block shares the shape, colour and
/// margins of the account sections below it.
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

    /// Height of the month-label row above the heatmap; the weekday column reserves the same.
    private static let heatmapAxisRowHeight: CGFloat = 12

    private var supportsAnalytics: Bool {
        store.macClient != nil && store.capabilities.contains("mobile:usage-stats")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            headerBar

            if supportsAnalytics {
                rangeSelector

                if let report {
                    VStack(alignment: .leading, spacing: 8) {
                        overviewGrid(report.overview)
                        dailyHeatmapCard(report)
                        tokenMixCard(report.overview.tokenMix)
                    }
                    if !report.providers.isEmpty {
                        providersBreakdownCard(report.providers)
                    }
                    if showRecentSessionsInline, !report.recentSessions.isEmpty {
                        recentSessionsCard(report.recentSessions)
                    }
                } else if loading {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("正在同步 ELO 使用情况分析…")
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 10)
                } else if let error {
                    VStack(alignment: .leading, spacing: 8) {
                        ErrorText(text: error)
                        Button {
                            forceNextReload = true
                            reloadNonce += 1
                        } label: {
                            Text("重试")
                                .font(EloTypography.settingsSubtitle.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(palette.fill, in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            } else {
                fallbackLiveSummary
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: "\(selectedRange.rawValue)-\(supportsAnalytics)-\(store.macClient.map(ObjectIdentifier.init).hashValue)-\(reloadNonce)") {
            guard supportsAnalytics else { return }
            let force = forceNextReload
            forceNextReload = false
            await load(range: selectedRange, force: force)
        }
    }

    // MARK: Shared Surfaces & Headings

    /// Inner tile of the analytics block: soft fill on the card surface, continuous corners.
    private func tile<Content: View>(vertical: CGFloat = 11, @ViewBuilder _ content: () -> Content) -> some View {
        content()
            .padding(.horizontal, 11)
            .padding(.vertical, vertical)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    /// Paper chip resting on a tile: card-coloured capsule with a hairline edge.
    private func chip<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(palette.settingsCard, in: Capsule())
            .overlay(Capsule().strokeBorder(palette.subtleLine, lineWidth: 0.5))
    }

    /// Title of a tile, matching the row titles used across Settings.
    private func tileTitle(_ title: String) -> some View {
        Text(title)
            .font(EloTypography.settingsRow)
            .tracking(EloTypography.settingsRowTracking)
            .foregroundStyle(palette.ink)
    }

    /// Header above a group of tiles, matching the list section headers below the card.
    private func groupHeader(_ title: String) -> some View {
        Text(title)
            .font(EloTypography.settingsSectionHeader)
            .tracking(EloTypography.settingsSectionHeaderTracking)
            .foregroundStyle(palette.secondary)
            .accessibilityAddTraits(.isHeader)
    }

    // MARK: Header & Range

    private var headerBar: some View {
        HStack(spacing: 8) {
            Label("使用情况分析", systemImage: "chart.bar.xaxis")
                .font(EloTypography.settingsTitle)
                .tracking(EloTypography.settingsTitleTracking)
                .foregroundStyle(palette.ink)
            Spacer(minLength: 8)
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
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 26, height: 26)
                        .background(palette.fill, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(loading)
                .accessibilityLabel("刷新使用情况分析")
            } else {
                Text("\(sessions.count) 个活跃会话")
                    .font(EloTypography.settingsSubtitle.monospacedDigit())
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
                            .font(EloTypography.settingsSubtitle.weight(.medium).monospacedDigit())
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(active ? palette.ink : palette.fill, in: Capsule())
                            .foregroundStyle(active ? palette.background : palette.secondary)
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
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

    /// Caption (icon + label) over the figure, so figures share one leading edge across tiles
    /// and the small icon pairs with small text instead of the 18pt number.
    private func kpiTile(icon: String, title: String, value: String) -> some View {
        tile(vertical: 10) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 4) {
                    Image(systemName: icon)
                        .frame(width: 13)
                    Text(title)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
                .font(EloTypography.settingsBadge)
                .foregroundStyle(palette.secondary)
                Text(value)
                    .font(EloTypography.settingsMetric)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: Daily Intensity Green Wall Heatmap

    private func dailyHeatmapCard(_ report: MobileUsageStatsReport) -> some View {
        let weekColumns = UsageHeatmapGridBuilder.buildColumns(from: report.daily, weeks: 16)
        let lastColumnID = weekColumns.last?.id
        // The first column is always labelled, even on the last week of a month. Drop that
        // label when the next column starts a new month so the two never collide.
        let crowdedColumnID = weekColumns.dropFirst().first?.monthLabel == nil ? nil : weekColumns.first?.id
        return tile {
            VStack(alignment: .leading, spacing: 9) {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 2) {
                        tileTitle("每日强度")
                        if let cell = selectedCell {
                            Text("\(MobileUsageFormatter.shortDay(cell.day)) · \(MobileUsageFormatter.tokens(cell.total)) Token")
                                .font(EloTypography.settingsSubtitle.monospacedDigit())
                                .foregroundStyle(Color(hex: 0x22c55e))
                        } else {
                            Text("近 16 周每天使用的 Token")
                                .font(EloTypography.settingsSubtitle.monospacedDigit())
                                .foregroundStyle(palette.secondary)
                        }
                    }
                    Spacer(minLength: 8)
                    if let peakDay = report.overview.peakDay, !peakDay.isEmpty {
                        chip {
                            Text("最多: \(MobileUsageFormatter.shortDay(peakDay))")
                                .font(EloTypography.settingsBadge.monospacedDigit())
                                .foregroundStyle(palette.secondary)
                        }
                    }
                }

                HStack(alignment: .top, spacing: 6) {
                    // Weekday labels column (Mon, Wed, Fri, Sun)
                    VStack(alignment: .trailing, spacing: 3) {
                        Color.clear.frame(height: Self.heatmapAxisRowHeight)
                        ForEach(0..<7, id: \.self) { row in
                            Text(weekdayLabel(row))
                                .font(EloTypography.settingsBadge)
                                .foregroundStyle(palette.secondary)
                                .frame(height: 11)
                        }
                    }
                    .frame(width: 14)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: 3) {
                            ForEach(weekColumns) { col in
                                VStack(alignment: .leading, spacing: 3) {
                                    // The label floats over its neighbours instead of widening
                                    // the column, which keeps every week on the same 14pt pitch.
                                    Text((col.id == crowdedColumnID ? nil : col.monthLabel) ?? " ")
                                        .font(EloTypography.settingsBadge)
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(1)
                                        .fixedSize()
                                        .frame(width: 11, height: Self.heatmapAxisRowHeight,
                                               alignment: col.id == lastColumnID ? .trailing : .leading)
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
                    // Open on the latest weeks when the wall overflows; when it fits, keep it
                    // next to its weekday labels rather than drifting to the far edge.
                    .defaultScrollAnchor(.trailing, for: .initialOffset)
                    .defaultScrollAnchor(.trailing, for: .sizeChanges)
                    .defaultScrollAnchor(.leading, for: .alignment)
                }

                HStack(spacing: 4) {
                    if let first = weekColumns.first?.cells.first?.day {
                        Text(MobileUsageFormatter.shortDay(first))
                            .font(EloTypography.settingsBadge.monospacedDigit())
                            .foregroundStyle(palette.secondary)
                    }
                    Spacer()
                    Text("较少")
                        .font(EloTypography.settingsBadge)
                        .foregroundStyle(palette.secondary)
                    ForEach(0...4, id: \.self) { level in
                        RoundedRectangle(cornerRadius: 2)
                            .fill(heatmapColor(level: level))
                            .frame(width: 9, height: 9)
                    }
                    Text("更多")
                        .font(EloTypography.settingsBadge)
                        .foregroundStyle(palette.secondary)
                }
            }
        }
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
        return tile {
            VStack(alignment: .leading, spacing: 9) {
                HStack(alignment: .firstTextBaseline) {
                    tileTitle("Token 分布")
                    Spacer(minLength: 8)
                    if mix.reasoning > 0 {
                        chip {
                            Text("\(MobileUsageFormatter.tokens(mix.reasoning)) 推理")
                                .font(EloTypography.settingsBadge.monospacedDigit())
                                .foregroundStyle(palette.secondary)
                        }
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

                let grid = [GridItem(.flexible(), spacing: 14), GridItem(.flexible())]
                LazyVGrid(columns: grid, alignment: .leading, spacing: 6) {
                    mixLegendRow(color: Color(hex: 0x22c55e), label: "新输入", value: MobileUsageFormatter.tokens(mix.input))
                    mixLegendRow(color: Color(hex: 0xf59e0b), label: "缓存写入", value: MobileUsageFormatter.tokens(mix.cacheWrite))
                    mixLegendRow(color: Color(hex: 0x3b82f6), label: "缓存读取", value: MobileUsageFormatter.tokens(mix.cacheRead))
                    mixLegendRow(color: Color(hex: 0xa855f7), label: "输出", value: MobileUsageFormatter.tokens(mix.output))
                }
            }
        }
    }

    @ViewBuilder
    private func segment(width: CGFloat, color: Color) -> some View {
        if width > 0.5 {
            Rectangle().fill(color).frame(width: max(2, width))
        }
    }

    /// Label and value share a baseline; the swatch centres on the label line.
    private func mixLegendRow(color: Color, label: String, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            HStack(spacing: 5) {
                Circle().fill(color).frame(width: 6, height: 6)
                Text(label)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Text(value)
                .font(EloTypography.settingsValue.monospacedDigit())
                .foregroundStyle(palette.ink)
                .lineLimit(1)
        }
    }

    // MARK: Providers Breakdown

    @ViewBuilder
    private func providersBreakdownCard(_ providers: [MobileUsageProviderSummary]) -> some View {
        let activeProviders = providers.filter {
            $0.totalTokens > 0 || $0.sessions > 0 || $0.fiveHourTokens > 0 || $0.weeklyTokens > 0
        }
        // A range with no activity would otherwise leave the header with nothing under it.
        if !activeProviders.isEmpty {
            let maxTokens = max(1, activeProviders.map(\.totalTokens).max() ?? 1)
            VStack(alignment: .leading, spacing: 8) {
                groupHeader("供应商统计")
                ForEach(activeProviders) { item in
                    providerTile(item, maxTokens: maxTokens)
                }
            }
            .padding(.top, 2)
        }
    }

    private func providerTile(_ item: MobileUsageProviderSummary, maxTokens: Double) -> some View {
        let brandKey = item.provider == "google" ? "antigravity" : item.provider
        let accentColor = providerBarColor(item.provider)
        return tile {
            VStack(alignment: .leading, spacing: 7) {
                // Name, model and cost sit on one baseline; the brand mark centres on the name.
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    HStack(spacing: 7) {
                        MoshiAgentBrandIcon(agentType: brandKey, size: 15)
                        Text(providerDisplayName(item.provider))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                    }
                    if let topModel = item.topModel, !topModel.isEmpty {
                        Text(AgentTranscript.shortModelName(topModel))
                            .font(EloTypography.settingsMono)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    Text(MobileUsageFormatter.cost(item.cost))
                        .font(UsageFonts.figure)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .layoutPriority(1)
                }

                Text("\(MobileUsageFormatter.tokens(item.totalTokens)) Token · 缓存 \(MobileUsageFormatter.percent(item.cacheHitRate)) · \(item.sessions) 会话 · \(item.activity) 轮")
                    .font(EloTypography.settingsSubtitle.monospacedDigit())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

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
                    HStack(spacing: 6) {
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
        }
    }

    private func windowPill(title: String, tokens: Double, cost: Double?) -> some View {
        chip {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(title)
                    .font(EloTypography.settingsBadge.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Text(MobileUsageFormatter.tokens(tokens))
                    .font(EloTypography.settingsBadge.monospacedDigit())
                    .foregroundStyle(palette.secondary)
                if let cost {
                    Text(MobileUsageFormatter.cost(cost))
                        .font(EloTypography.settingsBadge.monospacedDigit())
                        .foregroundStyle(palette.secondary)
                }
            }
            .lineLimit(1)
        }
    }

    // MARK: Recent Sessions Table (Mac Parity)

    private func recentSessionsCard(_ recent: [MobileUsageRecentSession]) -> some View {
        let visible = showAllRecentSessions ? recent : Array(recent.prefix(6))
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                groupHeader("最近会话用量 (\(recent.count))")
                    .monospacedDigit()
                Spacer(minLength: 8)
                if recent.count > 6 {
                    Button(showAllRecentSessions ? "收起" : "展开全部") {
                        withAnimation(.snappy) { showAllRecentSessions.toggle() }
                    }
                    .font(EloTypography.settingsSectionHeader)
                    .foregroundStyle(palette.link)
                    .buttonStyle(.plain)
                }
            }

            tile(vertical: 0) {
                VStack(spacing: 0) {
                    ForEach(Array(visible.enumerated()), id: \.element.id) { index, row in
                        if index > 0 {
                            Divider().overlay(palette.line)
                        }
                        UsageRecentSessionRow(row: row, iconSize: 15)
                            .padding(.vertical, 9)
                    }
                }
            }
        }
        .padding(.top, 2)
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
                .font(EloTypography.settingsSubtitle)
                .foregroundStyle(palette.secondary)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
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

/// One recent-session usage line, shared by the Usage page list and the inline analytics table.
/// Each line pairs a label with its figure on one baseline: directory with tokens, context
/// with cost.
struct UsageRecentSessionRow: View {
    let row: MobileUsageRecentSession
    var iconSize: CGFloat = 16
    @Environment(\.moshiPalette) private var palette

    /// Date, host and model as one string, so a narrow row trims the tail instead of
    /// squeezing every part.
    private var context: String {
        var parts = [row.lastDate.formatted(.dateTime.month().day().hour().minute()), row.hostLabel]
        if let model = row.model, !model.isEmpty {
            parts.append(AgentTranscript.shortModelName(model))
        }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            MoshiAgentBrandIcon(agentType: row.provider == "google" ? "antigravity" : row.provider, size: iconSize)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(row.directory.isEmpty ? row.id : row.directory)
                        .font(UsageFonts.path)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                    Text(MobileUsageFormatter.tokens(row.totalTokens))
                        .font(EloTypography.settingsValue.monospacedDigit().weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .layoutPriority(1)
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(context)
                        .font(EloTypography.settingsSubtitle.monospacedDigit())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    Text(MobileUsageFormatter.cost(row.cost))
                        .font(EloTypography.settingsSubtitle.monospacedDigit())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .layoutPriority(1)
                }
            }
        }
    }
}
