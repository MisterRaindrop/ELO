import SwiftUI
import MoshiCore

/// Compact monochrome toolbar / header button for launching the PR Babysit Watch
/// and PR-to-Knowledge Flywheel sheet from `RemoteGitView` or repository headers.
struct PrBabysitToolbarButton: View {
    enum Style: Sendable {
        case capsule
        case icon
    }

    private enum Trigger {
        case sheet(
            hostID: String,
            repositoryPath: String,
            defaultBranch: String,
            defaultPrNumber: Int?,
            defaultPrTitle: String
        )
        case action(() -> Void)
    }

    private let trigger: Trigger
    private let style: Style
    private let watchCount: Int?

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var showingSheet = false

    init(
        hostID: String,
        repositoryPath: String,
        defaultBranch: String = "",
        defaultPrNumber: Int? = nil,
        defaultPrTitle: String = "",
        style: Style = .capsule,
        watchCount: Int? = nil
    ) {
        self.trigger = .sheet(
            hostID: hostID,
            repositoryPath: repositoryPath,
            defaultBranch: defaultBranch,
            defaultPrNumber: defaultPrNumber,
            defaultPrTitle: defaultPrTitle
        )
        self.style = style
        self.watchCount = watchCount
    }

    init(
        style: Style = .capsule,
        watchCount: Int? = nil,
        action: @escaping () -> Void
    ) {
        self.trigger = .action(action)
        self.style = style
        self.watchCount = watchCount
    }

    var body: some View {
        Button {
            Haptics.tap()
            switch trigger {
            case .sheet:
                showingSheet = true
            case .action(let handler):
                handler()
            }
        } label: {
            buttonLabel
        }
        .buttonStyle(.plain)
        .tint(palette.ink)
        .accessibilityLabel(lang.t("PR Watch & Distill", zh: "PR 盯梢与沉淀"))
        .accessibilityIdentifier("prBabysitToolbarButton")
        .sheet(isPresented: $showingSheet) {
            if case let .sheet(hostID, repositoryPath, defaultBranch, defaultPrNumber, defaultPrTitle) = trigger {
                PrBabysitAndDistillSheet(
                    hostID: hostID,
                    repositoryPath: repositoryPath,
                    defaultBranch: defaultBranch,
                    defaultPrNumber: defaultPrNumber,
                    defaultPrTitle: defaultPrTitle
                )
                .environment(\.moshiPalette, palette)
                .environment(\.eloLanguage, lang)
            }
        }
    }

    @ViewBuilder
    private var buttonLabel: some View {
        switch style {
        case .capsule:
            HStack(spacing: 5) {
                Image(systemName: "eye")
                    .font(.system(size: 12, weight: .semibold))
                Text(lang.t("PR Watch", zh: "PR 盯梢与沉淀"))
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                if let watchCount, watchCount > 0 {
                    Text("\(watchCount)")
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(palette.onAccent)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(palette.accent, in: Capsule())
                }
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(palette.fill, in: Capsule())
            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
            .contentShape(Capsule())

        case .icon:
            ZStack(alignment: .topTrailing) {
                Image(systemName: "eye")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(minWidth: 28, minHeight: 28)
                if let watchCount, watchCount > 0 {
                    Text("\(min(watchCount, 99))")
                        .font(.system(size: 9, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(palette.onAccent)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(palette.accent, in: Capsule())
                        .offset(x: 6, y: -4)
                }
            }
            .contentShape(Rectangle())
        }
    }
}

/// Monochrome OLED sheet combining PR Babysit Watch management and the
/// PR-to-Knowledge Flywheel distillation workflow.
struct PrBabysitAndDistillSheet: View {
    let hostID: String
    let repositoryPath: String
    let defaultBranch: String
    let defaultPrNumber: Int?
    let defaultPrTitle: String

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    // Watches state
    @State private var watches = PRWatchList()
    @State private var hasLoadedWatches = false
    @State private var isLoadingWatches = false
    @State private var loadError: String?
    @State private var isUpgradeRequired = false
    @State private var loadGeneration = 0
    @State private var watchRevision = 0

    @State private var actionNotice: String?
    @State private var actionError: String?
    @State private var busyWatchIDs: Set<String> = []
    @State private var showOtherRepos = false

    // Quick-add watch form state
    @State private var prNumberText: String
    @State private var branchText: String
    @State private var selectedForge: PrForgeOption = .github
    @State private var selectedMode: PrWatchModeOption = .notify
    @State private var isSavingWatch = false
    @State private var distill: PRDistillForm

    init(
        hostID: String,
        repositoryPath: String,
        defaultBranch: String = "",
        defaultPrNumber: Int? = nil,
        defaultPrTitle: String = ""
    ) {
        self.hostID = hostID
        self.repositoryPath = repositoryPath
        self.defaultBranch = defaultBranch
        self.defaultPrNumber = defaultPrNumber
        self.defaultPrTitle = defaultPrTitle

        let initialPrText = defaultPrNumber.map(String.init) ?? ""
        _prNumberText = State(initialValue: initialPrText)
        _branchText = State(initialValue: defaultBranch)
        _distill = State(initialValue: PRDistillForm(number: initialPrText, title: defaultPrTitle))
    }

    private var connectionKey: String {
        "\(store.connectionGeneration)-\(hostID)-\(repositoryPath)"
    }

    private var repositoryName: String {
        let normalized = PRWatchList.normalizePath(repositoryPath)
        guard !normalized.isEmpty else { return lang.t("Repository", zh: "当前仓库") }
        let name = (normalized as NSString).lastPathComponent
        return name.isEmpty ? normalized : name
    }

    private var parsedWatchPrNumber: Int? {
        Self.parsePositiveInt(prNumberText)
    }

    private var canSaveWatch: Bool {
        store.isRemote && store.capabilities.contains("mobile:pr-watch-upsert") && parsedWatchPrNumber != nil && !isSavingWatch
    }

    var body: some View {
        NavigationStack {
            Group {
                if !store.isRemote {
                    stateScrollWrapper {
                        notPairedCard
                    }
                } else if isLoadingWatches && !hasLoadedWatches && !isUpgradeRequired {
                    stateScrollWrapper {
                        loadingCard
                    }
                } else if isUpgradeRequired && !hasLoadedWatches {
                    stateScrollWrapper {
                        upgradeRequiredCard(message: loadError)
                    }
                } else if let loadError, !hasLoadedWatches {
                    stateScrollWrapper {
                        loadErrorCard(loadError)
                    }
                } else {
                    mainListView
                }
            }
            .background(WorkspaceBackground())
            .navigationTitle(lang.t("PR Watch & Knowledge", zh: "PR 盯梢与沉淀"))
            .navigationBarTitleDisplayMode(.inline)
            .tint(palette.ink)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.t("Done", zh: "完成")) {
                        Haptics.tap()
                        dismiss()
                    }
                    .foregroundStyle(palette.ink)
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.tap()
                        Task { await loadWatches() }
                    } label: {
                        if isLoadingWatches {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.secondary)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(store.isRemote ? palette.ink : palette.faint)
                        }
                    }
                    .disabled(!store.isRemote || isLoadingWatches)
                    .accessibilityLabel(lang.t("Refresh", zh: "刷新"))
                }
            }
            .task(id: connectionKey) {
                watches = PRWatchList()
                hasLoadedWatches = false
                actionNotice = nil
                actionError = nil
                distill.result = nil
                distill.error = nil
                loadError = nil
                isUpgradeRequired = false
                await loadWatches()
            }
        }
        .tint(palette.ink)
    }

    // MARK: - Main List Content

    private var mainListView: some View {
        List {
            repoContextSection

            if actionNotice != nil || actionError != nil {
                feedbackSection
            }

            currentRepoWatchesSection

            if !watches.others.isEmpty {
                otherReposWatchesSection
            }

            quickAddWatchSection

            PRDistillSection(hostID: hostID, repositoryPath: repositoryPath, watches: watches.current, form: distill)
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .refreshable {
            await loadWatches()
        }
    }

    private func stateScrollWrapper<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        ScrollView {
            VStack(spacing: 16) {
                content()
            }
            .padding(.horizontal, 16)
            .padding(.top, 20)
            .padding(.bottom, 28)
        }
        .refreshable {
            await loadWatches()
        }
    }

    // MARK: - Repo Context Header

    private var repoContextSection: some View {
        Section {
            HStack(spacing: 10) {
                Image(systemName: "folder")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(width: 28, height: 28)
                    .background(palette.fill, in: Circle())
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text(repositoryName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Text(repositoryPath)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 8)

                if !defaultBranch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10, weight: .semibold))
                        Text(defaultBranch)
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                    }
                    .foregroundStyle(palette.ink2)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.fill, in: Capsule())
                    .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                }
            }
            .padding(.vertical, 2)
            .listRowBackground(palette.card)
        }
    }

    // MARK: - Global Feedback Banners

    private var feedbackSection: some View {
        Section {
            if let actionNotice {
                PRNoticeRow(text: actionNotice, isError: false) {
                    self.actionNotice = nil
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }

            if let actionError {
                PRNoticeRow(text: actionError, isError: true) {
                    self.actionError = nil
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
        }
    }

    // MARK: - Section 1: PR Babysit Watch

    private var currentRepoWatchesSection: some View {
        Section {
            if watches.current.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "eye.slash")
                        .font(.system(size: 24, weight: .regular))
                        .foregroundStyle(palette.secondary)
                        .accessibilityHidden(true)
                    Text(lang.t("No Active PR Watches", zh: "当前仓库暂无 PR 盯梢"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Add a PR below to monitor CI checks, review comments, and status updates automatically.",
                        zh: "在下方添加 PR 编号即可持续盯梢 CI 状态与评审动态。"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
                .listRowBackground(palette.card)
            } else {
                ForEach(watches.current, id: \.id) { watch in
                    watchRow(watch, showRepoBadge: false)
                        .listRowBackground(palette.card)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button(role: .destructive) {
                                Haptics.warning()
                                Task { await removeWatch(watch) }
                            } label: {
                                Label(lang.t("Delete", zh: "删除"), systemImage: "trash")
                            }
                            .tint(palette.bad)
                            .disabled(!store.capabilities.contains("mobile:pr-watch-remove"))
                        }
                }
            }
        } header: {
            let activeCount = watches.activeCount
            ListHeader(
                title: lang.t("PR Babysit Watch", zh: "PR 盯梢守卫"),
                detail: watches.current.isEmpty
                    ? nil
                    : lang.t("\(activeCount)/\(watches.current.count) active", zh: "\(activeCount)/\(watches.current.count) 运行中")
            )
        }
    }

    private var otherReposWatchesSection: some View {
        Section {
            Button {
                Haptics.select()
                withAnimation(.snappy(duration: 0.2)) {
                    showOtherRepos.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "tray.full")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .accessibilityHidden(true)
                    Text(lang.t("Other Repositories", zh: "其他仓库的盯梢"))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.ink)
                    Spacer(minLength: 8)
                    Text("\(watches.others.count)")
                        .font(.caption.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(palette.fill, in: Capsule())
                    Image(systemName: showOtherRepos ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowBackground(palette.card)

            if showOtherRepos {
                ForEach(watches.others, id: \.id) { watch in
                    watchRow(watch, showRepoBadge: true)
                        .listRowBackground(palette.card)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button(role: .destructive) {
                                Haptics.warning()
                                Task { await removeWatch(watch) }
                            } label: {
                                Label(lang.t("Delete", zh: "删除"), systemImage: "trash")
                            }
                            .tint(palette.bad)
                            .disabled(!store.capabilities.contains("mobile:pr-watch-remove"))
                        }
                }
            }
        }
    }

    private func watchRow(_ watch: MobilePrWatchRecord, showRepoBadge: Bool) -> some View {
        PRWatchRow(watch: watch, showRepoBadge: showRepoBadge, isBusy: busyWatchIDs.contains(watch.id)) { next in
            Task { await toggleWatch(watch, enabled: next) }
        } onDistill: {
            distill.number = String(watch.prNumber)
            distill.error = nil
        } onRemove: {
            Task { await removeWatch(watch) }
        }
    }

    // MARK: - Inline Quick-Add Watch Form

    private var quickAddWatchSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(lang.t("PR Number", zh: "PR 编号"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.secondary)

                        HStack(spacing: 6) {
                            Text("#")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.secondary)
                            TextField(lang.t("e.g. 42", zh: "例如 42"), text: $prNumberText)
                                .keyboardType(.numberPad)
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(palette.ink)
                                .accessibilityIdentifier("prWatch.prNumber")
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 0.5)
                        )
                    }
                    .frame(width: 124)

                    VStack(alignment: .leading, spacing: 6) {
                        Text(lang.t("Branch", zh: "分支"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.secondary)

                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.caption)
                                .foregroundStyle(palette.secondary)
                                .accessibilityHidden(true)
                            TextField(lang.t("feat/my-branch", zh: "分支名（可选）"), text: $branchText)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .font(.subheadline)
                                .foregroundStyle(palette.ink)
                                .accessibilityIdentifier("prWatch.branch")
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 0.5)
                        )
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(lang.t("Forge", zh: "代码托管平台"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)

                    monochromeSegmentedControl(
                        options: PrForgeOption.allCases,
                        selection: $selectedForge,
                        title: { $0.displayTitle }
                    )
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(lang.t("Response Mode", zh: "响应策略"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)

                    monochromeSegmentedControl(
                        options: PrWatchModeOption.allCases,
                        selection: $selectedMode,
                        title: { $0.title(in: lang) }
                    )

                    Text(selectedMode.hint(in: lang))
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 2)
                }

                Button {
                    Haptics.tap()
                    Task { await saveWatch() }
                } label: {
                    HStack(spacing: 8) {
                        if isSavingWatch {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.onAccent)
                        } else {
                            Image(systemName: "eye")
                                .font(.subheadline.weight(.semibold))
                        }
                        Text(isSavingWatch
                            ? lang.t("Saving Watch…", zh: "正在保存盯梢…")
                            : lang.t("Save Watch", zh: "开启盯梢"))
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(!canSaveWatch)
                .accessibilityIdentifier("prWatch.saveButton")
            }
            .padding(.vertical, 6)
            .listRowBackground(palette.card)
        } header: {
            ListHeader(title: lang.t("Add / Update Watch", zh: "新增或更新 PR 盯梢"))
        }
    }

    private func monochromeSegmentedControl<Option: Identifiable & Equatable>(
        options: [Option],
        selection: Binding<Option>,
        title: @escaping (Option) -> String
    ) -> some View {
        HStack(spacing: 4) {
            ForEach(options) { option in
                let isSelected = selection.wrappedValue == option
                Button {
                    guard !isSelected else { return }
                    Haptics.select()
                    withAnimation(.snappy(duration: 0.18)) {
                        selection.wrappedValue = option
                    }
                } label: {
                    Text(title(option))
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .foregroundStyle(isSelected ? palette.ink : palette.secondary)
                        .background(
                            isSelected ? palette.card : .clear,
                            in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .strokeBorder(isSelected ? palette.line : .clear, lineWidth: 0.5)
                        )
                        .shadow(color: isSelected ? palette.shadow : .clear, radius: 2, y: 1)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? [.isSelected] : [])
            }
        }
        .padding(3)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    // MARK: - Empty / Not Paired / Upgrade / Error States

    private var notPairedCard: some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        return VStack(spacing: 12) {
            Image(systemName: "eye")
                .font(.system(size: 30, weight: .regular))
                .foregroundStyle(palette.secondary)
                .frame(width: 56, height: 56)
                .background(palette.fill, in: Circle())
                .accessibilityHidden(true)

            Text(lang.t("Pair Your Mac First", zh: "请先配对 Mac"))
                .font(.headline)
                .foregroundStyle(palette.ink)

            Text(lang.t(
                "PR Babysit Watch and Knowledge Base distillation run on your paired Mac and sync live to iOS.",
                zh: "PR 盯梢守卫与知识库经验提炼运行在已配对的 Mac 上，并实时同步至 iOS。"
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
    }

    private var loadingCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
                .tint(palette.secondary)
            Text(lang.t("Loading PR watches from Mac…", zh: "正在从 Mac 读取 PR 盯梢列表…"))
                .font(.subheadline)
                .foregroundStyle(palette.secondary)
            Spacer(minLength: 8)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 16)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private func upgradeRequiredCard(message: String?) -> some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        let trimmedMessage = message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return VStack(alignment: .leading, spacing: 14) {
            VStack(spacing: 10) {
                Image(systemName: "arrow.up.circle")
                    .font(.system(size: 30, weight: .regular))
                    .foregroundStyle(palette.need)
                    .frame(width: 56, height: 56)
                    .background(palette.needBackground, in: Circle())
                    .accessibilityHidden(true)

                Text(lang.t("Update Mac ELO Required", zh: "需要更新 Mac 端 ELO"))
                    .font(.headline)
                    .foregroundStyle(palette.ink)

                Text(trimmedMessage.isEmpty
                    ? lang.t(
                        "Your paired Mac does not yet support PR Babysit Watch and PR-to-Knowledge distillation. Update ELO on your Mac and try again.",
                        zh: "当前已配对的 Mac 端版本暂不支持 PR 盯梢守卫与知识沉淀，请更新 Mac 端 ELO 后重试。"
                    )
                    : trimmedMessage)
                    .font(.footnote)
                    .foregroundStyle(palette.secondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)

            Button {
                Haptics.tap()
                Task { await loadWatches() }
            } label: {
                Text(lang.t("Check Again", zh: "重新检测"))
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(isLoadingWatches)
        }
        .padding(18)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private func loadErrorCard(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        return VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(palette.need)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(lang.t("Unable to Load PR Watches", zh: "无法读取 PR 盯梢列表"))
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
                Task { await loadWatches() }
            } label: {
                Text(lang.t("Retry", zh: "重试"))
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(isLoadingWatches)
        }
        .padding(18)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    // MARK: - Actions & Networking

    private func loadWatches() async {
        guard store.isRemote else {
            watches = PRWatchList()
            hasLoadedWatches = false
            loadError = nil
            isUpgradeRequired = false
            return
        }

        loadGeneration += 1
        let generation = loadGeneration
        let revision = watchRevision
        let scope = connectionKey
        isLoadingWatches = true
        loadError = nil
        defer {
            if generation == loadGeneration {
                isLoadingWatches = false
            }
        }

        do {
            let fetched = try await store.fetchMobilePrWatches()
            let prepared = await PRWatchList.prepare(fetched, host: hostID, path: repositoryPath)
            guard !Task.isCancelled, scope == connectionKey, generation == loadGeneration else { return }
            guard revision == watchRevision else { return }
            watches = prepared
            hasLoadedWatches = true
            isUpgradeRequired = false
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == connectionKey, generation == loadGeneration else { return }
            let message = error.localizedDescription
            if Self.isUpgradeRequiredMessage(message) {
                isUpgradeRequired = true
                if !hasLoadedWatches {
                    loadError = message
                } else {
                    actionError = message
                }
            } else if !hasLoadedWatches {
                loadError = message
            } else {
                actionError = message
            }
        }
    }

    private func saveWatch() async {
        guard canSaveWatch, let prNumber = parsedWatchPrNumber else { return }
        let scope = connectionKey
        isSavingWatch = true
        actionError = nil
        actionNotice = nil
        defer { isSavingWatch = false }

        let trimmedBranch = branchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedBranch = trimmedBranch.isEmpty
            ? defaultBranch.trimmingCharacters(in: .whitespacesAndNewlines)
            : trimmedBranch

        do {
            let result = try await store.upsertMobilePrWatch(
                hostID: hostID,
                repositoryPath: repositoryPath,
                prNumber: prNumber,
                branch: resolvedBranch,
                forge: selectedForge.rawValue,
                mode: selectedMode.rawValue,
                enabled: true
            )
            guard !Task.isCancelled, scope == connectionKey else { return }

            guard result.ok else {
                actionError = lang.t("Mac could not save the PR watch.", zh: "Mac 端未能保存 PR 盯梢。")
                Haptics.warning()
                return
            }

            upsertLocalWatch(result.watch)
            if distill.number.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                distill.number = String(prNumber)
            }
            actionNotice = lang.t(
                "Watching PR #\(result.watch.prNumber) (\(selectedMode.title(in: lang))).",
                zh: "已开启 PR #\(result.watch.prNumber) 盯梢（\(selectedMode.title(in: lang))）。"
            )
            Haptics.success()
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            actionError = error.localizedDescription
            Haptics.warning()
        }
    }

    private func toggleWatch(_ watch: MobilePrWatchRecord, enabled: Bool) async {
        guard store.capabilities.contains("mobile:pr-watch-upsert"), busyWatchIDs.insert(watch.id).inserted else { return }
        let scope = connectionKey
        actionError = nil
        actionNotice = nil
        defer { busyWatchIDs.remove(watch.id) }

        do {
            let result = try await store.setMobilePrWatchEnabled(id: watch.id, enabled: enabled)
            guard !Task.isCancelled, scope == connectionKey else { return }

            guard result.ok else {
                actionError = lang.t("Failed to update PR watch state.", zh: "未能更新 PR 盯梢状态。")
                Haptics.warning()
                return
            }

            upsertLocalWatch(result.watch)
            actionNotice = enabled
                ? lang.t("Resumed watch for PR #\(watch.prNumber).", zh: "已恢复 PR #\(watch.prNumber) 盯梢。")
                : lang.t("Paused watch for PR #\(watch.prNumber).", zh: "已暂停 PR #\(watch.prNumber) 盯梢。")
            Haptics.success()
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            actionError = error.localizedDescription
            Haptics.warning()
        }
    }

    private func removeWatch(_ watch: MobilePrWatchRecord) async {
        guard store.capabilities.contains("mobile:pr-watch-remove"), busyWatchIDs.insert(watch.id).inserted else { return }
        let scope = connectionKey
        actionError = nil
        actionNotice = nil
        defer { busyWatchIDs.remove(watch.id) }

        do {
            let removed = try await store.removeMobilePrWatch(id: watch.id)
            guard !Task.isCancelled, scope == connectionKey else { return }

            guard removed else {
                actionError = lang.t("Mac could not remove PR #\(watch.prNumber) watch.", zh: "Mac 端未能删除 PR #\(watch.prNumber) 盯梢。")
                Haptics.warning()
                return
            }

            watchRevision += 1
            watches.remove(id: watch.id)
            actionNotice = lang.t("Removed watch for PR #\(watch.prNumber).", zh: "已删除 PR #\(watch.prNumber) 盯梢。")
            Haptics.tap()
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            actionError = error.localizedDescription
            Haptics.warning()
        }
    }

    // MARK: - Helpers

    private func upsertLocalWatch(_ record: MobilePrWatchRecord) {
        watchRevision += 1
        watches.upsert(record, host: hostID, path: repositoryPath)
    }

    static func parsePositiveInt(_ text: String) -> Int? {
        let digits = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "#", with: "")
        guard let value = Int(digits), value > 0 else { return nil }
        return value
    }

    private static func isUpgradeRequiredMessage(_ message: String) -> Bool {
        let lowered = message.lowercased()
        return lowered.contains("请更新")
            || lowered.contains("升级")
            || lowered.contains("upgrade")
            || lowered.contains("update mac")
            || lowered.contains("unsupported")
            || lowered.contains("not supported")
            || lowered.contains("unknown command")
    }
}
