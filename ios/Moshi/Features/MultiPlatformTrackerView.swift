import SwiftUI
import MoshiCore

/// Native iOS multi-platform Issue / PR / MR tracker supporting GitHub, GitLab, Linear, and Jira
/// with 1-tap dedicated Worktree + Agent thread launch.
struct MultiPlatformTrackerView: View {
    let hostID: String?
    let repoPath: String?
    let initialProvider: TrackerProvider?
    let onOpenThread: ((String, String?) -> Void)?

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var sourceGeneration = 0
    @State private var sourceByProvider: [TrackerProvider: TrackerSourceStatus] = [:]
    @State private var sourcesResponse: TrackerSourcesResponse?
    @State private var selectedProvider: TrackerProvider
    @State private var hasResolvedInitialProvider = false

    @State private var kindFilter: KindFilter = .all
    @State private var stateFilter: TrackerStateFilter = .open
    @State private var searchQuery = ""
    @State private var activeServerQuery = ""

    @State private var searchIndex: TrackerSearchIndex?
    @State private var matches: [TrackerItem] = []
    @State private var loadingSources = false
    @State private var loadingItems = false
    @State private var sourcesError: String?
    @State private var itemsError: String?
    @State private var loadGeneration = 0

    @State private var selectedItem: TrackerItem?

    init(
        hostID: String? = nil,
        repoPath: String? = nil,
        initialProvider: TrackerProvider? = nil,
        onOpenThread: ((String, String?) -> Void)? = nil
    ) {
        self.hostID = hostID
        self.repoPath = repoPath
        self.initialProvider = initialProvider
        self.onOpenThread = onOpenThread
        _selectedProvider = State(initialValue: initialProvider ?? .github)
    }

    private enum KindFilter: String, CaseIterable, Identifiable, Sendable {
        case all
        case issue
        case pullOrMergeRequest

        var id: String { rawValue }

        func title(in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .all: lang.t("All", zh: "全部")
            case .issue: "Issue"
            case .pullOrMergeRequest: "PR · MR"
            }
        }

        func apiValue(for provider: TrackerProvider) -> TrackerItemFilter {
            switch self {
            case .all:
                return .all
            case .issue:
                return .issue
            case .pullOrMergeRequest:
                switch provider {
                case .github: return .pr
                case .gitlab: return .mr
                case .linear, .jira: return .issue
                }
            }
        }
    }

    private var supportsPullOrMergeRequests: Bool {
        selectedProvider == .github || selectedProvider == .gitlab
    }

    private var visibleKindFilters: [KindFilter] {
        supportsPullOrMergeRequests ? KindFilter.allCases : [.all, .issue]
    }

    private var activeSource: TrackerSourceStatus? {
        sourceByProvider[selectedProvider]
    }

    private var isSelectedProviderUnconfigured: Bool {
        if let activeSource {
            return !activeSource.configured
        }
        return false
    }

    private struct SourceScope: Equatable {
        let connection: UUID
        let host: String?
        let repo: String?
        let remote: Bool
    }

    private var scope: SourceScope {
        SourceScope(connection: store.connectionGeneration, host: hostID, repo: repoPath, remote: store.isRemote)
    }

    private var localFilter: TrackerSearchIndex.Filter {
        .init(index: searchIndex?.id, query: searchQuery.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private var trimmedRepoDisplay: String? {
        guard let repoPath else { return nil }
        let clean = repoPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        return (clean as NSString).lastPathComponent
    }

    var body: some View {
        ZStack {
            WorkspaceBackground()

            if !store.isRemote {
                notConnectedView
            } else {
                contentList
            }
        }
        .navigationTitle(lang.t("Issue Tracker", zh: "议题与评审"))
        .navigationBarTitleDisplayMode(.inline)
        .tint(palette.ink)
        .searchable(
            text: $searchQuery,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: lang.t("Search title, ID, author, label", zh: "搜索标题、编号、作者或标签")
        )
        .onSubmit(of: .search) {
            let submitted = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
            activeServerQuery = submitted
            Task { await loadItems(queryOverride: submitted) }
        }
        .onChange(of: searchQuery) { _, newValue in
            if newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !activeServerQuery.isEmpty {
                activeServerQuery = ""
                Task { await loadItems(queryOverride: "") }
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Haptics.tap()
                    Task { await reloadAll() }
                } label: {
                    if loadingSources || loadingItems {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(palette.ink)
                    }
                }
                .disabled(loadingSources || loadingItems || !store.isRemote)
                .accessibilityLabel(lang.t("Refresh", zh: "刷新"))
            }
        }
        .task(id: scope) {
            sourceGeneration &+= 1
            loadingSources = false
            sourcesResponse = nil
            sourceByProvider = [:]
            selectedItem = nil
            hasResolvedInitialProvider = false
            clearItems()
            await reloadAll()
        }
        .task(id: localFilter) {
            let filter = localFilter
            guard let searchIndex, searchIndex.needsFilter(filter.query) else { return }
            let result = await searchIndex.matching(filter.query)
            guard !Task.isCancelled, filter == localFilter else { return }
            matches = result
        }
        .sheet(item: $selectedItem) { item in
            TrackerItemDetailSheet(
                item: item,
                initialHostID: hostID,
                initialRepoPath: repoPath,
                onOpenThread: onOpenThread
            )
            .tint(palette.ink)
        }
    }

    private var notConnectedView: some View {
        VStack(spacing: 14) {
            Image(systemName: "tray.full")
                .font(.system(size: 32, weight: .light))
                .foregroundStyle(palette.secondary)
            Text(lang.t("Not Connected to Mac", zh: "尚未连接 Mac"))
                .font(.headline)
                .foregroundStyle(palette.ink)
            Text(lang.t(
                "Connect to your paired Mac to browse GitHub, GitLab, Linear, and Jira issues and launch Agent threads.",
                zh: "连接已配对的 Mac 后，即可跨平台查看 GitHub、GitLab、Linear 与 Jira 事项并一键拉起 Agent 线程。"
            ))
            .font(.subheadline)
            .foregroundStyle(palette.secondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 28)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var contentList: some View {
        let allItems = searchIndex?.items ?? []
        let filteredItems = searchIndex?.needsFilter(localFilter.query) == true ? matches : allItems
        return List {
            Section {
                VStack(alignment: .leading, spacing: 10) {
                    platformBar
                    filterBar
                    if let sourceBanner = activeSourceBannerText {
                        HStack(spacing: 6) {
                            Image(systemName: "link")
                                .font(.caption2)
                                .foregroundStyle(palette.secondary)
                            Text(sourceBanner)
                                .font(.caption)
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 4)
                            if !allItems.isEmpty {
                                Text("\(filteredItems.count)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                    }
                }
                .padding(.vertical, 4)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                .listRowBackground(palette.background)
                .listRowSeparator(.hidden)
            }

            if let sourcesError {
                Section {
                    errorBanner(sourcesError) {
                        Task { await reloadAll() }
                    }
                    .listRowBackground(palette.background)
                    .listRowSeparator(.hidden)
                }
            }

            if isSelectedProviderUnconfigured, let activeSource {
                Section {
                    unconfiguredCard(for: activeSource)
                        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 12, trailing: 16))
                        .listRowBackground(palette.background)
                        .listRowSeparator(.hidden)
                }
            } else if loadingSources && sourcesResponse == nil {
                Section {
                    loadingRow(lang.t("Detecting tracker sources…", zh: "正在检测可用平台…"))
                        .listRowBackground(palette.background)
                        .listRowSeparator(.hidden)
                }
            } else if loadingItems && allItems.isEmpty {
                Section {
                    loadingRow(lang.t("Loading \(selectedProvider.displayName) items…", zh: "正在加载 \(selectedProvider.displayName) 事项…"))
                        .listRowBackground(palette.background)
                        .listRowSeparator(.hidden)
                }
            } else if let itemsError {
                Section {
                    errorBanner(itemsError) {
                        Task { await loadItems() }
                    }
                    .listRowBackground(palette.background)
                    .listRowSeparator(.hidden)
                }
            } else if filteredItems.isEmpty {
                Section {
                    emptyItemsCard
                        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 12, trailing: 16))
                        .listRowBackground(palette.background)
                        .listRowSeparator(.hidden)
                }
            } else {
                Section {
                    ForEach(filteredItems) { item in
                        Button {
                            Haptics.tap()
                            selectedItem = item
                        } label: {
                            TrackerItemRow(
                                item: item,
                                showStateBadge: stateFilter == .all || !TrackerPresentation.isOpenState(item.state)
                            )
                        }
                        .buttonStyle(.plain)
                        .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                        .listRowBackground(palette.card)
                        .listRowSeparatorTint(palette.line)
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .refreshable {
            await reloadAll()
        }
    }

    private var activeSourceBannerText: String? {
        if let sourceLabel = searchIndex?.sourceLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !sourceLabel.isEmpty {
            return sourceLabel
        }
        if let detail = activeSource?.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            return detail
        }
        if let trimmedRepoDisplay {
            return trimmedRepoDisplay
        }
        return nil
    }

    private var platformBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(TrackerProvider.allCases) { provider in
                    let isActive = selectedProvider == provider
                    let configured = sourceByProvider[provider]?.configured ?? false
                    Button {
                        selectProvider(provider)
                    } label: {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(configured ? palette.okDot : palette.faint)
                                .frame(width: 6, height: 6)
                            Text(provider.displayName)
                                .font(.subheadline.weight(.semibold))
                        }
                        .padding(.horizontal, 13)
                        .padding(.vertical, 8)
                        .foregroundStyle(isActive ? palette.onAccent : palette.ink2)
                        .background(isActive ? palette.accent : palette.fill, in: Capsule())
                        .overlay {
                            if !isActive {
                                Capsule().strokeBorder(palette.line, lineWidth: 0.5)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isActive ? .isSelected : [])
                }
            }
            .padding(.vertical, 2)
        }
    }

    private var filterBar: some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(visibleKindFilters) { option in
                        let isActive = kindFilter == option
                        Button {
                            guard kindFilter != option else { return }
                            Haptics.select()
                            kindFilter = option
                            Task { await loadItems() }
                        } label: {
                            Text(option.title(in: lang))
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .foregroundStyle(isActive ? palette.onAccent : palette.ink2)
                                .background(isActive ? palette.accent : palette.fill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Button {
                Haptics.select()
                stateFilter = stateFilter == .open ? .all : .open
                Task { await loadItems() }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: stateFilter == .open ? "line.3.horizontal.decrease.circle" : "circle.grid.2x2")
                        .font(.caption2)
                    Text(stateFilter == .open ? lang.t("Open Only", zh: "仅开放") : lang.t("All States", zh: "全部状态"))
                        .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .foregroundStyle(palette.ink)
                .background(palette.fill, in: Capsule())
                .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
        }
    }

    private func unconfiguredCard(for source: TrackerSourceStatus) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Circle()
                    .fill(palette.faint)
                    .frame(width: 8, height: 8)
                Text(lang.t("\(source.provider.displayName) Not Ready", zh: "\(source.provider.displayName) 尚未配置"))
                    .font(.headline)
                    .foregroundStyle(palette.ink)
            }

            if let reason = source.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
                Text(reason)
                    .font(.subheadline)
                    .foregroundStyle(palette.ink2)
            }

            if let detail = source.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
                Text(detail)
                    .font(.caption.monospaced())
                    .foregroundStyle(palette.secondary)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(lang.t("Mac Setup Guide", zh: "Mac 端配置指引"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                Text(setupGuidance(for: source.provider))
                    .font(.footnote)
                    .foregroundStyle(palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            Button {
                Haptics.tap()
                Task { await reloadAll() }
            } label: {
                Label(lang.t("Retry Detection", zh: "重新检测"), systemImage: "arrow.clockwise")
            }
            .buttonStyle(SecondaryCapsuleStyle())
            .disabled(loadingSources || loadingItems)
        }
        .padding(16)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private var emptyItemsCard: some View {
        let searching = !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(spacing: 10) {
            Image(systemName: searching ? "magnifyingglass" : "checkmark.circle")
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(palette.secondary)
            Text(
                searching
                    ? lang.t("No Matching Items", zh: "没有匹配的事项")
                    : lang.t("No \(selectedProvider.displayName) Items", zh: "当前没有 \(selectedProvider.displayName) 事项")
            )
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(palette.ink)
            Text(
                searching
                    ? lang.t("Try a different keyword or press Search on the keyboard to query the server.", zh: "尝试更换关键词，或点击键盘搜索从服务端检索。")
                    : (stateFilter == .open
                        ? lang.t("Switch to All States or refresh to check closed items.", zh: "可切换到「全部状态」或下拉刷新。")
                        : lang.t("Pull to refresh or switch to another platform.", zh: "可下拉刷新或切换到其他平台。"))
            )
            .font(.caption)
            .foregroundStyle(palette.secondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
    }

    private func loadingRow(_ title: String) -> some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
                .tint(palette.secondary)
            Text(title)
                .font(.subheadline)
                .foregroundStyle(palette.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 12)
    }

    private func errorBanner(_ message: String, retry: @escaping () -> Void) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(palette.bad)
                    .padding(.top, 2)
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(palette.bad)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button(lang.t("Retry", zh: "重试")) {
                Haptics.tap()
                retry()
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(palette.card, in: Capsule())
            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
            .buttonStyle(.plain)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.badBackground, in: shape)
    }

    private func setupGuidance(for provider: TrackerProvider) -> String {
        switch provider {
        case .github:
            return lang.t(
                "Run `gh auth login` on your Mac and ensure this repository has a GitHub remote.",
                zh: "在 Mac 终端运行 `gh auth login` 登录 GitHub CLI，并确认仓库已配置 GitHub 远程地址。"
            )
        case .gitlab:
            return lang.t(
                "Authenticate `glab` CLI on your Mac, or configure the GitLab Connector in ELO Mac settings.",
                zh: "在 Mac 端登录 `glab` CLI，或在 ELO Mac 设置中配置 GitLab 连接器。"
            )
        case .linear:
            return lang.t(
                "Configure your Linear API Key in ELO Mac Settings → Connectors → Linear.",
                zh: "在 ELO Mac 设置 → 连接器 → Linear 中填入 Linear API Key。"
            )
        case .jira:
            return lang.t(
                "Configure `JIRA_BASE_URL`, `JIRA_EMAIL`, and `JIRA_API_TOKEN` on your Mac.",
                zh: "在 Mac 端配置 `JIRA_BASE_URL`、`JIRA_EMAIL` 和 `JIRA_API_TOKEN`。"
            )
        }
    }

    private func clearItems() {
        loadGeneration &+= 1
        loadingItems = false
        itemsError = nil
        searchIndex = nil
        matches = []
    }

    private func selectProvider(_ provider: TrackerProvider) {
        guard selectedProvider != provider else { return }
        Haptics.select()
        hasResolvedInitialProvider = true
        selectedProvider = provider
        if (provider == .linear || provider == .jira) && kindFilter == .pullOrMergeRequest {
            kindFilter = .all
        }
        clearItems()
        if sourceByProvider[provider]?.configured != false {
            Task { await loadItems() }
        }
    }

    private func reloadAll() async {
        guard store.isRemote else { return }
        sourceGeneration &+= 1
        let generation = sourceGeneration
        let request = scope
        loadingSources = true
        sourcesError = nil
        do {
            let response = try await store.fetchTrackerSources(hostID: hostID, repoPath: repoPath)
            guard !Task.isCancelled, generation == sourceGeneration, scope == request else { return }
            sourcesResponse = response
            sourceByProvider = Dictionary(response.sources.lazy.map { ($0.provider, $0) }, uniquingKeysWith: { first, _ in first })
            if !hasResolvedInitialProvider {
                hasResolvedInitialProvider = true
                let resolved = initialProvider
                    ?? response.detectedProvider
                    ?? response.sources.first(where: \.configured)?.provider
                    ?? .github
                selectedProvider = resolved
                if (resolved == .linear || resolved == .jira) && kindFilter == .pullOrMergeRequest {
                    kindFilter = .all
                }
            }
            loadingSources = false

            if sourceByProvider[selectedProvider]?.configured != false {
                await loadItems()
            } else {
                clearItems()
            }
        } catch {
            guard generation == sourceGeneration, request == scope else { return }
            loadingSources = false
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            sourcesError = error.localizedDescription
        }
    }

    private func loadItems(queryOverride: String? = nil) async {
        guard store.isRemote else { return }
        if sourceByProvider[selectedProvider]?.configured == false {
            clearItems()
            return
        }

        loadGeneration &+= 1
        let generation = loadGeneration
        let request = scope
        let provider = selectedProvider
        let detected = sourcesResponse?.detectedProvider
        let searchRepo = (provider == .github || provider == .gitlab) && (detected == nil || detected == provider) ? repoPath : nil
        let kindParam = kindFilter.apiValue(for: provider)
        let stateParam = stateFilter
        let rawQuery = (queryOverride ?? activeServerQuery).trimmingCharacters(in: .whitespacesAndNewlines)
        let queryParam: String? = rawQuery.isEmpty ? nil : rawQuery

        loadingItems = true
        itemsError = nil

        do {
            let response = try await store.fetchTrackerItems(
                provider: provider,
                hostID: hostID,
                repoPath: searchRepo,
                kind: kindParam,
                state: stateParam,
                query: queryParam,
                limit: 30
            )
            guard response.provider == provider else { throw MacError.invalidResponse }
            let index = await TrackerSearchIndex.prepare(response, serverQuery: rawQuery)
            guard generation == loadGeneration, request == scope, !Task.isCancelled else { return }
            matches = []
            searchIndex = index
            loadingItems = false
        } catch is CancellationError {
            if generation == loadGeneration { loadingItems = false }
        } catch {
            guard generation == loadGeneration, request == scope else { return }
            loadingItems = false
            itemsError = error.localizedDescription
        }
    }
}
