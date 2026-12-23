import SwiftUI
import MoshiCore

enum TrackerPresentation {
    @concurrent static func description(_ body: String?) async -> String {
        body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    static func isOpenState(_ raw: String) -> Bool {
        let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return ["open", "opened", "in progress", "in_progress", "todo", "to do", "backlog", "started", "triage", "reopened"].contains(lowered)
    }

    static func iconName(for kind: TrackerItemKind) -> String {
        switch kind {
        case .issue: "circle.dotted"
        case .pr, .mr: "arrow.triangle.pull"
        }
    }

    static func formattedAuthor(_ author: String?) -> String? {
        guard let raw = author?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        return raw.hasPrefix("@") ? raw : "@\(raw)"
    }

    static func formatTimestamp(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        let fractionalStyle = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        let standardStyle = Date.ISO8601FormatStyle()
        guard let date = (try? fractionalStyle.parse(trimmed)) ?? (try? standardStyle.parse(trimmed)) else {
            return String(trimmed.prefix(16))
        }
        return date.formatted(.relative(presentation: .named))
    }
}

// MARK: - Item Row

struct TrackerItemRow: View {
    let item: TrackerItem
    let showStateBadge: Bool

    @Environment(\.moshiPalette) private var palette

    private var isOpen: Bool {
        TrackerPresentation.isOpenState(item.state)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: TrackerPresentation.iconName(for: item.kind))
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(isOpen ? palette.ink : palette.secondary)
                .frame(width: 20, alignment: .center)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(item.identifier)
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(isOpen ? palette.diffBadge : palette.secondary)

                    if showStateBadge {
                        Text(item.state.uppercased())
                            .font(.system(size: 10, weight: .semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .foregroundStyle(isOpen ? palette.ok : palette.secondary)
                            .background(isOpen ? palette.okBackground : palette.fill, in: Capsule())
                    }

                    Spacer(minLength: 4)

                    if let updated = TrackerPresentation.formatTimestamp(item.updatedAt) {
                        Text(updated)
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }

                Text(item.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                if !item.labels.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            ForEach(item.labels.prefix(5), id: \.self) { label in
                                Text(label)
                                    .font(.caption2.weight(.medium))
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2.5)
                                    .foregroundStyle(palette.ink2)
                                    .background(palette.fill, in: Capsule())
                            }
                        }
                    }
                }

                HStack(spacing: 10) {
                    if let author = TrackerPresentation.formattedAuthor(item.author) {
                        Text(author)
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }

                    if let branch = item.branch?.trimmingCharacters(in: .whitespacesAndNewlines), !branch.isEmpty {
                        HStack(spacing: 3) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.system(size: 9, weight: .medium))
                            Text(branch)
                                .font(.caption2.monospaced())
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .foregroundStyle(palette.secondary)
                    }

                    Spacer(minLength: 4)

                    if item.commentCount > 0 {
                        HStack(spacing: 3) {
                            Image(systemName: "bubble.left")
                                .font(.system(size: 10, weight: .medium))
                            Text("\(item.commentCount)")
                                .font(.caption2.monospacedDigit())
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .foregroundStyle(palette.secondary)
                        .background(palette.fill, in: Capsule())
                    }
                }
            }

            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(palette.faint)
                .padding(.top, 4)
        }
        .contentShape(Rectangle())
    }
}

// MARK: - Detail & Launch Sheet

struct TrackerItemDetailSheet: View {
    let item: TrackerItem
    let initialHostID: String?
    let initialRepoPath: String?
    let onOpenThread: ((String, String?) -> Void)?

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var selectedHostID: String = ""
    @State private var selectedRepoPath: String = ""
    @State private var useWorktree: Bool = AgentDefaultsLocalCache.defaultWorktreeMode
    @State private var didSeedTargets = false
    @State private var launchingWorktreeChoice: Bool?
    @State private var launchError: String?

    @State private var repoOptions: [TrackerRepoOption] = []
    @State private var trimmedBody = ""

    private var hosts: [Host] {
        store.topology.hosts
    }

    private var selectedHost: Host? {
        hosts.first { $0.id == selectedHostID }
    }

    private var defaultAgentRaw: String {
        AgentDefaultsLocalCache.defaultAgent.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var defaultAgentDisplayName: String {
        guard !defaultAgentRaw.isEmpty else {
            return lang.t("Auto (Mac Default)", zh: "自动（跟随 Mac 默认）")
        }
        if let matched = AgentDefaultsLocalCache.snapshot?.agents.first(where: { $0.id == defaultAgentRaw }),
           !matched.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return matched.label
        }
        return defaultAgentRaw
    }

    private var trimmedRepoPath: String {
        selectedRepoPath.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canLaunch: Bool {
        launchingWorktreeChoice == nil && !selectedHostID.isEmpty && !trimmedRepoPath.isEmpty
    }

    private var isOpen: Bool {
        TrackerPresentation.isOpenState(item.state)
    }

    private var externalURL: URL? {
        guard let raw = item.url?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        return URL(string: raw)
    }

    private var kindDisplayTitle: String {
        switch item.kind {
        case .issue: "Issue"
        case .pr: "Pull Request"
        case .mr: "Merge Request"
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if let launchError {
                        launchErrorBanner(launchError)
                    }

                    headerSection
                    bodySection
                    if !item.comments.isEmpty || item.commentCount > 0 {
                        commentsSection
                    }
                    launchConfigSection
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 24)
            }
            .background(palette.background)
            .navigationTitle(item.identifier)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.t("Close", zh: "关闭")) {
                        dismiss()
                    }
                    .foregroundStyle(palette.ink)
                    .disabled(launchingWorktreeChoice != nil)
                }
                if let externalURL {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            Haptics.tap()
                            openURL(externalURL)
                        } label: {
                            Image(systemName: "arrow.up.right.square")
                                .foregroundStyle(palette.ink)
                        }
                        .accessibilityLabel(lang.t("Open in Browser", zh: "在浏览器中打开"))
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                launchActionBar
            }
            .onAppear {
                seedInitialTargetsIfNeeded()
            }
            .task(id: item.id) {
                let text = await TrackerPresentation.description(item.body)
                guard !Task.isCancelled else { return }
                trimmedBody = text
            }
            .task(id: TrackerRepoOption.Source(host: selectedHostID, projects: store.topology.projects(for: selectedHostID))) {
                let options = await TrackerRepoOption.prepare(store.topology.projects(for: selectedHostID))
                guard !Task.isCancelled else { return }
                repoOptions = options
            }
        }
        .interactiveDismissDisabled(launchingWorktreeChoice != nil)
    }

    private var headerSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: TrackerPresentation.iconName(for: item.kind))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.ink)

                Text(item.provider.displayName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink2)

                Text("·")
                    .foregroundStyle(palette.faint)

                Text(kindDisplayTitle)
                    .font(.caption)
                    .foregroundStyle(palette.secondary)

                Text(item.identifier)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(isOpen ? palette.diffBadge : palette.secondary)

                Spacer(minLength: 4)

                Text(item.state.uppercased())
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .foregroundStyle(isOpen ? palette.ok : palette.secondary)
                    .background(isOpen ? palette.okBackground : palette.fill, in: Capsule())
            }

            Text(item.title)
                .font(.title3.weight(.bold))
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 10) {
                if let author = TrackerPresentation.formattedAuthor(item.author) {
                    Text(author)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.secondary)
                }

                if let branch = item.branch?.trimmingCharacters(in: .whitespacesAndNewlines), !branch.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10, weight: .medium))
                        Text(branch)
                            .font(.caption.monospaced())
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .foregroundStyle(palette.ink2)
                    .background(palette.fill, in: Capsule())
                }

                Spacer(minLength: 4)

                if let updated = TrackerPresentation.formatTimestamp(item.updatedAt) {
                    Text(updated)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                }
            }

            if !item.labels.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(item.labels, id: \.self) { label in
                            Text(label)
                                .font(.caption2.weight(.medium))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .foregroundStyle(palette.ink2)
                                .background(palette.fill, in: Capsule())
                        }
                    }
                }
            }
        }
    }

    private var bodySection: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return VStack(alignment: .leading, spacing: 8) {
            Text(lang.t("Description", zh: "正文描述"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)

            Group {
                if trimmedBody.isEmpty {
                    Text(lang.t("No description provided.", zh: "（无正文描述）"))
                        .font(.subheadline)
                        .foregroundStyle(palette.secondary)
                } else {
                    ChatMarkdownView(source: trimmedBody)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        }
    }

    private var commentsSection: some View {
        let totalCount = max(item.commentCount, item.comments.count)
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return VStack(alignment: .leading, spacing: 8) {
            Text("\(lang.t("Comments", zh: "评论")) (\(totalCount))")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)

            if item.comments.isEmpty {
                Text(lang.t("View the comments on the tracker.", zh: "可在原平台查看评论。"))
                    .font(.footnote)
                    .foregroundStyle(palette.secondary)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.card, in: shape)
                    .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
            } else {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(item.comments.indices, id: \.self) { index in
                        let comment = item.comments[index]
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Text(TrackerPresentation.formattedAuthor(comment.author) ?? lang.t("Anonymous", zh: "匿名"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                Spacer(minLength: 4)
                                if let created = TrackerPresentation.formatTimestamp(comment.createdAt) {
                                    Text(created)
                                        .font(.caption2)
                                        .foregroundStyle(palette.secondary)
                                }
                            }
                            ChatMarkdownView(source: comment.body)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(palette.card, in: shape)
                        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
                    }
                }
            }
        }
    }

    private var launchConfigSection: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            Text(lang.t("Agent Thread Target", zh: "拉起目标与默认配置"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)

            VStack(alignment: .leading, spacing: 12) {
                // Target Host Selector
                HStack(spacing: 10) {
                    Text(lang.t("Host", zh: "目标主机"))
                        .font(.subheadline)
                        .foregroundStyle(palette.ink2)
                    Spacer(minLength: 8)
                    if hosts.isEmpty {
                        Text(lang.t("No hosts available", zh: "暂无可用主机"))
                            .font(.footnote)
                            .foregroundStyle(palette.need)
                    } else {
                        Menu {
                            ForEach(hosts) { host in
                                Button {
                                    Haptics.select()
                                    if selectedHostID != host.id {
                                        repoOptions = []
                                        selectedHostID = host.id
                                        selectedRepoPath = store.topology.projectsByHost[host.id]?.lazy.flatMap(\.worktrees).first?.path ?? ""
                                    }
                                } label: {
                                    HStack {
                                        Text(host.name)
                                        if host.id == selectedHostID {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill((selectedHost?.online ?? false) ? palette.okDot : palette.faint)
                                    .frame(width: 7, height: 7)
                                Image(systemName: selectedHost?.symbol(macName: store.macName) ?? "server.rack")
                                    .font(.caption)
                                Text(selectedHost?.name ?? lang.t("Select Host", zh: "选择主机"))
                                    .font(.subheadline.weight(.medium))
                                    .lineLimit(1)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.caption2)
                                    .foregroundStyle(palette.secondary)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .foregroundStyle(palette.ink)
                            .background(palette.fill, in: Capsule())
                        }
                    }
                }

                Divider().overlay(palette.line2)

                // Target Repo / Path Selector
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Text(lang.t("Repository", zh: "仓库路径"))
                            .font(.subheadline)
                            .foregroundStyle(palette.ink2)
                        Spacer(minLength: 8)
                        if !repoOptions.isEmpty {
                            Menu {
                                ForEach(repoOptions) { option in
                                    Button {
                                        Haptics.select()
                                        selectedRepoPath = option.path
                                    } label: {
                                        Text("\(option.title) — \(option.subtitle)")
                                    }
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "folder")
                                        .font(.caption)
                                    Text(lang.t("Choose Repo", zh: "选择项目"))
                                        .font(.caption.weight(.semibold))
                                    Image(systemName: "chevron.down")
                                        .font(.system(size: 9, weight: .bold))
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .foregroundStyle(palette.ink)
                                .background(palette.fill, in: Capsule())
                            }
                        }
                    }

                    TextField(
                        lang.t("/path/to/repository", zh: "输入或选择仓库绝对路径"),
                        text: $selectedRepoPath
                    )
                    .font(.caption.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                Divider().overlay(palette.line2)

                // Worktree Preference Toggle (pre-filled from AgentDefaultsLocalCache)
                VStack(alignment: .leading, spacing: 4) {
                    Toggle(isOn: $useWorktree) {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.caption)
                                .foregroundStyle(palette.ink2)
                            Text(lang.t("Prefer Isolated Worktree", zh: "默认使用独立 Worktree"))
                                .font(.subheadline)
                                .foregroundStyle(palette.ink)
                        }
                    }
                    .tint(palette.ink)

                    Text(
                        useWorktree
                            ? lang.t("Recommended: isolates changes on a dedicated branch without touching your main checkout.", zh: "推荐：自动新建隔离分支与 Worktree，不干扰当前主工作区。")
                            : lang.t("Default preference is current directory; you can still pick either launch button below.", zh: "当前偏好为直接在仓库目录打开；你仍可从下方任选启动方式。")
                    )
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
                }

                Divider().overlay(palette.line2)

                // Default Agent Badge
                HStack(spacing: 10) {
                    Text(lang.t("Agent", zh: "执行 Agent"))
                        .font(.subheadline)
                        .foregroundStyle(palette.ink2)
                    Spacer(minLength: 8)
                    HStack(spacing: 5) {
                        Image(systemName: "cpu")
                            .font(.caption2)
                        Text(defaultAgentDisplayName)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .foregroundStyle(palette.ink)
                    .background(palette.fill, in: Capsule())
                    .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                }
            }
            .padding(14)
            .background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        }
    }

    private var launchActionBar: some View {
        VStack(spacing: 8) {
            Button { Task { await launchThread(createWorktree: useWorktree) } } label: {
                launchLabel(createWorktree: useWorktree, tint: palette.onAccent)
            }
            .buttonStyle(PrimaryCapsuleStyle())

            Button { Task { await launchThread(createWorktree: !useWorktree) } } label: {
                launchLabel(createWorktree: !useWorktree, tint: palette.ink)
                .font(.body.weight(.semibold))
                .frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(canLaunch ? palette.ink : palette.secondary)
                .background(palette.card, in: Capsule())
                .overlay(Capsule().strokeBorder(canLaunch ? palette.ink.opacity(0.28) : palette.line, lineWidth: 1))
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .disabled(!canLaunch)
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .background(palette.background)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(palette.line)
                .frame(height: 0.5)
        }
    }

    private func launchLabel(createWorktree: Bool, tint: Color) -> some View {
        HStack(spacing: 8) {
            if launchingWorktreeChoice == createWorktree {
                ProgressView().controlSize(.small).tint(tint)
            } else {
                Image(systemName: createWorktree ? "arrow.triangle.branch" : "terminal")
                    .font(.subheadline.weight(.semibold))
            }
            Text(createWorktree
                ? lang.t("Create Worktree & Launch Agent", zh: "创建 Worktree 并拉起 Agent")
                : lang.t("Open Thread in Current Directory", zh: "在当前目录开线程"))
        }
    }

    private func launchErrorBanner(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.footnote)
                .foregroundStyle(palette.bad)
                .padding(.top, 2)
            Text(message)
                .font(.footnote)
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
        }
        .padding(12)
        .background(palette.badBackground, in: shape)
    }

    private func seedInitialTargetsIfNeeded() {
        guard !didSeedTargets else { return }
        didSeedTargets = true
        useWorktree = AgentDefaultsLocalCache.defaultWorktreeMode

        if let initialHostID = initialHostID?.trimmingCharacters(in: .whitespacesAndNewlines), !initialHostID.isEmpty {
            selectedHostID = initialHostID
        } else if let onlineHost = hosts.first(where: \.online) {
            selectedHostID = onlineHost.id
        } else if let firstHost = hosts.first {
            selectedHostID = firstHost.id
        }

        if let initialRepoPath = initialRepoPath?.trimmingCharacters(in: .whitespacesAndNewlines), !initialRepoPath.isEmpty {
            selectedRepoPath = initialRepoPath
        } else if let firstPath = store.topology.projectsByHost[selectedHostID]?.lazy.flatMap(\.worktrees).first?.path, !firstPath.isEmpty {
            selectedRepoPath = firstPath
        }
    }

    private func launchThread(createWorktree: Bool) async {
        guard canLaunch else { return }
        Haptics.tap()
        launchingWorktreeChoice = createWorktree
        launchError = nil
        defer { launchingWorktreeChoice = nil }

        let agentParam: String? = defaultAgentRaw.isEmpty ? nil : defaultAgentRaw
        do {
            let result = try await store.launchTrackerThread(
                hostID: selectedHostID,
                repoPath: trimmedRepoPath,
                item: item,
                createWorktree: createWorktree,
                agent: agentParam
            )
            if result.launchError == nil { Haptics.success() } else { Haptics.warning() }
            dismiss()
            if let onOpenThread {
                onOpenThread(result.sessionId, result.launchError)
            } else {
                MoshiDeepLinkRouter.shared.enqueueLaunchedSession(id: result.sessionId, launchError: result.launchError)
            }
        } catch is CancellationError {
            return
        } catch {
            launchError = error.localizedDescription
            Haptics.warning()
        }
    }
}
