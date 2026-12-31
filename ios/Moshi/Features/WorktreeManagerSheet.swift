import SwiftUI
import MoshiCore

/// Manage Git worktrees on the paired Mac: inspect active worktrees, create a new
/// worktree and optionally launch an Agent session directly inside it, or remove old ones.
struct WorktreeManagerSheet: View {
    let hostID: String
    let repoPath: String
    /// Called with the created worktree path, branch, selected agent, and optional launched session ID.
    var onLaunchAgent: ((_ worktreePath: String, _ branch: String, _ agent: String, _ sessionID: String?) -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var worktrees: [RemoteWorktreeItem] = []
    @State private var loading = false
    @State private var creating = false
    @State private var removingPath: String?
    @State private var error: String?
    @State private var notice: String?

    @State private var branchName = ""
    @State private var baseRef = "HEAD"
    @State private var selectedAgent = "claude"
    @State private var launchAfterCreate = true

    private let agentOptions: [(id: String, title: String)] = [
        ("claude", "Claude Code"),
        ("codex", "Codex"),
        ("gemini", "Gemini CLI"),
        ("opencode", "OpenCode"),
        ("antigravity", "Antigravity"),
    ]

    private var canCreateWorktree: Bool {
        !store.isRemote || store.supports(command: "remote-git:worktree-create", forHostID: hostID)
    }

    private var canRemoveWorktree: Bool {
        !store.isRemote || store.supports(command: "remote-git:worktree-remove", forHostID: hostID)
    }

    private var shouldLaunchAfterCreate: Bool {
        onLaunchAgent != nil && launchAfterCreate
    }

    var body: some View {
        NavigationStack {
            List {
                if let notice {
                    Label(notice, systemImage: "checkmark.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(.green)
                }
                if let error {
                    ErrorText(text: error)
                }

                Section {
                    TextField("新分支 / 任务名（如 feat/mobile-triage）", text: $branchName)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("基础分支 / Ref（默认 HEAD）", text: $baseRef)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if onLaunchAgent != nil {
                        Toggle("创建后直接启动 Agent", isOn: $launchAfterCreate)
                            .tint(.green)
                        if launchAfterCreate {
                            Picker("Agent", selection: $selectedAgent) {
                                ForEach(agentOptions, id: \.id) { opt in
                                    HStack(spacing: 8) {
                                        MoshiAgentBrandIcon(agentType: opt.id, size: 15)
                                        Text(opt.title)
                                    }
                                    .tag(opt.id)
                                }
                            }
                        }
                    }
                    Button {
                        Task { await createWorktree() }
                    } label: {
                        HStack {
                            Spacer()
                            if creating {
                                ProgressView().controlSize(.small)
                            } else {
                                Label(
                                    shouldLaunchAfterCreate ? "新建 Worktree 并拉起 Agent" : "新建 Worktree",
                                    systemImage: "plus.rectangle.on.folder"
                                )
                                .font(.subheadline.weight(.semibold))
                            }
                            Spacer()
                        }
                    }
                    .disabled(creating || !canCreateWorktree || branchName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } header: {
                    Text("新建并行 Worktree")
                } footer: {
                    Text(canCreateWorktree
                        ? "会在当前仓库同级目录创建独立 Worktree，互不干扰正在运行的会话。"
                        : "当前设备权限仅支持查看 Worktree，或请更新 Mac 端 ELO。")
                }

                Section("现有 Worktree (\(worktrees.count))") {
                    if loading && worktrees.isEmpty {
                        ProgressView()
                    } else if worktrees.isEmpty {
                        Text("暂无 Worktree 信息").foregroundStyle(palette.secondary)
                    } else {
                        ForEach(worktrees) { item in
                            HStack(spacing: 12) {
                                Image(systemName: item.isMain ? "folder.fill" : "arrow.triangle.branch")
                                    .foregroundStyle(item.isMain ? palette.ink : palette.secondary)
                                    .frame(width: 22)
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(item.branch ?? "分离 HEAD")
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        if item.isMain {
                                            Text("主目录")
                                                .font(.caption2.weight(.semibold))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(palette.fill, in: Capsule())
                                                .foregroundStyle(palette.secondary)
                                        }
                                    }
                                    Text(item.path)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                Spacer()
                                if removingPath == item.path {
                                    ProgressView().controlSize(.small)
                                } else if !item.isMain, canRemoveWorktree {
                                    Button(role: .destructive) {
                                        Task { await removeWorktree(item) }
                                    } label: {
                                        Image(systemName: "trash")
                                            .font(.footnote)
                                    }
                                    .buttonStyle(.borderless)
                                    .accessibilityLabel("清理 Worktree")
                                }
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                if !item.isMain, canRemoveWorktree {
                                    Button(role: .destructive) {
                                        Task { await removeWorktree(item, force: true) }
                                    } label: {
                                        Label("强制清理", systemImage: "trash.fill")
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Worktree 管理")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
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
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            worktrees = try await RemoteWorkspaceToolsClient.listWorktrees(store: store, hostID: hostID, path: repoPath)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func createWorktree() async {
        let trimmedBranch = branchName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedBranch.isEmpty, !creating else { return }
        creating = true
        error = nil
        notice = nil
        defer { creating = false }
        let trimmedBase = baseRef.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let result = try await RemoteWorkspaceToolsClient.createWorktree(
                store: store,
                hostID: hostID,
                repoPath: repoPath,
                branchName: trimmedBranch,
                baseRef: trimmedBase.isEmpty ? nil : trimmedBase
            )
            MoshiHaptics.play(.buildSucceeded)
            branchName = ""
            notice = "已创建 Worktree：\(result.branch)"
            recordWorktreeInTopology(path: result.path, branch: result.branch)
            await load()
            if shouldLaunchAfterCreate {
                let launchedID = await launchSessionInWorktree(path: result.path, branch: result.branch, agent: selectedAgent)
                guard let launchedID else { return }
                onLaunchAgent?(result.path, result.branch, selectedAgent, launchedID)
                dismiss()
            }
        } catch {
            MoshiHaptics.play(.errorOrAbort)
            self.error = error.localizedDescription
        }
    }

    private func recordWorktreeInTopology(path: String, branch: String) {
        let projectName = (repoPath as NSString).lastPathComponent
        let cleanPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPath.isEmpty else { return }
        let saved = store.preferences.customWorktrees ?? []
        guard !saved.contains(where: { $0.hostID == hostID && $0.path.trimmingCharacters(in: .whitespacesAndNewlines) == cleanPath }) else { return }
        store.preferences.customWorktrees = saved + [SessionWorktreeLink(
            hostID: hostID,
            projectName: projectName.isEmpty ? "Worktree" : projectName,
            worktreeName: branch.isEmpty ? (cleanPath as NSString).lastPathComponent : branch,
            branch: branch,
            path: cleanPath
        )]
    }

    private func launchSessionInWorktree(path: String, branch: String, agent: String) async -> String? {
        let sanitizedBranch = branch
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: " ", with: "-")
        let sessionName = "\(agent)-\(sanitizedBranch)".prefix(40)
        do {
            let session: TerminalSession
            if !store.isRemote || store.supports(command: "mobile:session-start", forHostID: hostID) {
                let started = try await store.startSession(
                    hostID: hostID,
                    directory: path,
                    name: String(sessionName),
                    agent: agent,
                    createWorktree: false
                )
                session = started.session
            } else {
                session = try await store.openSession(
                    hostID: hostID,
                    name: String(sessionName),
                    directory: path,
                    kind: .tmux
                )
                if let client = store.client(forSessionID: session.id), let command = agentLaunchCommand(for: agent) {
                    let wire = store.wireSession(session)
                    if let opened = try? await client.openTerminal(hostID: wire.hostID, sessionID: wire.id, columns: 120, rows: 36) {
                        try? await client.writeTerminal(opened.connectionId, data: "\(command)\r")
                        await client.closeTerminal(opened.connectionId)
                    }
                }
            }
            let projectName = (repoPath as NSString).lastPathComponent
            var links = store.preferences.manualSessionWorktrees ?? [:]
            links[session.id] = SessionWorktreeLink(
                hostID: hostID,
                projectName: projectName.isEmpty ? "Worktree" : projectName,
                worktreeName: branch,
                branch: branch,
                path: path
            )
            store.preferences.manualSessionWorktrees = links
            return session.id
        } catch {
            self.error = "Worktree 已创建，但自动启动会话失败：\(error.localizedDescription)"
            return nil
        }
    }

    private func agentLaunchCommand(for agent: String) -> String? {
        switch agent.lowercased() {
        case "claude": return "claude"
        case "codex": return "codex"
        case "gemini": return "gemini"
        case "opencode": return "opencode"
        case "antigravity": return "agy"
        default: return nil
        }
    }

    private func removeWorktree(_ item: RemoteWorktreeItem, force: Bool = false) async {
        guard removingPath == nil else { return }
        removingPath = item.path
        error = nil
        notice = nil
        defer { removingPath = nil }
        do {
            try await RemoteWorkspaceToolsClient.removeWorktree(
                store: store,
                hostID: hostID,
                repoPath: repoPath,
                worktreePath: item.path,
                force: force
            )
            MoshiHaptics.play(.send)
            notice = "已清理 Worktree：\(item.branch ?? (item.path as NSString).lastPathComponent)"
            await load()
        } catch {
            MoshiHaptics.play(.errorOrAbort)
            self.error = error.localizedDescription
        }
    }
}
