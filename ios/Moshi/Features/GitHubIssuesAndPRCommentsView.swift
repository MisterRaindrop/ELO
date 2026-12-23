import SwiftUI
import MoshiCore

/// Browse GitHub Issues for a repository and dispatch any issue directly to an Agent session.
struct GitHubIssuesSectionView: View {
    var hostID: String? = nil
    let repository: String
    let issues: [RemoteGitHubIssue]
    let loading: Bool
    let error: String?
    let onOpenThread: (String, String?) -> Void
    let onReload: () -> Void
    let onDispatchToAgent: (String) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var selectedIssue: RemoteGitHubIssue?
    @State private var launchingIssueNumber: Int?
    @State private var launchError: String?

    var body: some View {
        Section {
            if let launchError {
                ErrorText(text: launchError)
            }
            if loading && issues.isEmpty {
                ProgressView()
            } else if let error {
                VStack(alignment: .leading, spacing: 8) {
                    ErrorText(text: error)
                    Button("重试", action: onReload).font(.footnote)
                }
            } else if issues.isEmpty {
                Text("当前没有 Open Issue。").foregroundStyle(palette.secondary)
            } else {
                ForEach(issues) { issue in
                    VStack(alignment: .leading, spacing: 8) {
                        Button {
                            selectedIssue = issue
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                MoshiGitIcon(kind: .issue, size: 16)
                                    .foregroundStyle(palette.ink)
                                    .padding(.top, 2)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("#\(issue.number) \(issue.title)")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(palette.ink)
                                        .multilineTextAlignment(.leading)
                                    HStack(spacing: 6) {
                                        if !issue.author.isEmpty {
                                            Text("@\(issue.author)")
                                                .font(.caption2)
                                                .foregroundStyle(palette.secondary)
                                        }
                                        ForEach(issue.labels.prefix(3), id: \.self) { label in
                                            Text(label)
                                                .font(.caption2)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(palette.fill, in: Capsule())
                                                .foregroundStyle(palette.secondary)
                                        }
                                    }
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption2)
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                        .buttonStyle(.plain)

                        HStack(spacing: 8) {
                            Spacer()
                            if let hostID, SessionHandoffClient.supportsIssueLaunch(store) {
                                Button {
                                    Task { await launchDedicatedThread(hostID: hostID, issue: issue) }
                                } label: {
                                    if launchingIssueNumber == issue.number {
                                        ProgressView().controlSize(.mini)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 5)
                                    } else {
                                        Label("开新线程", systemImage: "arrow.triangle.branch")
                                            .font(.caption.weight(.semibold))
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 5)
                                            .background(palette.fill, in: Capsule())
                                            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.6))
                                            .foregroundStyle(palette.ink)
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(launchingIssueNumber != nil)
                            }
                            Button {
                                MoshiHaptics.play(.send)
                                onDispatchToAgent(RemoteWorkspaceToolsClient.buildIssueDispatchPrompt(issue: issue))
                            } label: {
                                Label("派给 Agent 修复", systemImage: "paperplane.fill")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(palette.ink, in: Capsule())
                                    .foregroundStyle(palette.background)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        } header: {
            HStack {
                Text("Issues (\(issues.count))")
                Spacer()
                Button("刷新", action: onReload)
                    .font(.caption)
                    .textCase(nil)
            }
        }
        .sheet(item: $selectedIssue) { issue in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let launchError { ErrorText(text: launchError) }
                        HStack(spacing: 8) {
                            MoshiGitIcon(kind: .issue, size: 18)
                            Text("#\(issue.number) · \(issue.state.uppercased())")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.secondary)
                            Spacer()
                            if !issue.author.isEmpty {
                                Text("@\(issue.author)")
                                    .font(.caption)
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                        Text(issue.title)
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(palette.ink)
                        if !issue.labels.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 6) {
                                    ForEach(issue.labels, id: \.self) { label in
                                        Text(label)
                                            .font(.caption2.weight(.medium))
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(palette.fill, in: Capsule())
                                    }
                                }
                            }
                        }
                        Divider()
                        if !issue.body.contains(where: { !$0.isWhitespace }) {
                            Text("（无正文描述）").foregroundStyle(palette.secondary)
                        } else {
                            ChatMarkdownView(source: issue.body)
                        }
                    }
                    .padding(16)
                }
                .background(palette.background)
                .navigationTitle("Issue #\(issue.number)")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { selectedIssue = nil }.disabled(launchingIssueNumber != nil)
                    }
                    ToolbarItemGroup(placement: .confirmationAction) {
                        if let hostID, SessionHandoffClient.supportsIssueLaunch(store) {
                            Button {
                                Task { await launchDedicatedThread(hostID: hostID, issue: issue) }
                            } label: {
                                Label("开新线程", systemImage: "arrow.triangle.branch")
                            }
                            .disabled(launchingIssueNumber != nil)
                        }
                        Button {
                            MoshiHaptics.play(.send)
                            let prompt = RemoteWorkspaceToolsClient.buildIssueDispatchPrompt(issue: issue)
                            selectedIssue = nil
                            onDispatchToAgent(prompt)
                        } label: {
                            Label("派给 Agent", systemImage: "paperplane.fill")
                        }
                        .disabled(launchingIssueNumber != nil)
                    }
                }
            }
            .interactiveDismissDisabled(launchingIssueNumber != nil)
        }
    }

    private func launchDedicatedThread(hostID: String, issue: RemoteGitHubIssue) async {
        guard launchingIssueNumber == nil else { return }
        launchingIssueNumber = issue.number
        launchError = nil
        defer { launchingIssueNumber = nil }
        do {
            let response = try await SessionHandoffClient.launchIssueThread(
                store: store,
                hostID: hostID,
                directory: repository,
                kind: "issue",
                number: issue.number,
                title: issue.title,
                body: issue.body,
                createWorktree: true
            )
            MoshiHaptics.play(.send)
            selectedIssue = nil
            onOpenThread(response.sessionId, response.launchError)
        } catch {
            launchError = error.localizedDescription
            MoshiHaptics.play(.errorOrAbort)
        }
    }
}

/// Sheet displaying review comments for a specific Pull Request with 1-tap dispatch to Agent.
struct PRCommentsSheet: View {
    let hostID: String
    let repository: String
    let pr: RemotePullRequestSummary
    let onOpenThread: (String, String?) -> Void
    let onDispatchToAgent: (String) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var comments: [RemotePRComment] = []
    @State private var loading = false
    @State private var launchingThread = false
    @State private var launchError: String?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let launchError { ErrorText(text: launchError) }
                if loading && comments.isEmpty {
                    ProgressView()
                } else if let error {
                    ErrorText(text: error)
                } else if comments.isEmpty {
                    Text("此 PR 暂无 Review 评论。").foregroundStyle(palette.secondary)
                } else {
                    ForEach(comments) { comment in
                        PRCommentRow(comment: comment) {
                            MoshiHaptics.play(.send)
                            onDispatchToAgent(RemoteWorkspaceToolsClient.buildPRCommentDispatchPrompt(prNumber: pr.number, comment: comment))
                            dismiss()
                        }
                    }
                }
            }
            .navigationTitle("PR #\(pr.number) 评论")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }.disabled(launchingThread)
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if SessionHandoffClient.supportsIssueLaunch(store) {
                        Button {
                            Task { await launchPRThread() }
                        } label: {
                            if launchingThread {
                                ProgressView().controlSize(.small)
                            } else {
                                Label("开新线程处理", systemImage: "arrow.triangle.branch")
                            }
                        }
                        .disabled(launchingThread || loading)
                    }
                    Button {
                        Task { await load() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(loading)
                }
            }
            .task { await load() }
        }
        .interactiveDismissDisabled(launchingThread)
    }

    private func launchPRThread() async {
        guard !launchingThread else { return }
        launchingThread = true
        launchError = nil
        defer { launchingThread = false }
        do {
            let response = try await SessionHandoffClient.launchIssueThread(
                store: store,
                hostID: hostID,
                directory: repository,
                kind: "pr",
                number: pr.number,
                title: pr.title,
                comments: RemotePRComment.threadContext(comments),
                branch: pr.headRefName,
                createWorktree: false
            )
            MoshiHaptics.play(.send)
            dismiss()
            onOpenThread(response.sessionId, response.launchError)
        } catch {
            launchError = error.localizedDescription
            MoshiHaptics.play(.errorOrAbort)
        }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            let result = try await RemoteWorkspaceToolsClient.listPRComments(
                store: store,
                hostID: hostID,
                path: repository,
                number: pr.number
            )
            try Task.checkCancellation()
            comments = result
        } catch {
            guard !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
    }
}

extension RemotePRComment {
    var reviewLocation: String? {
        guard let path, !path.isEmpty else { return nil }
        return line.map { "\(path):\($0)" } ?? path
    }

    static func threadContext(_ comments: [Self]) -> [[String: String]] {
        comments.suffix(5).map { comment in
            let body = comment.reviewLocation.map { "\($0)\n\(comment.body)" } ?? comment.body
            return ["author": comment.author, "body": body]
        }
    }
}

private struct PRCommentRow: View {
    let comment: RemotePRComment
    let dispatch: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(comment.author.isEmpty ? "Reviewer" : "@\(comment.author)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Text(comment.kind == "review" ? "Review" : "评论")
                    .font(.caption2)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(palette.fill, in: Capsule())
                    .foregroundStyle(palette.secondary)
                Spacer()
            }
            if let location = comment.reviewLocation, !location.isEmpty {
                Text(location)
                    .font(.caption2.monospaced())
                    .foregroundStyle(palette.secondary)
            }
            Text(comment.body)
                .font(.footnote)
                .foregroundStyle(palette.ink)
            HStack {
                Spacer()
                Button(action: dispatch) {
                    Label("派给 Agent 修改", systemImage: "paperplane")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
        .padding(.vertical, 4)
    }
}
