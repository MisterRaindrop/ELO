import SwiftUI
import MoshiCore

/// Full-screen native search page for ELO iOS (strictly isolated per `AppWorld`).
///
/// Follows `docs/ios-ui-redesign/HANDOVER-SPEC.md` (§2.9 & §5) and
/// `docs/ios-ui-redesign/elo-ios-dual-world-minimal.html`:
/// - Full-screen pure-background native search canvas (never a bottom gray half-sheet).
/// - Rounded `38pt` search pill (`palette.fill`) with leading search icon, autofocused `14.5pt`
///   input, circular `17x17` clear `×` button, and right plain-text `取消` action.
/// - Work world exposes compact `27pt` capsule scope chips (`全部 / Worktree / Bots`) above a
///   `0.5pt` hairline; Chat world renders zero scope bar above a single `0.5pt` hairline.
/// - Full-bleed hairline-separated results list (no outer gray cards) with semantic status dots,
///   ELO egg bot companion icon, keyword highlighting, and debounced Mac transcript search.
struct MinimalSearchView: View {
    let world: AppWorld
    let coordinator: NavigationCoordinator
    let dailyChats: DailyChatStore
    let onDismiss: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var model = MinimalSearchModel()
    @FocusState private var searchFocused: Bool

    init(
        world: AppWorld,
        coordinator: NavigationCoordinator,
        dailyChats: DailyChatStore,
        onDismiss: @escaping () -> Void
    ) {
        self.world = world
        self.coordinator = coordinator
        self.dailyChats = dailyChats
        self.onDismiss = onDismiss
    }

    private var trimmedQuery: String {
        model.query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var searchPlaceholder: String {
        world == .work ? "搜索任务、分支、项目或 Bot…" : "搜索聊天记录…"
    }

    private var remoteTaskID: String {
        "\(world)-\(model.scope)-\(model.query)"
    }

    private var kickerText: String {
        switch world {
        case .work:
            if !trimmedQuery.isEmpty {
                if model.items.isEmpty && model.isSearchingRemote {
                    return "正在检索历史消息…"
                }
                return "找到 \(model.items.count) 条结果"
            }
            return "最近访问"
        case .chat:
            return trimmedQuery.isEmpty ? "最近对话" : "找到 \(model.items.count) 条对话"
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            searchHeader
            scopeSection
            resultsScrollView
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(palette.background.ignoresSafeArea())
        .accessibilityAction(.escape) {
            dismissSearch()
        }
        .onAppear {
            recomputeResults()
            searchFocused = true
        }
        .onChange(of: model.query) { _, _ in
            recomputeResults()
        }
        .onChange(of: model.scope) { _, _ in
            recomputeResults()
        }
        .onChange(of: world) { _, nextWorld in
            model.reset(for: nextWorld)
            recomputeResults()
        }
        .onChange(of: store.snapshot) { _, _ in
            recomputeResults()
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            recomputeResults()
        }
        .onChange(of: dailyChats.chats) { _, _ in
            if world == .chat {
                recomputeResults()
            }
        }
        .onChange(of: BotMonitor.shared.lastSyncedAt) { _, _ in
            if world == .work {
                recomputeResults()
            }
        }
        .task(id: world) {
            if world == .chat, !dailyChats.loaded, DailyChatStore.supported(store) {
                await dailyChats.refresh(store)
                recomputeResults()
            }
        }
        .task(id: remoteTaskID) {
            await model.runRemoteSearchIfNeeded(
                world: world,
                store: store,
                dailyChats: dailyChats,
                botSnapshot: BotMonitor.shared.snapshot
            )
        }
    }

    // MARK: - Top Search Bar

    private var searchHeader: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                EloLineIcon(kind: .search, size: 16, lineWidth: 1.9)
                    .foregroundStyle(palette.secondary)

                TextField(
                    "",
                    text: $model.query,
                    prompt: Text(searchPlaceholder)
                        .foregroundStyle(palette.muted)
                )
                .font(.system(size: 14.5, weight: .regular))
                .tracking(-0.15)
                .foregroundStyle(palette.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .submitLabel(.search)
                .focused($searchFocused)
                .accessibilityIdentifier("minimalSearch.field")

                if !model.query.isEmpty {
                    Button {
                        Haptics.tap()
                        model.query = ""
                        searchFocused = true
                    } label: {
                        ZStack {
                            Circle()
                                .fill(palette.muted)
                                .frame(width: 17, height: 17)
                            EloLineIcon(kind: .close, size: 8.5, lineWidth: 2.5)
                                .foregroundStyle(palette.background)
                        }
                        .frame(width: 26, height: 26)
                        .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("清除搜索")
                    .accessibilityIdentifier("minimalSearch.clear")
                    .transition(.opacity.combined(with: .scale(scale: 0.85)))
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, model.query.isEmpty ? 12 : 7)
            .frame(height: 38)
            .frame(maxWidth: .infinity)
            .background(palette.fill, in: Capsule())

            Button {
                dismissSearch()
            } label: {
                Text("取消")
                    .font(.system(size: 14.5, weight: .medium))
                    .tracking(-0.2)
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 2)
                    .padding(.vertical, 4)
                    .contentShape(Rectangle())
            }
            .buttonStyle(SearchCancelButtonStyle())
            .accessibilityIdentifier("minimalSearch.cancel")
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: model.query.isEmpty)
    }

    // MARK: - Scope Bar (Work Only)

    @ViewBuilder
    private var scopeSection: some View {
        if world == .work {
            HStack(spacing: 6) {
                ForEach(MinimalSearchScope.allCases) { scope in
                    let isSelected = model.scope == scope
                    Button {
                        guard model.scope != scope else { return }
                        Haptics.select()
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
                            model.scope = scope
                        }
                    } label: {
                        Text(scope.label)
                            .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.background : palette.secondary)
                            .padding(.horizontal, 11)
                            .frame(height: 27)
                            .background(
                                Capsule()
                                    .fill(isSelected ? palette.ink : Color.clear)
                            )
                            .contentShape(Capsule())
                    }
                    .buttonStyle(ScopeChipButtonStyle(isSelected: isSelected, pressedFill: palette.fill))
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                    .accessibilityIdentifier("minimalSearch.scope.\(scope.rawValue)")
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 10)
            .overlay(alignment: .bottom) {
                hairline
            }
        } else {
            hairline
        }
    }

    private var hairline: some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
    }

    // MARK: - Full-Bleed Results List

    private var resultsScrollView: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if model.items.isEmpty && !model.isSearchingRemote {
                    emptySearchState
                } else {
                    resultsKicker

                    let items = model.items
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                        searchRow(item, showHairline: index < items.count - 1)
                    }
                }
            }
            .padding(.top, 6)
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var resultsKicker: some View {
        HStack(spacing: 8) {
            Text(kickerText)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(palette.muted)
                .monospacedDigit()

            Spacer(minLength: 8)

            if model.isSearchingRemote {
                HStack(spacing: 5) {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(palette.muted)
                    Text("检索中")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(palette.muted)
                }
                .accessibilityLabel("正在检索远端历史消息")
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 6)
        .accessibilityAddTraits(.isHeader)
    }

    private var emptySearchState: some View {
        VStack(spacing: 10) {
            EloLineIcon(kind: .search, size: 20, lineWidth: 1.8)
                .foregroundStyle(palette.muted)

            Text(world == .work ? "未找到匹配的 Work" : "未找到匹配的对话")
                .font(.system(size: 14.5, weight: .medium))
                .tracking(-0.2)
                .foregroundStyle(palette.secondary)

            Text(world == .work ? "换个分支名、项目名或主机关键词试试" : "试试搜索对话标题或正文关键词")
                .font(.system(size: 12.5, weight: .regular))
                .foregroundStyle(palette.muted)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 72)
        .padding(.bottom, 48)
        .padding(.horizontal, 28)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("minimalSearch.empty")
    }

    @ViewBuilder
    private func searchRow(_ item: MinimalSearchItem, showHairline: Bool) -> some View {
        Button {
            select(item)
        } label: {
            HStack(alignment: .top, spacing: 12) {
                leadingSlot(for: item.kind)
                    .frame(width: 18, height: 20, alignment: .center)
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(MinimalSearchHighlighter.highlighted(item.title, query: model.query))
                            .font(.system(size: 14.5, weight: .medium))
                            .tracking(-0.2)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        Spacer(minLength: 4)

                        if !item.timeText.isEmpty {
                            Text(item.timeText)
                                .font(.system(size: 12, weight: .regular))
                                .foregroundStyle(palette.muted)
                                .lineLimit(1)
                                .layoutPriority(1)
                        }
                    }

                    if !item.subtitle.isEmpty {
                        Text(highlightedSubtitle(item.subtitle, query: model.query, isMono: item.isMonoSubtitle))
                            .font(item.isMonoSubtitle ? EloTypography.monoMeta : .system(size: 12, weight: .regular))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 13)
            .overlay(alignment: .bottom) {
                if showHairline {
                    Rectangle()
                        .fill(palette.subtleLine)
                        .frame(height: 0.5)
                        .padding(.leading, 42)
                        .padding(.trailing, 20)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(MinimalSearchRowButtonStyle(pressedFill: palette.bgSoft))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("minimalSearch.row.\(item.id)")
    }

    @ViewBuilder
    private func leadingSlot(for kind: MinimalSearchResultKind) -> some View {
        switch kind {
        case .workSession(_, _, let column):
            EloStatusDot(column: column, size: 7.5)
        case .bot(_, let isRunning):
            EloBotCompanionIcon(size: 16)
                .foregroundStyle(isRunning ? palette.ink : palette.secondary)
        case .dailyChat:
            EloLineIcon(kind: .chatBubble, size: 15, lineWidth: 1.85)
                .foregroundStyle(palette.secondary)
        case .project:
            EloLineIcon(kind: .folder, size: 15, lineWidth: 1.85)
                .foregroundStyle(palette.secondary)
        }
    }

    // MARK: - Subtitle Highlighting

    private func highlightedSubtitle(_ text: String, query: String, isMono: Bool) -> AttributedString {
        var result = AttributedString(text)
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return result }

        let matchFont: Font = isMono
            ? .system(size: 11.5, weight: .semibold, design: .monospaced)
            : .system(size: 12, weight: .semibold)
        var start = result.startIndex
        while let match = result[start...].range(of: term, options: .caseInsensitive), !match.isEmpty {
            result[match].swiftUI.font = matchFont
            result[match].swiftUI.foregroundColor = palette.ink
            start = match.upperBound
        }
        return result
    }

    // MARK: - Actions

    private func recomputeResults() {
        model.recompute(
            world: world,
            store: store,
            dailyChats: dailyChats,
            botSnapshot: BotMonitor.shared.snapshot
        )
    }

    private func dismissSearch() {
        searchFocused = false
        onDismiss()
    }

    private func select(_ item: MinimalSearchItem) {
        Haptics.select()
        searchFocused = false
        onDismiss()

        switch item.kind {
        case .workSession(let sessionID, let messageID, _):
            if coordinator.workRootPage == .bots {
                coordinator.workRootPage = .home
            }
            let topology = store.topology
            if let resolved = topology.sessionsByID[sessionID] {
                if messageID != nil || resolved.isOpenable {
                    let siblings = topology.siblings(for: sessionID).map(\.id)
                    coordinator.openTerminal(sessionID, siblings: siblings, messageID: messageID)
                } else {
                    coordinator.world = .work
                    coordinator.openSessionDetail(sessionID)
                }
            } else if messageID != nil {
                coordinator.openTerminal(sessionID, messageID: messageID)
            } else {
                coordinator.world = .work
                coordinator.openSessionDetail(sessionID)
            }

        case .bot(let conversationID, _):
            coordinator.openBotConversation(conversationID)

        case .dailyChat(let chatID):
            coordinator.openDailyChat(chatID)

        case .project(let projectID, let hostID):
            if coordinator.workRootPage == .bots {
                coordinator.workRootPage = .home
            }
            coordinator.world = .work
            coordinator.openProject(projectID, hostID: hostID)
        }
    }
}

// MARK: - Micro-Interaction Button Styles

private struct SearchCancelButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.65 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct ScopeChipButtonStyle: ButtonStyle {
    let isSelected: Bool
    let pressedFill: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                Capsule()
                    .fill(!isSelected && configuration.isPressed ? pressedFill : Color.clear)
            )
            .opacity(isSelected && configuration.isPressed ? 0.82 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct MinimalSearchRowButtonStyle: ButtonStyle {
    let pressedFill: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? pressedFill : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
