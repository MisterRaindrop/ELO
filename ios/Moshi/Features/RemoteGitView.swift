import SwiftUI
import MoshiCore

struct RemoteGitView: View {
    let hostID: String
    var initialPath = ""
    var onOpenThread: ((String, String?) -> Void)? = nil
    @Environment(WorkspaceStore.self) private var store
    @State private var path = ""
    @State private var inspectedPath = ""
    @State private var inspection = GitInspection()
    @State private var historyRef = ""
    @State private var section: GitSection = .changes
    @State private var loading = false
    @State private var error: String?
    @State private var historyLoadFailed = false
    @State private var activeActionSheet: GitWriteAction?
    @State private var actionNotice: String?
    @State private var pullRequests: [RemotePullRequestSummary] = []
    @State private var loadingPRs = false
    @State private var prError: String?
    @State private var issues: [RemoteGitHubIssue] = []
    @State private var loadingIssues = false
    @State private var issuesError: String?
    @State private var commentsPR: RemotePullRequestSummary?

    private enum GitSection: Hashable { case changes, history, pullRequests, issues }
    private enum GitWriteAction: String, Identifiable {
        case commit, pullRequest, branches, worktrees, trackers, prBabysit
        var id: String { rawValue }
    }
    private var status: GitInspectPayload? { inspection.payload }
    private var repository: String? { status?.repositoryPath }
    private var changes: [JSONValue] { status?.changes ?? [] }

    var body: some View {
        List {
            Section {
                HStack {
                    TextField("仓库绝对路径", text: $path)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .submitLabel(.go).onSubmit { Task { await load() } }
                        .accessibilityIdentifier("gitPath")
                    if !path.isEmpty {
                        Button("清空仓库路径", systemImage: "xmark.circle.fill") { path = "" }
                            .labelStyle(.iconOnly).foregroundStyle(.secondary).accessibilityIdentifier("gitClear")
                    }
                    Button("读取仓库", systemImage: "arrow.clockwise") { Task { await load() } }
                        .labelStyle(.iconOnly).disabled(path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("gitLoad")
                }.buttonStyle(.borderless).disabled(loading)
                if let repository {
                    HStack {
                        Text((repository as NSString).lastPathComponent).font(.subheadline.weight(.medium)).lineLimit(1)
                        Spacer()
                        if status?.detached == true {
                            Label("分离 HEAD", systemImage: "arrow.triangle.branch").font(.caption).foregroundStyle(.secondary)
                        } else if let branch = status?.branch {
                            if RemoteGitActionsClient.canManageBranches(store: store, hostID: hostID) {
                                Button {
                                    activeActionSheet = .branches
                                } label: {
                                    HStack(spacing: 4) {
                                        Label(branch, systemImage: "arrow.triangle.branch")
                                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
                                    }
                                    .font(.caption).padding(.horizontal, 8).padding(.vertical, 5)
                                    .background(.quaternary, in: .capsule)
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("gitBranch")
                            } else {
                                Label(branch, systemImage: "arrow.triangle.branch")
                                    .font(.caption).padding(6).background(.quaternary, in: .capsule)
                                    .accessibilityIdentifier("gitBranch")
                            }
                        }
                    }
                    Picker("Git", selection: $section) {
                        Text("更改 (\(changes.count))").tag(GitSection.changes)
                        Text("提交历史").tag(GitSection.history)
                        if RemoteGitActionsClient.canListPRs(store: store, hostID: hostID) {
                            Text("PR").tag(GitSection.pullRequests)
                        }
                        if store.supports(command: "remote-git:issues", forHostID: hostID) {
                            Text("Issues").tag(GitSection.issues)
                        }
                    }.pickerStyle(.segmented)
                    .onChange(of: section) { _, next in
                        if next == .pullRequests, pullRequests.isEmpty, !loadingPRs {
                            Task { await loadPullRequests(repository: repository) }
                        } else if next == .issues, issues.isEmpty, !loadingIssues {
                            Task { await loadIssues(repository: repository) }
                        }
                    }
                }
            }
            if loading { ProgressView() }
            if let actionNotice {
                Label(actionNotice, systemImage: "checkmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(.green)
            }
            if let error { ErrorText(text: error) }
            if historyLoadFailed && !historyRef.isEmpty {
                Button("查看全部分支并重试", systemImage: "arrow.clockwise") { historyRef = "" }
                    .disabled(loading).accessibilityIdentifier("gitResetHistory")
            }
            if let repository {
                switch section {
                case .changes: changeSections(repository: repository)
                case .history: history(repository: repository)
                case .pullRequests: pullRequestsSection(repository: repository)
                case .issues:
                    GitHubIssuesSectionView(
                        hostID: hostID,
                        repository: repository,
                        issues: issues,
                        loading: loadingIssues,
                        error: issuesError,
                        onOpenThread: openLaunchedThread,
                        onReload: { Task { await loadIssues(repository: repository) } },
                        onDispatchToAgent: { prompt in dispatchPromptToAgent(prompt) }
                    )
                }
            } else if status?.directory != nil {
                Text("此目录不在 Git 仓库中。").foregroundStyle(.secondary)
            }
        }
        .navigationTitle("Git").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let repository {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if store.capabilities.contains("mobile:pr-watch-list") || store.capabilities.contains("mobile:pr-distill") {
                        PrBabysitToolbarButton(style: .icon) {
                            activeActionSheet = .prBabysit
                        }
                    }
                    if store.capabilities.contains("mobile:tracker-sources") {
                        Button {
                            activeActionSheet = .trackers
                        } label: {
                            Image(systemName: "tray.full")
                        }
                        .accessibilityLabel("多平台 Issue / PR / MR")
                    }
                    if RemoteGitActionsClient.canCommit(store: store, hostID: hostID)
                        || RemoteGitActionsClient.canPush(store: store, hostID: hostID)
                        || RemoteGitActionsClient.canCreatePR(store: store, hostID: hostID) {
                        Menu {
                            if store.capabilities.contains("mobile:pr-watch-list") || store.capabilities.contains("mobile:pr-distill") {
                                Button("PR 盯梢与知识沉淀…", systemImage: "eye") {
                                    activeActionSheet = .prBabysit
                                }
                            }
                            if store.capabilities.contains("mobile:tracker-sources") {
                                Button("多平台 Issue / PR / MR…", systemImage: "tray.full") {
                                    activeActionSheet = .trackers
                                }
                                Divider()
                            }
                            if RemoteGitActionsClient.canCommit(store: store, hostID: hostID) {
                                Button("提交变更 (Commit)") { activeActionSheet = .commit }
                            }
                            if RemoteGitActionsClient.canPush(store: store, hostID: hostID) {
                                Button("推送分支 (Push)") { Task { await pushBranch(repository: repository) } }
                            }
                            if RemoteGitActionsClient.canCreatePR(store: store, hostID: hostID) {
                                Button("创建 PR") { activeActionSheet = .pullRequest }
                            }
                            if store.supports(command: "remote-git:worktrees", forHostID: hostID) {
                                Divider()
                                Button("Worktree 管理", systemImage: "folder.badge.plus") {
                                    activeActionSheet = .worktrees
                                }
                            }
                        } label: {
                            MoshiGitIcon(kind: .prOpen, size: 17)
                        }
                        .accessibilityLabel("Git 操作")
                    }
                }
            }
        }
        .sheet(item: $activeActionSheet) { action in
            if let repository {
                switch action {
                case .commit:
                    RemoteGitCommitSheet(hostID: hostID, repository: repository, changeCount: changes.count) { message in
                        actionNotice = message
                        Task { await load() }
                    }
                case .pullRequest:
                    RemoteGitCreatePRSheet(
                        hostID: hostID,
                        repository: repository,
                        defaultTitle: inspection.commits.first?.subject ?? status?.branch ?? ""
                    ) { message in
                        actionNotice = message
                    }
                case .branches:
                    RemoteGitBranchesSheet(hostID: hostID, repository: repository) { message in
                        actionNotice = message
                        Task { await load() }
                    }
                case .worktrees:
                    WorktreeManagerSheet(hostID: hostID, repoPath: repository) { newPath, branch, _, launchedSessionID in
                        actionNotice = "已创建 Worktree \(branch)"
                        if let launchedSessionID {
                            MoshiDeepLinkRouter.shared.enqueue(.session(id: launchedSessionID))
                        } else {
                            MoshiDeepLinkRouter.shared.enqueue(.newTask(hostID: hostID, worktreePath: newPath, prompt: nil))
                        }
                    }
                case .trackers:
                    NavigationStack {
                        MultiPlatformTrackerView(hostID: hostID, repoPath: repository) { launchedSessionID, launchError in
                            activeActionSheet = nil
                            openLaunchedThread(id: launchedSessionID, error: launchError)
                        }
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("关闭") { activeActionSheet = nil }
                            }
                        }
                    }
                case .prBabysit:
                    PrBabysitAndDistillSheet(
                        hostID: hostID,
                        repositoryPath: repository,
                        defaultBranch: status?.branch ?? "",
                        defaultPrNumber: pullRequests.first?.number,
                        defaultPrTitle: pullRequests.first?.title ?? inspection.commits.first?.subject ?? ""
                    )
                }
            }
        }
        .sheet(item: $commentsPR) { pr in
            if let repository {
                PRCommentsSheet(hostID: hostID, repository: repository, pr: pr, onOpenThread: openLaunchedThread) { prompt in
                    dispatchPromptToAgent(prompt)
                }
            }
        }
        .task {
            if inspectedPath.isEmpty && !initialPath.isEmpty { path = initialPath; await load() }
        }
        .refreshable { if !path.isEmpty { await load() } }
    }

    private func pushBranch(repository: String) async {
        guard !loading else { return }
        loading = true
        error = nil
        actionNotice = nil
        defer { loading = false }
        do {
            let result = try await RemoteGitActionsClient.push(store: store, hostID: hostID, path: repository, setUpstream: true)
            actionNotice = "已推送分支 \(result.branch)"
            Haptics.success()
            loading = false
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func openLaunchedThread(id: String, error: String?) {
        if let onOpenThread {
            onOpenThread(id, error)
        } else {
            MoshiDeepLinkRouter.shared.enqueueLaunchedSession(id: id, launchError: error)
        }
    }

    private func setFileStaged(repository: String, filePath: String, staged: Bool) async {
        error = nil
        actionNotice = nil
        do {
            try await RemoteGitActionsClient.setFileStaged(store: store, hostID: hostID, path: repository, filePath: filePath, staged: staged)
            actionNotice = staged ? "已暂存 \(filePath)" : "已取消暂存 \(filePath)"
            Haptics.select()
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func discardFile(repository: String, filePath: String, untracked: Bool) async {
        error = nil
        actionNotice = nil
        do {
            try await RemoteGitActionsClient.discardFile(store: store, hostID: hostID, path: repository, filePath: filePath, untracked: untracked)
            actionNotice = "已还原 \(filePath)"
            Haptics.warning()
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func loadPullRequests(repository: String) async {
        guard !loadingPRs else { return }
        loadingPRs = true
        prError = nil
        defer { loadingPRs = false }
        do {
            let result = try await RemoteGitActionsClient.fetchPullRequests(store: store, hostID: hostID, path: repository, state: "open")
            guard !Task.isCancelled, self.repository == repository else { return }
            pullRequests = result
        } catch {
            guard !Task.isCancelled, self.repository == repository else { return }
            prError = error.localizedDescription
        }
    }

    private func mergePullRequest(repository: String, number: Int, method: String) async {
        error = nil
        actionNotice = nil
        do {
            _ = try await RemoteGitActionsClient.mergePullRequest(store: store, hostID: hostID, path: repository, number: number, method: method)
            actionNotice = "已合并 PR #\(number)"
            Haptics.success()
            await loadPullRequests(repository: repository)
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }

    @ViewBuilder
    private func pullRequestsSection(repository: String) -> some View {
        Section {
            if loadingPRs && pullRequests.isEmpty {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("正在读取 PR 列表…").foregroundStyle(.secondary)
                }
            } else if let prError {
                ErrorText(text: prError)
                Button("重试", systemImage: "arrow.clockwise") {
                    Task { await loadPullRequests(repository: repository) }
                }
            } else if pullRequests.isEmpty {
                Text("当前没有 Open Pull Request").foregroundStyle(.secondary)
            } else {
                ForEach(pullRequests) { pr in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            MoshiGitIcon(kind: prGlyph(for: pr), size: 15, tint: prTint(for: pr))
                            Text("#\(pr.number)").font(.caption.monospacedDigit().weight(.semibold)).foregroundStyle(.secondary)
                            Text(pr.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                        }
                        HStack(spacing: 8) {
                            Text("\(pr.headRefName) → \(pr.baseRefName)")
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Spacer()
                            GitChangeCounts(additions: pr.additions, deletions: pr.deletions)
                        }
                        HStack(spacing: 12) {
                            if !pr.author.isEmpty {
                                Text(pr.author).font(.caption2).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if store.supports(command: "remote-git:pr-comments", forHostID: hostID) {
                                Button("评论") { commentsPR = pr }
                                    .font(.caption.weight(.medium))
                                    .buttonStyle(.borderless)
                            }
                            if let url = pr.url {
                                Link("打开", destination: url).font(.caption.weight(.medium))
                            }
                            if RemoteGitActionsClient.canMergePR(store: store, hostID: hostID), pr.state.uppercased() == "OPEN" {
                                Menu("合并") {
                                    Button("Squash & Merge") { Task { await mergePullRequest(repository: repository, number: pr.number, method: "squash") } }
                                    Button("Merge Commit") { Task { await mergePullRequest(repository: repository, number: pr.number, method: "merge") } }
                                    Button("Rebase & Merge") { Task { await mergePullRequest(repository: repository, number: pr.number, method: "rebase") } }
                                }
                                .font(.caption.weight(.semibold))
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
    }

    private func prGlyph(for pr: RemotePullRequestSummary) -> MoshiGitGlyph {
        if pr.isDraft { return .prDraft }
        switch pr.state.uppercased() {
        case "MERGED": return .prMerged
        case "CLOSED": return .prClosed
        default: return .prOpen
        }
    }

    private func prTint(for pr: RemotePullRequestSummary) -> Color {
        if pr.isDraft { return .secondary }
        switch pr.state.uppercased() {
        case "MERGED": return .purple
        case "CLOSED": return .red
        default: return .green
        }
    }

    @ViewBuilder private func changeSections(repository: String) -> some View {
        changeGroup("已暂存", values: inspection.staged, statusKey: "indexStatus", scope: "staged", repository: repository)
        changeGroup("未暂存", values: inspection.unstaged, statusKey: "worktreeStatus", scope: "unstaged", repository: repository)
        changeGroup("未跟踪", values: inspection.untracked, statusKey: "indexStatus", scope: "untracked", repository: repository)
        if changes.isEmpty { Text("工作区干净").foregroundStyle(.secondary) }
    }

    @ViewBuilder private func changeGroup(_ title: String, values: [JSONValue], statusKey: String, scope: String, repository: String) -> some View {
        if !values.isEmpty {
            Section(title) {
                ForEach(values, id: \.gitPath) { item in
                    NavigationLink {
                        GitDiffView(hostID: hostID, repository: repository, file: item, scope: scope)
                    } label: {
                        GitFileRow(file: item, status: scope == "untracked" ? "??" : item[statusKey].string ?? "")
                    }
                    .accessibilityIdentifier("gitChange.\(item.gitPath)")
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if RemoteGitActionsClient.canStageOrDiscard(store: store, hostID: hostID) {
                            if scope == "staged" {
                                Button("取消暂存") {
                                    Task { await setFileStaged(repository: repository, filePath: item.gitPath, staged: false) }
                                }
                                .tint(.orange)
                            } else {
                                Button("暂存") {
                                    Task { await setFileStaged(repository: repository, filePath: item.gitPath, staged: true) }
                                }
                                .tint(.green)
                                Button("还原", role: .destructive) {
                                    Task { await discardFile(repository: repository, filePath: item.gitPath, untracked: scope == "untracked") }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func history(repository: String) -> some View {
        if status?.branches?.isEmpty == false || !historyRef.isEmpty {
            Picker("查看分支", selection: $historyRef) {
                Text("全部分支").tag("")
                ForEach(status?.branches ?? [], id: \.self) { name in
                    Text(name.replacingOccurrences(of: "refs/heads/", with: "").replacingOccurrences(of: "refs/remotes/", with: "")).tag(name)
                }
            }
            .onChange(of: historyRef) { _, _ in
                Task { await load() }
            }.disabled(loading).accessibilityIdentifier("gitHistoryBranch")
        }
        let graph = inspection.rows
        let laneCount = inspection.laneCount
        let laneStep = min(12, 104 / CGFloat(max(1, laneCount - 1)))
        let laneWidth = CGFloat(laneCount - 1) * laneStep + 18
        Section {
            ForEach(graph) { row in
                Group {
                    if let commit = row.commit {
                        NavigationLink {
                            RemoteCommitView(hostID: hostID, repository: repository, commit: commit, remoteRefs: inspection.remoteRefs)
                        } label: {
                            GitGraphRow(row: row, head: inspection.head, width: laneWidth, step: laneStep) {
                                GitCommitLabel(commit: commit, remoteRefs: inspection.remoteRefs)
                            }
                        }.accessibilityIdentifier("gitCommit.\(commit.subject)")
                    } else {
                        Button { section = .changes } label: {
                            GitGraphRow(row: row, head: inspection.head, width: laneWidth, step: laneStep) {
                                Text("未提交的更改 (\(changes.count))").font(.subheadline.weight(.semibold))
                            }
                        }.buttonStyle(.plain)
                    }
                }
                .listRowInsets(EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 12))
                .listRowSeparator(.hidden)
            }
            if status?.hasMoreCommits == true && !historyLoadFailed {
                Button("加载更多提交") { Task { await load(more: true) } }.disabled(loading)
            } else if graph.isEmpty && !loading {
                Text("暂无提交").foregroundStyle(.secondary)
            }
        }
    }

    private func loadIssues(repository: String) async {
        guard !loadingIssues else { return }
        loadingIssues = true
        issuesError = nil
        defer { loadingIssues = false }
        do {
            let result = try await RemoteWorkspaceToolsClient.listIssues(store: store, hostID: hostID, path: repository)
            guard !Task.isCancelled, self.repository == repository else { return }
            issues = result
        } catch {
            guard !Task.isCancelled, self.repository == repository else { return }
            issuesError = error.localizedDescription
        }
    }

    private func dispatchPromptToAgent(_ prompt: String) {
        Task {
            if let sessionID = DiffReviewBridge.shared.activeSessionID,
               let activeHostID = DiffReviewBridge.shared.activeHostID,
               !store.isFederated || activeHostID == hostID,
               store.supports(command: "mobile:session-chat", forSessionID: sessionID),
               store.supports(command: "mobile:session-chat-send", forSessionID: sessionID),
               let transcript = try? await store.command("mobile:session-chat", input: [
                   "hostId": .string(activeHostID),
                   "sessionId": .string(sessionID),
                   "cursor": .string(#"{"positionOnly":true}"#)
               ]),
               transcript["available"].bool,
               let identity = transcript["identity"].string, !identity.isEmpty,
               let sequence = transcript["sequence"].number,
               let receipt = try? await store.command("mobile:session-chat-send", input: [
                   "hostId": .string(activeHostID),
                   "sessionId": .string(sessionID),
                   "identity": .string(identity),
                   "sequence": .number(sequence),
                   "text": .string(prompt)
               ]),
               receipt["sent"].bool {
                actionNotice = "已派发到当前 Agent 会话"
                MoshiHaptics.play(.buildSucceeded)
                return
            }
            UIPasteboard.general.string = prompt
            actionNotice = "已复制任务指令，可在任意会话直接粘贴派发"
            MoshiHaptics.play(.selection)
        }
    }

    private func load(more: Bool = false) async {
        guard !loading else { return }
        let directory = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !directory.isEmpty else { return }
        loading = true
        error = nil
        historyLoadFailed = false
        defer { loading = false }
        let append = more && directory == inspectedPath
        if directory != inspectedPath {
            historyRef = ""
            inspection = GitInspection()
            issues = []
            pullRequests = []
            issuesError = nil
            prError = nil
            commentsPR = nil
            section = .changes
        }
        let historyOffset = append ? inspection.offset : 0
        let connection = store.connectionGeneration
        let ref = historyRef
        do {
            var input: [String: JSONValue] = [
                "hostId": .string(hostID), "directory": .string(directory), "historyOffset": .number(Double(historyOffset))
            ]
            if !ref.isEmpty { input["historyRef"] = .string(ref) }
            let payload = try await store.command("remote-git:inspect", input: .object(input), as: GitInspectPayload.self)
            let updated = try await GitInspection.prepare(payload, appending: append ? inspection : nil, filtered: !ref.isEmpty)
            guard !Task.isCancelled, connection == store.connectionGeneration, ref == historyRef else { return }
            inspection = updated
            inspectedPath = directory
        } catch {
            if !Task.isCancelled {
                self.error = error.localizedDescription
                historyLoadFailed = !append
            }
        }
    }
}

extension JSONValue {
    var gitPath: String { self["path"].string ?? "文件" }
}

private struct GitFileRow: View {
    let file: JSONValue
    let status: String

    private var color: Color {
        switch status.first {
        case "A": .green
        case "D": .red
        case "R", "C": .purple
        case "?", nil: .secondary
        default: .orange
        }
    }

    var body: some View {
        let name = (file.gitPath as NSString).lastPathComponent
        let directory = (file.gitPath as NSString).deletingLastPathComponent
        HStack(spacing: 10) {
            MoshiFileTypeIcon(path: name, size: 22)
            Text(status).font(.caption.monospaced().weight(.bold))
                .frame(minWidth: 23).padding(4).foregroundStyle(color)
                .background(color.opacity(0.12), in: .rect(cornerRadius: 5))
            VStack(alignment: .leading, spacing: 2) {
                Text(name).lineLimit(1)
                if !directory.isEmpty { Text(directory).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                if let original = file["originalPath"].string {
                    Text("原路径 \(original)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if let added = file["additions"].number, let removed = file["deletions"].number {
                GitChangeCounts(additions: Int(added), deletions: Int(removed))
            } else if file["isBinary"].bool { Text("二进制").font(.caption2).foregroundStyle(.secondary) }
        }
    }
}

struct GitChangeCounts: View {
    let additions: Int
    let deletions: Int
    var body: some View {
        HStack(spacing: 5) {
            Text("+\(additions)").foregroundStyle(.green)
            Text("−\(deletions)").foregroundStyle(.red)
        }.font(.caption.monospacedDigit().weight(.medium)).fixedSize()
    }
}

private struct GitCommitLabel: View {
    let commit: GitGraphCommit
    let remoteRefs: Set<String>
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            GitRefPills(refs: commit.refs, remoteRefs: remoteRefs)
            Text(commit.subject).font(.subheadline.weight(.semibold)).lineLimit(2)
            HStack(spacing: 6) {
                Text(commit.authorName).lineLimit(1)
                if let date = try? Date(commit.authoredAt, strategy: .iso8601) {
                    Text(date, format: .relative(presentation: .named)).lineLimit(1)
                }
                Text(commit.shortHash).monospaced().fixedSize()
            }.font(.caption2).foregroundStyle(.secondary)
        }
    }
}

private struct GitRefPills: View {
    let refs: [String]
    let remoteRefs: Set<String>
    var body: some View {
        if !refs.isEmpty {
            FlowRow(spacing: 4) {
                ForEach(refs, id: \.self) { ref in
                    let color: Color = ref.hasPrefix("HEAD") ? .blue
                        : ref.hasPrefix("tag: ") ? .purple : remoteRefs.contains(ref) ? .teal : .orange
                    Text(ref).font(.caption2.monospaced().weight(.medium)).lineLimit(1)
                        .padding(.horizontal, 5).padding(.vertical, 2)
                        .foregroundStyle(color).background(color.opacity(0.12), in: .rect(cornerRadius: 4))
                }
            }
        }
    }
}

private struct GitGraphRow<Content: View>: View {
    let row: GitInspection.GraphRow
    let head: String?
    let width: CGFloat
    let step: CGFloat
    @ViewBuilder let content: () -> Content

    private let colors: [Color] = [.blue, .orange, .teal, .purple, .pink, .indigo, .green]
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        content()
            .foregroundStyle(.primary)
            .padding(.vertical, 8)
            .frame(minHeight: 54, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, width)
            .overlay(alignment: .leading) {
                Canvas { context, size in
                    let center = size.height / 2
                    func x(_ lane: Int) -> CGFloat { 7 + CGFloat(lane) * step }
                    for segment in row.segments {
                        let start = CGPoint(x: x(segment.from), y: segment.position == .outgoing ? center : 0)
                        let end = CGPoint(x: x(segment.to), y: segment.position == .incoming ? center : size.height)
                        let midpoint = (start.y + end.y) / 2
                        var path = Path()
                        path.move(to: start)
                        path.addCurve(to: end, control1: CGPoint(x: start.x, y: midpoint), control2: CGPoint(x: end.x, y: midpoint))
                        context.stroke(path, with: .color(segment.dashed ? .secondary : colors[segment.colorIndex % colors.count]),
                                       style: StrokeStyle(lineWidth: 1.5, dash: segment.dashed ? [3, 2] : []))
                    }
                    let isHead = row.commit != nil && row.commit?.hash == head
                    let color = colors[row.colorIndex % colors.count]
                    let node = CGRect(x: x(row.lane) - 3.5, y: center - 3.5, width: 7, height: 7)
                    if row.commit == nil {
                        context.fill(Path(ellipseIn: node), with: .color(palette.background))
                        context.stroke(Path(ellipseIn: node), with: .color(.secondary), lineWidth: 1.5)
                    } else {
                        if isHead { context.stroke(Path(ellipseIn: node.insetBy(dx: -2.5, dy: -2.5)), with: .color(color), lineWidth: 1.5) }
                        context.fill(Path(ellipseIn: node), with: .color(color))
                    }
                }.frame(width: width).accessibilityHidden(true).allowsHitTesting(false)
            }
    }
}

private struct RemoteCommitView: View {
    let hostID: String
    let repository: String
    let commit: GitGraphCommit
    let remoteRefs: Set<String>
    @Environment(WorkspaceStore.self) private var store
    @State private var details: JSONValue?
    @State private var message = ""
    @State private var error: String?
    @State private var retry = 0

    var body: some View {
        List {
            Section {
                Text(commit.subject).font(.title3.weight(.semibold)).textSelection(.enabled)
                GitRefPills(refs: commit.refs, remoteRefs: remoteRefs)
                LabeledContent("作者", value: commit.authorName)
                if let date = try? Date(commit.authoredAt, strategy: .iso8601) {
                    LabeledContent("时间") { Text(date, format: .dateTime.year().month().day().hour().minute()) }
                }
                LabeledContent("提交") { Text(commit.hash).font(.caption.monospaced()).textSelection(.enabled) }
                if !commit.parentHashes.isEmpty {
                    LabeledContent("父提交") {
                        Text(commit.parentHashes.joined(separator: "\n")).font(.caption.monospaced()).textSelection(.enabled)
                    }
                }
            }
            if let details {
                if !message.isEmpty { Section("提交消息") { Text(message).textSelection(.enabled) } }
                if details["truncated"].bool { Text("提交消息已截断").font(.caption).foregroundStyle(.secondary) }
                Section("修改文件") {
                    ForEach(details["files"].array, id: \.gitPath) { file in
                        NavigationLink {
                            GitDiffView(hostID: hostID, repository: repository, file: file, revision: commit.hash)
                        } label: {
                            GitFileRow(file: file, status: file["status"].string ?? "")
                        }.accessibilityIdentifier("gitCommitFile.\(file.gitPath)")
                    }
                    if details["files"].array.isEmpty { Text("无文件更改").foregroundStyle(.secondary) }
                }
            } else if let error {
                ErrorText(text: error)
                Button("重试") { retry += 1 }
            } else { ProgressView() }
        }
        .navigationTitle("提交详情").navigationBarTitleDisplayMode(.inline)
        .task(id: retry) {
            error = nil
            do {
                let result = try await store.command("remote-git-commit:read",
                                                  input: ["hostId": .string(hostID), "repositoryPath": .string(repository), "revision": .string(commit.hash)])
                let text = await GitInspection.message(from: result["content"].string)
                try Task.checkCancellation()
                message = text
                details = result
            } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }
}
