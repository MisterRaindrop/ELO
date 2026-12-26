import SwiftUI
import UIKit
import MoshiCore

/// Native iOS Knowledge Base lightweight review, search, and daily summary view.
/// Follows ELO iOS's strict monochrome OLED aesthetic (zero blue; semantic color only for status).
struct KnowledgeBaseView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var activeTab: KnowledgeTab = .pending

    @State private var status: MobileKnowledgeStatus?
    @State private var pendingEntries: [MobileKnowledgeEntry] = []
    @State private var hasLoadedPending = false

    @State private var searchQuery = ""
    @State private var includeDrafts = false
    @State private var search = KnowledgeSearchState()

    @State private var isLoading = false
    @State private var isGeneratingReport = false

    @State private var loadError: String?
    @State private var actionNotice: String?
    @State private var actionError: String?

    @State private var reviewingEntryIDs: Set<String> = []
    @State private var selectedEntry: KnowledgeEntryContent?
    @State private var openingEntryID: String?
    @State private var latestReport: MobileKnowledgeReportResult?
    @State private var showingReportSheet = false

    @State private var loadGeneration = 0

    init() {}

    private enum KnowledgeTab: String, CaseIterable, Identifiable, Sendable {
        case pending
        case search

        var id: String { rawValue }
    }

    private var connectionKey: String {
        "\(store.connectionGeneration)-\(store.capabilities.contains("mobile:knowledge-status"))"
    }

    private var canReview: Bool { store.capabilities.contains("mobile:knowledge-review") }
    private var canGenerateReport: Bool { store.capabilities.contains("mobile:knowledge-generate-report") }

    private var displayPendingCount: Int {
        hasLoadedPending ? pendingEntries.count : (status?.pendingCount ?? 0)
    }

    private var trimmedSearchQuery: String {
        searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        ZStack {
            palette.bgSoft
                .ignoresSafeArea()
                .accessibilityHidden(true)

            if !store.isRemote {
                notPairedView
            } else if isLoading && status == nil {
                loadingView
            } else if let loadError, status == nil {
                loadErrorView(loadError)
            } else if let status {
                if !status.available {
                    unavailableView(status)
                } else {
                    mainContentView(status)
                }
            } else {
                loadingView
            }
        }
        .navigationTitle(lang.t("Knowledge Base", zh: "知识库"))
        .navigationBarTitleDisplayMode(.inline)
        .tint(palette.ink)
        .searchable(
            text: $searchQuery,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: lang.t("Search lessons, skills, rules, tags…", zh: "搜索经验、Skill、规则或标签…")
        )
        .onSubmit(of: .search) {
            if activeTab != .search {
                activeTab = .search
            }
            triggerSearch(immediate: true)
        }
        .onChange(of: searchQuery) { _, newValue in
            let cleaned = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty && activeTab != .search {
                activeTab = .search
            }
            triggerSearch(immediate: false)
        }
        .onChange(of: includeDrafts) { _, _ in
            if !trimmedSearchQuery.isEmpty {
                triggerSearch(immediate: true)
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Haptics.tap()
                    Task { await reloadAll() }
                } label: {
                    if isLoading {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(palette.ink)
                    }
                }
                .disabled(!store.isRemote || isLoading)
                .accessibilityLabel(lang.t("Refresh", zh: "刷新"))
            }
        }
        .task(id: connectionKey) {
            status = nil
            pendingEntries = []
            hasLoadedPending = false
            search = KnowledgeSearchState()
            selectedEntry = nil
            latestReport = nil
            showingReportSheet = false
            await reloadAll()
        }
        .task(id: search.request) {
            guard let request = search.request else { return }
            await executeSearch(request)
        }
        .sheet(item: $selectedEntry) { content in
            let entry = content.entry
            KnowledgeEntryDetailSheet(
                content: content,
                isReviewable: canReview && entry.revision != nil && KnowledgeEntryStyle.isPending(entry.status),
                onReview: { approve in
                    try await performReview(entry: entry, approve: approve)
                }
            )
            .environment(\.moshiPalette, palette)
            .environment(\.eloLanguage, lang)
        }
        .sheet(isPresented: $showingReportSheet) {
            if let latestReport {
                KnowledgeReportSheet(report: latestReport)
                    .environment(\.moshiPalette, palette)
                    .environment(\.eloLanguage, lang)
            }
        }
    }

    // MARK: - Main Scroll Content

    private func mainContentView(_ status: MobileKnowledgeStatus) -> some View {
        ScrollView {
            LazyVStack(spacing: 14) {
                feedbackBanners
                statusAndActionCard(status)

                if let latestReport {
                    generatedReportBanner(latestReport)
                }

                tabSwitcher

                switch activeTab {
                case .pending:
                    pendingTabContent
                case .search:
                    KnowledgeSearchTab(search: search, searchQuery: $searchQuery, includeDrafts: $includeDrafts,
                                       onSearch: { triggerSearch(immediate: true) }, onOpen: openEntry)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 28)
        }
        .refreshable {
            await reloadAll()
        }
    }

    // MARK: - Feedback Banners

    @ViewBuilder
    private var feedbackBanners: some View {
        if let actionNotice {
            let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.ok)
                    .accessibilityHidden(true)
                Text(actionNotice)
                    .font(EloTypography.settingsValue.weight(.medium))
                    .foregroundStyle(palette.ok)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button {
                    self.actionNotice = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }
            .padding(.leading, 12)
            .padding(.trailing, 8)
            .padding(.vertical, 7)
            .background(palette.okBackground, in: shape)
            .overlay(shape.strokeBorder(palette.okDot.opacity(0.28), lineWidth: 0.5))
        }

        if let actionError {
            let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.bad)
                    .padding(.top, 5)
                    .accessibilityHidden(true)
                Text(actionError)
                    .font(EloTypography.settingsValue)
                    .lineSpacing(1.5)
                    .foregroundStyle(palette.bad)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, 4)
                Spacer(minLength: 8)
                Button {
                    self.actionError = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }
            .padding(.leading, 12)
            .padding(.trailing, 8)
            .padding(.vertical, 7)
            .background(palette.badBackground, in: shape)
            .overlay(shape.strokeBorder(palette.bad.opacity(0.28), lineWidth: 0.5))
        }
    }

    // MARK: - 1. Top Status & Quick Action Card

    private func statusAndActionCard(_ status: MobileKnowledgeStatus) -> some View {
        let pendingTotal = displayPendingCount
        let hasPending = pendingTotal > 0

        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    EloSettingsLineIcon(kind: .book, size: 17)
                    Text(lang.t("Knowledge Worker", zh: "知识库服务"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                }

                Spacer(minLength: 8)

                workerHealthBadge(workerRunning: status.workerRunning)
            }

            HStack(spacing: 8) {
                Button {
                    Haptics.select()
                    activeTab = .pending
                } label: {
                    statTile(
                        label: lang.t("Pending Review", zh: "待审核"),
                        value: lang.t("\(pendingTotal) items", zh: "待审核 \(pendingTotal) 条"),
                        needsAttention: hasPending
                    )
                }
                .buttonStyle(.plain)

                Button {
                    Haptics.select()
                    activeTab = .search
                } label: {
                    statTile(
                        label: lang.t("Stored", zh: "已入库"),
                        value: lang.t("\(status.entryCount) entries", zh: "已入库 \(status.entryCount) 条"),
                        needsAttention: false
                    )
                }
                .buttonStyle(.plain)
            }

            if let lastReportAt = status.lastReportAt, !lastReportAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(spacing: 5) {
                    Image(systemName: "clock")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(palette.secondary)
                        .accessibilityHidden(true)
                    Text(lang.t(
                        "Last summary · \(FeatureDateFormatter.format(lastReportAt, lang: lang))",
                        zh: "上次总结 · \(FeatureDateFormatter.format(lastReportAt, lang: lang))"
                    ))
                    .font(EloTypography.settingsSubtitle)
                    .monospacedDigit()
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
                }
            }

            Button {
                Haptics.tap()
                Task { await generateTodayReport() }
            } label: {
                HStack(spacing: 7) {
                    if isGeneratingReport {
                        // The capsule turns gray while disabled, so the spinner follows its secondary ink.
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                    } else {
                        Image(systemName: "doc.text")
                            .font(.system(size: 13, weight: .medium))
                    }
                    Text(isGeneratingReport
                        ? lang.t("Generating Today's Summary…", zh: "正在生成今日工作总结…")
                        : lang.t("Generate Today's Summary", zh: "生成今日工作总结"))
                        .font(EloTypography.settingsButton)
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(isGeneratingReport || !status.available || !canGenerateReport)
        }
        .padding(14)
        .knowledgeCardSurface()
    }

    /// A tappable KPI tile inside the status card: muted 11.5pt label over a 15.5pt figure.
    /// Only the label and dot carry the "needs you" color; the figure stays in ink.
    private func statTile(label: String, value: String, needsAttention: Bool) -> some View {
        let tileShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                if needsAttention {
                    Circle()
                        .fill(palette.needDot)
                        .frame(width: 6, height: 6)
                }
                Text(label)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(needsAttention ? palette.need : palette.secondary)
                    .lineLimit(1)
            }
            Text(value)
                .font(EloTypography.settingsTitle)
                .tracking(EloTypography.settingsTitleTracking)
                .monospacedDigit()
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(needsAttention ? palette.needBackground : palette.bgSoft, in: tileShape)
        .overlay(tileShape.strokeBorder(needsAttention ? palette.needLine : palette.subtleLine, lineWidth: 0.5))
    }

    private func workerHealthBadge(workerRunning: Bool) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(workerRunning ? palette.okDot : palette.faint)
                .frame(width: 6, height: 6)
            Text(workerRunning
                ? lang.t("Running", zh: "运行中")
                : lang.t("Disabled", zh: "未启用"))
                .font(EloTypography.settingsBadge)
                .foregroundStyle(workerRunning ? palette.ok : palette.secondary)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(workerRunning ? palette.okBackground : palette.fill, in: Capsule())
    }

    private func generatedReportBanner(_ report: MobileKnowledgeReportResult) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let reportTitle = (report.title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? lang.t("Today's Work Summary", zh: "今日工作总结")
        let previewText = (report.summary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: "checkmark.seal.fill")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(palette.ok)
                    .accessibilityHidden(true)
                Text(reportTitle)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Button {
                    Haptics.tap()
                    showingReportSheet = true
                } label: {
                    Text(lang.t("View", zh: "查看"))
                        .font(KnowledgeTypography.pill)
                        .foregroundStyle(palette.onAccent)
                        .padding(.horizontal, 11)
                        .frame(height: 26)
                        .background(palette.accent, in: Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    latestReport = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }

            if !previewText.isEmpty {
                Text(previewText)
                    .font(EloTypography.settingsBody)
                    .lineSpacing(2.5)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }

            if let generatedAt = report.generatedAt, !generatedAt.isEmpty {
                Text(FeatureDateFormatter.format(generatedAt, lang: lang))
                    .font(EloTypography.settingsSubtitle)
                    .monospacedDigit()
                    .foregroundStyle(palette.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, 14)
        .padding(.trailing, 10)
        .padding(.vertical, 12)
        .knowledgeCardSurface()
        .contentShape(shape)
        .onTapGesture {
            Haptics.tap()
            showingReportSheet = true
        }
    }

    // MARK: - 2. Segmented Tab Switcher

    private var tabSwitcher: some View {
        HStack(spacing: 3) {
            tabButton(.pending) {
                HStack(spacing: 6) {
                    if displayPendingCount > 0 {
                        Circle()
                            .fill(palette.needDot)
                            .frame(width: 6, height: 6)
                    }
                    Text(lang.t("Pending (\(displayPendingCount))", zh: "待审核 (\(displayPendingCount))"))
                        .monospacedDigit()
                }
            }

            tabButton(.search) {
                HStack(spacing: 5) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11, weight: .semibold))
                    Text(lang.t("Search KB", zh: "检索知识库"))
                }
            }
        }
        .padding(3)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .knowledgeCardSurface()
    }

    private func tabButton<Label: View>(
        _ tab: KnowledgeTab,
        @ViewBuilder label: () -> Label
    ) -> some View {
        let selected = activeTab == tab
        let thumbShape = RoundedRectangle(cornerRadius: 8.5, style: .continuous)
        return Button {
            guard activeTab != tab else { return }
            Haptics.select()
            withAnimation(.snappy(duration: 0.2)) {
                activeTab = tab
            }
        } label: {
            label()
                .font(EloTypography.settingsValue.weight(selected ? .semibold : .medium))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .frame(maxWidth: .infinity, minHeight: 32)
                .foregroundStyle(selected ? palette.ink : palette.secondary)
                .background {
                    if selected {
                        thumbShape
                            .fill(palette.settingsCard)
                            .shadow(color: Color.black.opacity(palette.dark ? 0.30 : 0.08), radius: 3, x: 0, y: 1)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }

    // MARK: - Pending Review Tab

    @ViewBuilder
    private var pendingTabContent: some View {
        if pendingEntries.isEmpty {
            VStack(spacing: 6) {
                Image(systemName: "checkmark.circle")
                    .font(.system(size: 22, weight: .regular))
                    .foregroundStyle(palette.muted)
                    .padding(.bottom, 2)
                    .accessibilityHidden(true)
                Text(lang.t("All Caught Up", zh: "暂无待审核条目"))
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                EloSettingsSectionFooter(lang.t(
                    "New lessons, skills, and rules distilled on your Mac will appear here for quick approval.",
                    zh: "Mac 端新提炼的经验、Skill 与规则草稿会出现在这里，方便随时审核入库。"
                ))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 26)
            .padding(.horizontal, 16)
            .knowledgeCardSurface()
        } else {
            LazyVStack(spacing: 0) {
                ForEach(pendingEntries) { entry in
                    KnowledgePendingCard(
                        entry: entry,
                        isLoading: openingEntryID == entry.id,
                        onOpen: { Task { await openEntry(entry) } }
                    )
                    .knowledgeRowDivider(isLast: entry.id == pendingEntries.last?.id)
                }
            }
            .knowledgeCardSurface()
        }
    }

    // MARK: - 3. Graceful Unavailable, Not Paired, Loading & Error Views

    private func unavailableView(_ status: MobileKnowledgeStatus) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(spacing: 8) {
                    EloSettingsLineIcon(kind: .book, size: 22, tint: palette.secondary)
                        .frame(width: 48, height: 48)
                        .background(palette.fill, in: Circle())
                        .padding(.bottom, 2)

                    Text(lang.t("Knowledge Base Unavailable", zh: "知识库暂不可用"))
                        .font(EloTypography.settingsTitle)
                        .tracking(EloTypography.settingsTitleTracking)
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.center)

                    workerHealthBadge(workerRunning: status.workerRunning)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 4)

                if let reason = status.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
                    let calloutShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(palette.need)
                            .padding(.top, 2.5)
                            .accessibilityHidden(true)
                        Text(reason)
                            .font(EloTypography.settingsBody)
                            .lineSpacing(2.5)
                            .foregroundStyle(palette.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(palette.needBackground, in: calloutShape)
                    .overlay(calloutShape.strokeBorder(palette.needLine, lineWidth: 0.5))
                }

                VStack(alignment: .leading, spacing: 10) {
                    EloSettingsSectionHeader(lang.t("How to enable on Mac", zh: "如何在 Mac 端开启"))

                    guidanceStep(
                        index: "1",
                        text: lang.t(
                            "Open ELO on your paired Mac and go to Settings → Plugins.",
                            zh: "在已配对的 Mac 上打开 ELO，进入「设置 → 插件」。"
                        )
                    )
                    guidanceStep(
                        index: "2",
                        text: lang.t(
                            "Enable the Knowledge Base plugin and ensure its worker is running.",
                            zh: "启用「知识库」插件，并确认后台 Worker 状态为运行中。"
                        )
                    )
                    guidanceStep(
                        index: "3",
                        text: lang.t(
                            "Return here and tap Check Again to sync pending reviews and search.",
                            zh: "返回此处点击「重新检测」即可开始审核与检索。"
                        )
                    )
                }
                .padding(12)
                .background(palette.bgSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(palette.subtleLine, lineWidth: 0.5)
                )

                Button {
                    Haptics.tap()
                    Task { await reloadAll() }
                } label: {
                    HStack(spacing: 7) {
                        if isLoading {
                            // The capsule turns gray while disabled, so the spinner follows its secondary ink.
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.secondary)
                        }
                        Text(lang.t("Check Again", zh: "重新检测"))
                            .font(EloTypography.settingsButton)
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(isLoading)
            }
            .padding(16)
            .knowledgeCardSurface()
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 28)
        }
        .refreshable {
            await reloadAll()
        }
    }

    private func guidanceStep(index: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 9) {
            Text(index)
                .font(EloTypography.settingsBadge)
                .monospacedDigit()
                .foregroundStyle(palette.ink)
                .frame(width: 18, height: 18)
                .background(palette.settingsCard, in: Circle())
                .overlay(Circle().strokeBorder(palette.subtleLine, lineWidth: 0.5))
            Text(text)
                .font(EloTypography.settingsBody)
                .lineSpacing(2.5)
                .foregroundStyle(palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
        }
    }

    private var notPairedView: some View {
        VStack(spacing: 8) {
            EloSettingsLineIcon(kind: .book, size: 22, tint: palette.secondary)
                .frame(width: 48, height: 48)
                .background(palette.fill, in: Circle())
                .padding(.bottom, 2)
            Text(lang.t("Pair Your Mac First", zh: "请先配对 Mac"))
                .font(EloTypography.settingsTitle)
                .tracking(EloTypography.settingsTitleTracking)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
            EloSettingsSectionFooter(lang.t(
                "Knowledge Base review, search, and daily summaries sync directly with the Knowledge plugin on your paired Mac.",
                zh: "知识库审核、检索与每日工作总结直接同步自已配对 Mac 上的知识库插件。"
            ))
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .padding(.horizontal, 20)
        .knowledgeCardSurface()
        .padding(.horizontal, 16)
    }

    private var loadingView: some View {
        HStack(spacing: 9) {
            ProgressView()
                .controlSize(.small)
                .tint(palette.secondary)
            Text(lang.t("Loading Knowledge Base from Mac…", zh: "正在从 Mac 读取知识库…"))
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .knowledgeCardSurface()
        .padding(.horizontal, 16)
    }

    private func loadErrorView(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(palette.need)
                    .padding(.top, 1.5)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(lang.t("Unable to Load Knowledge Base", zh: "无法读取知识库"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                    Text(message)
                        .font(EloTypography.settingsValue)
                        .lineSpacing(1.5)
                        .foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Button {
                Haptics.tap()
                Task { await reloadAll() }
            } label: {
                Text(lang.t("Retry", zh: "重试"))
                    .font(EloTypography.settingsButton)
            }
            .buttonStyle(PrimaryCapsuleStyle())
        }
        .padding(16)
        .knowledgeCardSurface()
        .padding(.horizontal, 16)
    }

    // MARK: - Data & Actions

    private func reloadAll() async {
        guard store.isRemote else {
            status = nil
            pendingEntries = []
            hasLoadedPending = false
            search = KnowledgeSearchState()
            loadError = nil
            return
        }

        loadGeneration += 1
        let generation = loadGeneration
        let scope = connectionKey
        isLoading = true
        loadError = nil
        defer {
            if generation == loadGeneration {
                isLoading = false
            }
        }

        do {
            let nextStatus = try await store.fetchMobileKnowledgeStatus()
            guard !Task.isCancelled, scope == connectionKey, generation == loadGeneration else { return }
            status = nextStatus

            if nextStatus.available {
                let nextPending = try await store.fetchMobileKnowledgePending()
                guard !Task.isCancelled, scope == connectionKey, generation == loadGeneration else { return }
                pendingEntries = nextPending
                hasLoadedPending = true

                if !trimmedSearchQuery.isEmpty {
                    triggerSearch(immediate: true)
                }
            } else {
                pendingEntries = []
                hasLoadedPending = false
                search = KnowledgeSearchState()
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == connectionKey, generation == loadGeneration else { return }
            if status == nil {
                loadError = error.localizedDescription
            } else {
                actionError = error.localizedDescription
            }
        }
    }

    private func triggerSearch(immediate: Bool) {
        guard store.isRemote, status?.available == true else { return }
        search.schedule(query: trimmedSearchQuery, drafts: includeDrafts, scope: connectionKey, immediate: immediate)
    }

    private func executeSearch(_ request: KnowledgeSearchState.Request) async {
        do {
            if !request.immediate { try await Task.sleep(for: .milliseconds(280)) }
            guard request.scope == connectionKey, request == search.request else { return }
            let entries = try await store.searchMobileKnowledge(query: request.query, includeDrafts: request.drafts, limit: 25)
            guard !Task.isCancelled, request.scope == connectionKey else { return }
            search.complete(request, entries: entries)
        } catch {
            guard !Task.isCancelled, request.scope == connectionKey else { return }
            search.fail(request, error: error)
        }
    }

    private func openEntry(_ entry: MobileKnowledgeEntry) async {
        guard openingEntryID == nil else { return }
        openingEntryID = entry.id
        actionError = nil
        let scope = connectionKey
        defer { openingEntryID = nil }
        do {
            let detail = try await store.fetchMobileKnowledgeEntry(id: entry.id)
            let content = await KnowledgeEntryContent.prepare(detail)
            guard !Task.isCancelled, scope == connectionKey else { return }
            selectedEntry = content
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            actionError = error.localizedDescription
            Haptics.warning()
        }
    }

    private func performReview(entry: MobileKnowledgeEntry, approve: Bool) async throws {
        let scope = connectionKey
        let queueID = entry.id.hasPrefix("draft:") ? String(entry.id.dropFirst("draft:".count)) : entry.id
        guard canReview, let revision = entry.revision, reviewingEntryIDs.insert(queueID).inserted else {
            throw CancellationError()
        }
        defer { reviewingEntryIDs.remove(queueID) }
        if approve {
            let reason = lang.t("Authenticate to approve this knowledge draft", zh: "验证身份以批准知识库草稿")
            guard await BiometricSecurityManager.shared.authenticateForApproval(reason: reason) else { throw CancellationError() }
        }
        guard !Task.isCancelled, scope == connectionKey else { throw CancellationError() }
        actionError = nil
        actionNotice = nil
        let result = try await store.reviewMobileKnowledge(id: entry.id, approve: approve, expectedRevision: revision)
        guard !Task.isCancelled, scope == connectionKey else { throw CancellationError() }

        guard result.ok else {
            throw NSError(
                domain: "KnowledgeBaseView",
                code: 1,
                userInfo: [
                    NSLocalizedDescriptionKey: lang.t(
                        "Review did not complete on Mac.",
                        zh: "Mac 端未能完成审核操作。"
                    )
                ]
            )
        }

        if approve {
            Haptics.success()
            actionNotice = lang.t(
                "Approved and stored “\(entry.title)”.",
                zh: "已通过入库「\(entry.title)」。"
            )
        } else {
            Haptics.tap()
            actionNotice = lang.t(
                "Rejected “\(entry.title)”.",
                zh: "已驳回「\(entry.title)」。"
            )
        }

        pendingEntries.removeAll { $0.id == queueID }
        search.removeDraft(queueID)
        await reloadAll()
    }

    private func generateTodayReport() async {
        guard canGenerateReport, !isGeneratingReport else { return }
        let scope = connectionKey
        isGeneratingReport = true
        actionError = nil
        actionNotice = nil
        defer { isGeneratingReport = false }

        do {
            let report = try await store.generateMobileKnowledgeReport(range: "1d")
            guard !Task.isCancelled, scope == connectionKey else { return }
            guard report.ok else {
                actionError = lang.t(
                    "Unable to generate today's summary.",
                    zh: "未能生成今日工作总结。"
                )
                Haptics.warning()
                return
            }

            latestReport = report
            Haptics.success()
            showingReportSheet = true

            if let currentStatus = status {
                status = MobileKnowledgeStatus(
                    available: currentStatus.available,
                    pluginEnabled: currentStatus.pluginEnabled,
                    workerRunning: currentStatus.workerRunning,
                    pendingCount: currentStatus.pendingCount,
                    entryCount: currentStatus.entryCount,
                    lastReportAt: report.generatedAt ?? currentStatus.lastReportAt,
                    reason: currentStatus.reason
                )
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            actionError = error.localizedDescription
            Haptics.warning()
        }
    }
}
