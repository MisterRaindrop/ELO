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
            WorkspaceBackground()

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
            .padding(.top, 12)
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
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.subheadline)
                    .foregroundStyle(palette.ok)
                    .accessibilityHidden(true)
                Text(actionNotice)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(palette.ok)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button {
                    self.actionNotice = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(palette.okBackground, in: shape)
            .overlay(shape.strokeBorder(palette.okDot.opacity(0.28), lineWidth: 0.5))
        }

        if let actionError {
            let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.subheadline)
                    .foregroundStyle(palette.bad)
                    .padding(.top, 1)
                    .accessibilityHidden(true)
                Text(actionError)
                    .font(.footnote)
                    .foregroundStyle(palette.bad)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button {
                    self.actionError = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(palette.badBackground, in: shape)
            .overlay(shape.strokeBorder(palette.bad.opacity(0.28), lineWidth: 0.5))
        }
    }

    // MARK: - 1. Top Status & Quick Action Card

    private func statusAndActionCard(_ status: MobileKnowledgeStatus) -> some View {
        let cardShape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        let pendingTotal = displayPendingCount
        let hasPending = pendingTotal > 0

        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "books.vertical")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .accessibilityHidden(true)
                    Text(lang.t("Knowledge Worker", zh: "知识库服务"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                }

                Spacer(minLength: 8)

                workerHealthBadge(workerRunning: status.workerRunning)
            }

            HStack(spacing: 10) {
                Button {
                    Haptics.select()
                    activeTab = .pending
                } label: {
                    let tileShape = RoundedRectangle(cornerRadius: 14, style: .continuous)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 5) {
                            if hasPending {
                                Circle()
                                    .fill(palette.needDot)
                                    .frame(width: 6, height: 6)
                            }
                            Text(lang.t("Pending Review", zh: "待审核"))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(hasPending ? palette.need : palette.secondary)
                        }
                        Text(lang.t("\(pendingTotal) items", zh: "待审核 \(pendingTotal) 条"))
                            .font(.subheadline.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(hasPending ? palette.need : palette.ink)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(hasPending ? palette.needBackground : palette.fill, in: tileShape)
                    .overlay(tileShape.strokeBorder(hasPending ? palette.needLine : palette.line, lineWidth: 0.5))
                }
                .buttonStyle(.plain)

                Button {
                    Haptics.select()
                    activeTab = .search
                } label: {
                    let tileShape = RoundedRectangle(cornerRadius: 14, style: .continuous)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(lang.t("Stored", zh: "已入库"))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.secondary)
                        Text(lang.t("\(status.entryCount) entries", zh: "已入库 \(status.entryCount) 条"))
                            .font(.subheadline.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(palette.fill, in: tileShape)
                    .overlay(tileShape.strokeBorder(palette.line, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
            }

            if let lastReportAt = status.lastReportAt, !lastReportAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "clock")
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .accessibilityHidden(true)
                    Text(lang.t(
                        "Last summary · \(FeatureDateFormatter.format(lastReportAt, lang: lang))",
                        zh: "上次总结 · \(FeatureDateFormatter.format(lastReportAt, lang: lang))"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                }
            }

            Button {
                Haptics.tap()
                Task { await generateTodayReport() }
            } label: {
                HStack(spacing: 8) {
                    if isGeneratingReport {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.onAccent)
                    } else {
                        Image(systemName: "doc.text")
                            .font(.subheadline.weight(.semibold))
                    }
                    Text(isGeneratingReport
                        ? lang.t("Generating Today's Summary…", zh: "正在生成今日工作总结…")
                        : lang.t("Generate Today's Summary", zh: "生成今日工作总结"))
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(isGeneratingReport || !status.available || !canGenerateReport)
        }
        .padding(16)
        .background(palette.card, in: cardShape)
        .overlay(cardShape.strokeBorder(palette.line, lineWidth: 0.5))
        .shadow(color: palette.shadow, radius: 8, y: 2)
    }

    private func workerHealthBadge(workerRunning: Bool) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(workerRunning ? palette.okDot : palette.faint)
                .frame(width: 7, height: 7)
            Text(workerRunning
                ? lang.t("Running", zh: "运行中")
                : lang.t("Disabled", zh: "未启用"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(workerRunning ? palette.ok : palette.secondary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(workerRunning ? palette.okBackground : palette.fill, in: Capsule())
        .overlay(
            Capsule().strokeBorder(
                workerRunning ? palette.okDot.opacity(0.32) : palette.line,
                lineWidth: 0.5
            )
        )
    }

    private func generatedReportBanner(_ report: MobileKnowledgeReportResult) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let reportTitle = (report.title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? lang.t("Today's Work Summary", zh: "今日工作总结")
        let previewText = (report.summary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: "checkmark.seal.fill")
                    .font(.subheadline)
                    .foregroundStyle(palette.ok)
                    .accessibilityHidden(true)
                Text(reportTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Button {
                    Haptics.tap()
                    showingReportSheet = true
                } label: {
                    Text(lang.t("View", zh: "查看"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.onAccent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(palette.accent, in: Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    latestReport = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }

            if !previewText.isEmpty {
                Text(previewText)
                    .font(.footnote)
                    .foregroundStyle(palette.ink2)
                    .lineLimit(3)
                    .multilineTextAlignment(.leading)
            }

            if let generatedAt = report.generatedAt, !generatedAt.isEmpty {
                Text(FeatureDateFormatter.format(generatedAt, lang: lang))
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
            }
        }
        .padding(14)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        .contentShape(shape)
        .onTapGesture {
            Haptics.tap()
            showingReportSheet = true
        }
    }

    // MARK: - 2. Segmented Tab Switcher

    private var tabSwitcher: some View {
        HStack(spacing: 4) {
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
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.caption.weight(.semibold))
                    Text(lang.t("Search KB", zh: "检索知识库"))
                }
            }
        }
        .padding(3)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func tabButton<Label: View>(
        _ tab: KnowledgeTab,
        @ViewBuilder label: () -> Label
    ) -> some View {
        let selected = activeTab == tab
        return Button {
            guard activeTab != tab else { return }
            Haptics.select()
            withAnimation(.snappy(duration: 0.2)) {
                activeTab = tab
            }
        } label: {
            label()
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .frame(maxWidth: .infinity, minHeight: 36)
                .foregroundStyle(selected ? palette.ink : palette.secondary)
                .background(
                    selected ? palette.card : .clear,
                    in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(selected ? palette.line : .clear, lineWidth: 0.5)
                )
                .shadow(color: selected ? palette.shadow : .clear, radius: 2, y: 1)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }

    // MARK: - Pending Review Tab

    @ViewBuilder
    private var pendingTabContent: some View {
        if pendingEntries.isEmpty {
            let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
            VStack(spacing: 10) {
                Image(systemName: "checkmark.circle")
                    .font(.system(size: 30, weight: .regular))
                    .foregroundStyle(palette.secondary)
                    .accessibilityHidden(true)
                Text(lang.t("All Caught Up", zh: "暂无待审核条目"))
                    .font(.headline)
                    .foregroundStyle(palette.ink)
                Text(lang.t(
                    "New lessons, skills, and rules distilled on your Mac will appear here for quick approval.",
                    zh: "Mac 端新提炼的经验、Skill 与规则草稿会出现在这里，方便随时审核入库。"
                ))
                .font(.footnote)
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 32)
            .padding(.horizontal, 16)
            .background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        } else {
            ForEach(pendingEntries) { entry in
                KnowledgePendingCard(
                    entry: entry,
                    isLoading: openingEntryID == entry.id,
                    onOpen: { Task { await openEntry(entry) } }
                )
            }
        }
    }

    // MARK: - 3. Graceful Unavailable, Not Paired, Loading & Error Views

    private func unavailableView(_ status: MobileKnowledgeStatus) -> some View {
        ScrollView {
            let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
            VStack(alignment: .leading, spacing: 16) {
                VStack(spacing: 10) {
                    Image(systemName: "books.vertical")
                        .font(.system(size: 32, weight: .regular))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 58, height: 58)
                        .background(palette.fill, in: Circle())
                        .accessibilityHidden(true)

                    Text(lang.t("Knowledge Base Unavailable", zh: "知识库暂不可用"))
                        .font(.headline)
                        .foregroundStyle(palette.ink)

                    workerHealthBadge(workerRunning: status.workerRunning)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 4)

                if let reason = status.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
                    let calloutShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(palette.need)
                            .padding(.top, 2)
                            .accessibilityHidden(true)
                        Text(reason)
                            .font(.footnote)
                            .foregroundStyle(palette.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                    }
                    .padding(12)
                    .background(palette.needBackground, in: calloutShape)
                    .overlay(calloutShape.strokeBorder(palette.needLine, lineWidth: 0.5))
                }

                VStack(alignment: .leading, spacing: 10) {
                    Text(lang.t("How to enable on Mac", zh: "如何在 Mac 端开启"))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(palette.ink)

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
                .padding(14)
                .background(palette.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))

                Button {
                    Haptics.tap()
                    Task { await reloadAll() }
                } label: {
                    HStack(spacing: 8) {
                        if isLoading {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.onAccent)
                        }
                        Text(lang.t("Check Again", zh: "重新检测"))
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(isLoading)
            }
            .padding(18)
            .background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
            .shadow(color: palette.shadow, radius: 8, y: 2)
            .padding(.horizontal, 16)
            .padding(.top, 20)
            .padding(.bottom, 28)
        }
        .refreshable {
            await reloadAll()
        }
    }

    private func guidanceStep(index: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(index)
                .font(.caption2.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(palette.ink)
                .frame(width: 20, height: 20)
                .background(palette.card, in: Circle())
                .overlay(Circle().strokeBorder(palette.line, lineWidth: 0.5))
            Text(text)
                .font(.footnote)
                .foregroundStyle(palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
        }
    }

    private var notPairedView: some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        return VStack(spacing: 12) {
            Image(systemName: "books.vertical")
                .font(.system(size: 32, weight: .regular))
                .foregroundStyle(palette.secondary)
                .accessibilityHidden(true)
            Text(lang.t("Pair Your Mac First", zh: "请先配对 Mac"))
                .font(.headline)
                .foregroundStyle(palette.ink)
            Text(lang.t(
                "Knowledge Base review, search, and daily summaries sync directly with the Knowledge plugin on your paired Mac.",
                zh: "知识库审核、检索与每日工作总结直接同步自已配对 Mac 上的知识库插件。"
            ))
            .font(.footnote)
            .foregroundStyle(palette.secondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 30)
        .padding(.horizontal, 20)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        .padding(.horizontal, 16)
    }

    private var loadingView: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
                .tint(palette.secondary)
            Text(lang.t("Loading Knowledge Base from Mac…", zh: "正在从 Mac 读取知识库…"))
                .font(.subheadline)
                .foregroundStyle(palette.secondary)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        .padding(.horizontal, 16)
    }

    private func loadErrorView(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        return VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(palette.need)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(lang.t("Unable to Load Knowledge Base", zh: "无法读取知识库"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Button {
                Haptics.tap()
                Task { await reloadAll() }
            } label: {
                Text(lang.t("Retry", zh: "重试"))
            }
            .buttonStyle(PrimaryCapsuleStyle())
        }
        .padding(18)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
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
