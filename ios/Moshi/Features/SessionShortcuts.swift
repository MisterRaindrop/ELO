import SwiftUI
import MoshiCore

/// The sessions opened most recently on this phone, newest first.
@Observable @MainActor final class RecentSessions {
    static let shared = RecentSessions()
    private static let key = "moshi.recentSessionIDs"
    private(set) var ids: [String]

    private init() {
        // A preview reset starts from a clean phone, so screenshots and tests repeat.
        if ProcessInfo.processInfo.arguments.contains("--reset-preview") {
            UserDefaults.standard.removeObject(forKey: Self.key)
            UserDefaults.standard.removeObject(forKey: NewSessionDefaults.key)
        }
        ids = UserDefaults.standard.stringArray(forKey: Self.key) ?? []
    }

    func note(_ id: String) {
        guard ids.first != id else { return }
        ids = Array(([id] + ids.filter { $0 != id }).prefix(8))
        UserDefaults.standard.set(ids, forKey: Self.key)
    }
}

/// Where the last session was created, offered again as the default.
struct NewSessionDefaults: Codable, Equatable {
    static let key = "moshi.newSessionDefaults"
    var hostID: String
    var directory: String
    var kind: SessionKind

    static func load() -> NewSessionDefaults? {
        UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(NewSessionDefaults.self, from: $0) }
    }
    func save() {
        if let data = try? JSONEncoder().encode(self) { UserDefaults.standard.set(data, forKey: Self.key) }
    }

    /// The saved place if its host still exists, else where the last opened session lives.
    @MainActor static func resolve(store: WorkspaceStore, preferredHostID: String? = nil) -> NewSessionDefaults? {
        if let preferredHostID, store.host(preferredHostID) != nil {
            if let saved = load(), saved.hostID == preferredHostID { return saved }
            let directory = store.snapshot.sessions.last { $0.hostID == preferredHostID && $0.directory.hasPrefix("/") }?.directory ?? ""
            return NewSessionDefaults(hostID: preferredHostID, directory: directory, kind: .tmux)
        }
        if let saved = load(), store.host(saved.hostID) != nil { return saved }
        if let last = store.session(store.preferences.lastTerminalSessionID) {
            return NewSessionDefaults(hostID: last.hostID, directory: last.directory.hasPrefix("/") ? last.directory : "", kind: .tmux)
        }
        return nil
    }

    /// "Aurora Dev · ~/aurora", for the menu line under 新建会话.
    @MainActor func label(store: WorkspaceStore) -> String {
        let host = store.host(hostID)?.name ?? "主机"
        return directory.isEmpty ? host : "\(host) · \(SessionNaming.shortPath(directory))"
    }
}

enum SessionNaming {
    /// A tmux name the host accepts, taken from the directory and kept unique.
    static func suggestion(directory: String, hostID: String, existing: [TerminalSession]) -> String {
        let last = (directory.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).lastPathComponent
        let cleaned = String(last.map { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") ? $0 : "-" })
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        let base = cleaned.isEmpty ? "session" : String(cleaned.prefix(48))
        let taken = Set(existing.filter { $0.hostID == hostID && $0.kind == .tmux }.map(\.name))
        if !taken.contains(base) { return base }
        return (2...999).lazy.map { "\(base)-\($0)" }.first { !taken.contains($0) } ?? "\(base)-\(Int.random(in: 1000...9999))"
    }

    /// The last two parts of a path, so a row can show it on one line.
    static func shortPath(_ path: String) -> String {
        let parts = path.split(separator: "/")
        guard parts.count > 2 else { return path }
        return "…/" + parts.suffix(2).joined(separator: "/")
    }
}

@MainActor enum SessionCreator {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// Creates the session, keeps the chosen Worktree attached to it, and remembers the place.
    static func create(store: WorkspaceStore, hostID: String, name: String, directory: String,
                       kind: SessionKind, worktree: DerivedWorktree? = nil) async throws -> TerminalSession {
        let directory = directory.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let host = store.host(hostID) else { throw WorkspaceError.missingHost }
        guard host.online else { throw Failure(message: "所选主机离线。请连接该主机或选择在线的主机。") }
        let usesWorktreePath = worktree.map { $0.path.trimmingCharacters(in: .whitespacesAndNewlines) == directory } ?? false
        guard directory.isEmpty || directory.hasPrefix("/") || (usesWorktreePath && directory.hasPrefix("~/")) else {
            throw Failure(message: "请输入以 / 开头的目录，或直接使用所选 Worktree 的目录。")
        }
        var name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if kind == .tmux, name.isEmpty {
            name = SessionNaming.suggestion(directory: directory, hostID: hostID, existing: store.snapshot.sessions)
        }
        let session = try await store.openSession(hostID: hostID, name: name, directory: directory, kind: kind)
        if let worktree, usesWorktreePath {
            // Keep the chosen Worktree when the host reports a different spelling of its directory.
            var links = store.preferences.manualSessionWorktrees ?? [:]
            links[session.id] = SessionWorktreeLink(hostID: hostID, projectName: worktree.projectName,
                                                    worktreeName: worktree.name, branch: worktree.branch, path: worktree.path)
            store.preferences.manualSessionWorktrees = links
        }
        NewSessionDefaults(hostID: hostID, directory: directory, kind: kind).save()
        return session
    }

    /// Unified session / worktree creation matching desktop `NewSessionPage` + `session:start`.
    static func start(
        store: WorkspaceStore,
        hostID: String,
        name: String,
        directory: String,
        kind: SessionKind,
        agent: String = "shell",
        createWorktree: Bool,
        worktreeTask: String = "",
        worktreeBranch: String = "",
        worktreeBase: String = "",
        worktree: DerivedWorktree? = nil
    ) async throws -> TerminalSession {
        let cleanDir = directory.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTask = worktreeTask.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBranch = worktreeBranch.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawBase = worktreeBase.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedBase: String? = (rawBase.isEmpty || rawBase.caseInsensitiveCompare("HEAD") == .orderedSame) ? nil : rawBase
        let resolvedAgent = agent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "shell" : agent

        guard let host = store.host(hostID) else { throw WorkspaceError.missingHost }
        guard host.online else { throw Failure(message: "所选主机离线。请连接该主机或选择在线的主机。") }

        if createWorktree {
            guard cleanDir.hasPrefix("/") else {
                throw Failure(message: "新建 Worktree 需要先选择或填写仓库的绝对路径（以 / 开头）。")
            }
            if !store.isRemote || store.supports(command: "mobile:session-start", forHostID: hostID) {
                let (session, result) = try await store.startSession(
                    hostID: hostID,
                    directory: cleanDir,
                    name: cleanName,
                    agent: resolvedAgent,
                    createWorktree: true,
                    worktreeTask: cleanTask,
                    worktreeBranch: cleanBranch,
                    worktreeBase: resolvedBase
                )
                let finalPath = result.worktree?.path ?? result.directory ?? session.directory
                let finalBranch = result.worktree?.branch ?? (cleanBranch.isEmpty ? cleanTask : cleanBranch)
                let projectName = worktree?.projectName ?? ((cleanDir as NSString).lastPathComponent)
                if !finalPath.isEmpty {
                    var links = store.preferences.manualSessionWorktrees ?? [:]
                    links[session.id] = SessionWorktreeLink(
                        hostID: hostID,
                        projectName: projectName.isEmpty ? "Worktree" : projectName,
                        worktreeName: finalBranch.isEmpty ? (finalPath as NSString).lastPathComponent : finalBranch,
                        branch: finalBranch,
                        path: finalPath
                    )
                    store.preferences.manualSessionWorktrees = links
                }
                NewSessionDefaults(hostID: hostID, directory: finalPath.isEmpty ? cleanDir : finalPath, kind: .tmux).save()
                return session
            }
            if store.capabilities.contains("remote-git:worktree-create") {
                let fallbackBranch = deriveFallbackBranch(branch: cleanBranch, task: cleanTask)
                let created = try await RemoteWorkspaceToolsClient.createWorktree(
                    store: store,
                    hostID: hostID,
                    repoPath: cleanDir,
                    branchName: fallbackBranch,
                    baseRef: resolvedBase
                )
                let sessionName = cleanName.isEmpty
                    ? SessionNaming.suggestion(directory: created.path, hostID: hostID, existing: store.snapshot.sessions)
                    : cleanName
                let session = try await store.openSession(
                    hostID: hostID,
                    name: sessionName,
                    directory: created.path,
                    kind: .tmux
                )
                let projectName = worktree?.projectName ?? ((cleanDir as NSString).lastPathComponent)
                var links = store.preferences.manualSessionWorktrees ?? [:]
                links[session.id] = SessionWorktreeLink(
                    hostID: hostID,
                    projectName: projectName.isEmpty ? "Worktree" : projectName,
                    worktreeName: created.branch,
                    branch: created.branch,
                    path: created.path
                )
                store.preferences.manualSessionWorktrees = links
                NewSessionDefaults(hostID: hostID, directory: created.path, kind: .tmux).save()
                return session
            }
            throw Failure(message: "当前 Mac 的手机连接服务不支持创建 Worktree，请更新 ELO。")
        }

        if resolvedAgent != "shell", (!store.isRemote || store.supports(command: "mobile:session-start", forHostID: hostID)) {
            let usesWorktreePath = worktree.map { $0.path.trimmingCharacters(in: .whitespacesAndNewlines) == cleanDir } ?? false
            guard cleanDir.isEmpty || cleanDir.hasPrefix("/") else {
                throw Failure(message: "请输入以 / 开头的绝对目录路径。")
            }
            let (session, _) = try await store.startSession(
                hostID: hostID,
                directory: cleanDir,
                name: cleanName,
                agent: resolvedAgent,
                createWorktree: false
            )
            if let worktree, usesWorktreePath {
                var links = store.preferences.manualSessionWorktrees ?? [:]
                links[session.id] = SessionWorktreeLink(
                    hostID: hostID,
                    projectName: worktree.projectName,
                    worktreeName: worktree.name,
                    branch: worktree.branch,
                    path: worktree.path
                )
                store.preferences.manualSessionWorktrees = links
            }
            NewSessionDefaults(hostID: hostID, directory: cleanDir, kind: .tmux).save()
            return session
        }

        return try await create(
            store: store,
            hostID: hostID,
            name: cleanName,
            directory: cleanDir,
            kind: kind,
            worktree: worktree
        )
    }

    private static func deriveFallbackBranch(branch: String, task: String) -> String {
        if !branch.isEmpty { return branch }
        let cleaned = String(task.lowercased().map {
            $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") ? $0 : "-"
        }).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        if !cleaned.isEmpty {
            return "moshi/\(String(cleaned.prefix(40)))"
        }
        let suffix = String(UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "").prefix(8))
        return "moshi/\(suffix)"
    }
}

/// What a list's prompt reading depends on: which sessions wait, and whether the app is in front.
struct ApprovalScope: Equatable {
    let sessionIDs: [String]
    let active: Bool
}

/// The open permission prompts of the sessions waiting for you, read so a list can
/// show what is asked and answer it without opening the session.
@Observable @MainActor final class ApprovalWatcher {
    private(set) var approvals: [String: JSONValue] = [:]
    private(set) var deciding: String?
    var error: String?
    @ObservationIgnored private var generation = 0
    #if DEBUG
    @ObservationIgnored private var previewAnswered: Set<String> = []
    #endif

    /// Polls until cancelled. Only a prompt the Mac reports as open is kept.
    func run(store: WorkspaceStore, sessionIDs: [String]) async {
        let filtered = approvals.filter { sessionIDs.contains($0.key) }
        if filtered != approvals { approvals = filtered }
        #if DEBUG
        if !store.isRemote, ProcessInfo.processInfo.arguments.contains("--ui-testing") {
            let commands = ["git push origin main", "npm run build"]
            for (index, id) in sessionIDs.enumerated() where approvals[id] == nil && !previewAnswered.contains(id) {
                approvals[id] = ["open": true, "canAnswer": true, "permissionSeq": .number(Double(index + 1)), "tool": "Bash",
                                 "input": .string("{\"command\":\"\(commands[index % commands.count])\"}")]
            }
            return
        }
        #endif
        guard store.isRemote, store.capabilities.contains("mobile:session-approval"), !sessionIDs.isEmpty else {
            if !approvals.isEmpty { approvals = [:] }
            return
        }
        while !Task.isCancelled {
            for id in sessionIDs {
                guard !Task.isCancelled, let session = store.session(id), session.kind == .tmux,
                      store.supports(command: "mobile:session-approval", forSessionID: id) else { continue }
                let current = generation
                let next = try? await store.command("mobile:session-approval", input: ["hostId": .string(session.hostID), "sessionId": .string(id)])
                // An answer given while this read was in flight wins over its stale result.
                guard !Task.isCancelled, current == generation else { continue }
                let resolved = next.flatMap { $0["open"].bool ? $0 : nil }
                if approvals[id] != resolved {
                    approvals[id] = resolved
                }
            }
            try? await Task.sleep(for: .seconds(3))
        }
    }

    /// True when the Mac can press the key for this prompt.
    func canAnswer(_ sessionID: String) -> Bool { approvals[sessionID]?["canAnswer"].bool == true }

    /// The command, file or tool the Agent asks about, as it would be typed.
    func detail(for sessionID: String) -> String? {
        guard let approval = approvals[sessionID] else { return nil }
        let tool = approval["tool"].string ?? ""
        let detail = AgentToolSummary(name: tool, input: approval["input"].string ?? "").detail
        return detail.isEmpty ? (tool.isEmpty ? nil : tool) : detail
    }

    /// The same request as a short phrase for a list row: "想运行 git push".
    func phrase(for sessionID: String) -> String? {
        guard let approval = approvals[sessionID] else { return nil }
        let tool = approval["tool"].string ?? ""
        if tool == "AskUserQuestion" { return "在问你一个问题" }
        let summary = AgentToolSummary(name: tool, input: approval["input"].string ?? "")
        let detail = summary.detail.split(separator: "\n").first.map(String.init) ?? ""
        if detail.isEmpty { return tool.isEmpty ? "等你确认" : "想使用 \(tool)" }
        switch summary.kind {
        case .command: return "想运行 \(detail)"
        case .edit: return "想修改 \(SessionNaming.shortPath(detail))"
        case .read: return "想读取 \(SessionNaming.shortPath(detail))"
        case .search, .other: return "想使用 \(tool) \(detail)"
        }
    }

    /// The Mac presses the key only while this same request is open.
    func decide(_ allow: Bool, sessionID: String, store: WorkspaceStore) async {
        guard deciding == nil, let session = store.session(sessionID),
              let seq = approvals[sessionID]?["permissionSeq"].number else { return }
        deciding = sessionID
        defer { deciding = nil }
        let connection = store.connectionGeneration
        let destination = store.client(forSessionID: sessionID)
        if allow {
            let verified = await BiometricSecurityManager.shared.authenticateForApproval(
                reason: EloL10n.t("Authenticate to approve this remote session action", zh: "验证身份以批准远程会话操作")
            )
            guard verified else { return }
        }
        guard !Task.isCancelled, store.connectionGeneration == connection,
              store.client(forSessionID: sessionID) === destination,
              approvals[sessionID]?["permissionSeq"].number == seq else { return }
        generation += 1
        #if DEBUG
        if !store.isRemote {
            previewAnswered.insert(sessionID); approvals[sessionID] = nil
            allow ? Haptics.success() : Haptics.warning()
            return
        }
        #endif
        do {
            _ = try await store.command("mobile:session-approval-decide", input: ["hostId": .string(session.hostID),
                "sessionId": .string(sessionID), "permissionSeq": .number(seq), "approve": .bool(allow)])
            approvals[sessionID] = nil; error = nil
            allow ? Haptics.success() : Haptics.warning()
            await store.refreshRemote()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// What a list needs to create sessions: the sheet's target, and the one-tap create at the last place used.
@Observable @MainActor final class SessionCreationFlow {
    /// The host and optional initial directory/worktree mode a new session starts with.
    struct Target: Identifiable {
        let id = UUID()
        let hostID: String?
        let directory: String?
        let createWorktree: Bool

        init(hostID: String? = nil, directory: String? = nil, createWorktree: Bool = false) {
            self.hostID = hostID
            self.directory = directory
            self.createWorktree = createWorktree
        }
    }
    var target: Target?
    var creating = false
    var error: String?

    func pick(hostID: String? = nil, directory: String? = nil, createWorktree: Bool = false) {
        target = Target(hostID: hostID, directory: directory, createWorktree: createWorktree)
    }

    func quickCreate(_ defaults: NewSessionDefaults, store: WorkspaceStore, coordinator: NavigationCoordinator) {
        guard !creating else { return }
        creating = true
        let worktree = store.topology.projects(for: defaults.hostID).flatMap(\.worktrees)
            .first { !defaults.directory.isEmpty && $0.path == defaults.directory }
        Task { @MainActor in
            defer { creating = false }
            do {
                let session: TerminalSession
                let cleanDir = defaults.directory.trimmingCharacters(in: .whitespacesAndNewlines)
                if defaults.kind == .tmux, store.supports(command: "mobile:session-start", forHostID: defaults.hostID),
                   cleanDir.isEmpty || cleanDir.hasPrefix("/") {
                    // Use mobile:session-start so the host creates a fresh exclusive session with the right keeper.
                    let started = try await store.startSession(
                        hostID: defaults.hostID,
                        directory: cleanDir,
                        name: "",
                        agent: "shell",
                        createWorktree: false
                    )
                    session = started.session
                    if let worktree, worktree.path.trimmingCharacters(in: .whitespacesAndNewlines) == cleanDir {
                        var links = store.preferences.manualSessionWorktrees ?? [:]
                        links[session.id] = SessionWorktreeLink(
                            hostID: defaults.hostID,
                            projectName: worktree.projectName,
                            worktreeName: worktree.name,
                            branch: worktree.branch,
                            path: worktree.path
                        )
                        store.preferences.manualSessionWorktrees = links
                    }
                    NewSessionDefaults(hostID: defaults.hostID, directory: cleanDir, kind: .tmux).save()
                } else {
                    session = try await SessionCreator.create(
                        store: store,
                        hostID: defaults.hostID,
                        name: "",
                        directory: defaults.directory,
                        kind: defaults.kind,
                        worktree: worktree
                    )
                }
                Haptics.success()
                Self.open(session, store: store, coordinator: coordinator)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    static func open(_ session: TerminalSession, store: WorkspaceStore, coordinator: NavigationCoordinator) {
        coordinator.openTerminal(session.id, siblings: store.topology.siblings(for: session.id).map(\.id))
    }
}

/// Equatable snapshot of the + menu's visible state so SwiftUI does not rebuild an open Menu on unrelated store updates.
struct CreateSessionMenuState: Equatable {
    let quickDefaults: NewSessionDefaults?
    let quickLabel: String?
    let hostID: String?
    let creating: Bool

    @MainActor static func resolve(store: WorkspaceStore, hostID: String? = nil, creating: Bool) -> Self {
        if let defaults = NewSessionDefaults.resolve(store: store, preferredHostID: hostID),
           store.host(defaults.hostID)?.online == true {
            return Self(quickDefaults: defaults, quickLabel: defaults.label(store: store), hostID: hostID, creating: creating)
        }
        return Self(quickDefaults: nil, quickLabel: nil, hostID: hostID, creating: creating)
    }
}

/// The 新建会话 entries of a + menu rendered strictly from an equatable snapshot without observing WorkspaceStore.
struct CreateSessionMenuItems: View, Equatable {
    let state: CreateSessionMenuState
    let onQuickCreate: (NewSessionDefaults) -> Void
    let onPick: (_ createWorktree: Bool) -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.state == rhs.state
    }

    var body: some View {
        if let defaults = state.quickDefaults, let label = state.quickLabel {
            Button {
                onQuickCreate(defaults)
            } label: {
                Label("新建会话", systemImage: "terminal")
                Text(label)
            }
            .accessibilityIdentifier("create.newSession")
            Button("换个位置新建…", systemImage: "folder") { onPick(false) }
                .accessibilityIdentifier("create.newSessionElsewhere")
        } else {
            Button("新建会话…", systemImage: "terminal") { onPick(false) }
                .accessibilityIdentifier("create.newSession")
        }
        Button("新建 Worktree…", systemImage: "arrow.triangle.branch") { onPick(true) }
            .accessibilityIdentifier("create.newWorktree")
    }
}

/// Isolated + menu button for single-host screens (`ServerDetailView`).
struct ServerCreateMenuButton: View, Equatable {
    let state: CreateSessionMenuState
    let hostOnline: Bool
    let onQuickCreate: (NewSessionDefaults) -> Void
    let onPick: (_ createWorktree: Bool) -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.state == rhs.state && lhs.hostOnline == rhs.hostOnline
    }

    var body: some View {
        Menu {
            CreateSessionMenuItems(state: state, onQuickCreate: onQuickCreate, onPick: onPick)
        } label: {
            if state.creating { ProgressView() } else { Image(systemName: "plus") }
        }
        .disabled(state.creating || !hostOnline)
        .accessibilityLabel("新建会话")
        .accessibilityIdentifier("server.create")
    }
}

/// Legacy wrapper kept for any caller still passing flow + coordinator directly.
struct CreateSessionItems: View {
    let flow: SessionCreationFlow
    let coordinator: NavigationCoordinator
    var hostID: String? = nil
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        CreateSessionMenuItems(
            state: CreateSessionMenuState.resolve(store: store, hostID: hostID, creating: flow.creating),
            onQuickCreate: { defaults in flow.quickCreate(defaults, store: store, coordinator: coordinator) },
            onPick: { createWorktree in flow.pick(hostID: hostID, createWorktree: createWorktree) }
        )
    }
}

private struct SessionCreationPresenter: ViewModifier {
    @Bindable var flow: SessionCreationFlow
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    func body(content: Content) -> some View {
        content
            .sheet(item: $flow.target) { target in
                NavigationStack {
                    NewSessionSheet(
                        preferredHostID: target.hostID,
                        initialDirectory: target.directory,
                        defaultCreateWorktree: target.createWorktree
                    ) { session in
                        flow.target = nil
                        SessionCreationFlow.open(session, store: store, coordinator: coordinator)
                    }
                }
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
                .presentationDetents(target.createWorktree ? [.large] : [.fraction(0.75), .large])
                .presentationDragIndicator(.visible)
                .presentationBackground(palette.sheet)
            }
            .alert("没有创建成功", isPresented: Binding(get: { flow.error != nil }, set: { if !$0 { flow.error = nil } })) {
                Button("换个位置新建") { flow.error = nil; flow.pick() }
                Button("知道了", role: .cancel) { flow.error = nil }
            } message: { Text(flow.error ?? "") }
    }
}

extension View {
    /// Presents the 新建会话 sheet and its failure alert for a list that owns `flow`.
    func sessionCreation(_ flow: SessionCreationFlow, coordinator: NavigationCoordinator) -> some View {
        modifier(SessionCreationPresenter(flow: flow, coordinator: coordinator))
    }
}

/// 新建会话 / 新建 Worktree, unified in one sheet matching the desktop flow.
struct NewSessionSheet: View {
    var preferredHostID: String? = nil
    var initialDirectory: String? = nil
    var defaultCreateWorktree: Bool = false
    var onCreated: (TerminalSession) -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var hostID: String?
    @State private var worktreeID: String?
    @State private var directory = ""
    @State private var name = ""
    @State private var kind: SessionKind = .tmux
    @State private var createWorktree = false
    @State private var worktreeTouched = false
    @State private var worktreeTask = ""
    @State private var worktreeBranch = ""
    @State private var worktreeBase = ""
    @State private var selectedAgent = "shell"
    @State private var creating = false
    @State private var error: String?
    @State private var loaded = false
    @State private var syncedAgentDefaults: MobileAgentDefaultsSnapshot?

    private let agentOptions: [(id: String, title: String)] = [
        ("shell", "仅终端 (Shell)"),
        ("claude", "Claude Code"),
        ("codex", "Codex"),
        ("gemini", "Gemini CLI"),
        ("opencode", "OpenCode"),
        ("antigravity", "Antigravity"),
    ]

    private var supportsSessionStart: Bool {
        !store.isRemote || (hostID.map { store.supports(command: "mobile:session-start", forHostID: $0) }
            ?? store.capabilities.contains("mobile:session-start"))
    }

    private var supportsWorktreeCreation: Bool {
        supportsSessionStart || (hostID.map { store.supports(command: "remote-git:worktree-create", forHostID: $0) }
            ?? store.capabilities.contains("remote-git:worktree-create"))
    }

    var body: some View {
        let topology = store.topology
        let host = topology.hosts.first { $0.id == hostID }
        let projects = host.map { topology.projects(for: $0.id) } ?? []
        let worktree = worktreeID.flatMap { topology.worktreesByID[$0] }
        let suggestion = SessionNaming.suggestion(directory: directory, hostID: hostID ?? "", existing: store.snapshot.sessions)
        let cleanDir = directory.trimmingCharacters(in: .whitespacesAndNewlines)
        let missingWorktreeDir = createWorktree && !cleanDir.hasPrefix("/")
        let worktreeUnsupported = createWorktree && !supportsWorktreeCreation

        Form {
            Section {
                Picker("主机", selection: $hostID) {
                    if topology.hosts.isEmpty { Text("暂无主机").tag(String?.none) }
                    ForEach(topology.hosts) { candidate in
                        Text(candidate.online ? candidate.name : "\(candidate.name)（离线）").tag(Optional(candidate.id))
                    }
                }
                .accessibilityIdentifier("newSession.host")
                Picker(createWorktree ? "所属仓库" : "位置", selection: $worktreeID) {
                    Text("手动填目录").tag(String?.none)
                    ForEach(projects) { project in
                        Section(project.name) {
                            ForEach(project.worktrees) { candidate in
                                Text(candidate.name == "主工作区" ? project.name : "\(project.name) / \(candidate.name)").tag(Optional(candidate.id))
                            }
                        }
                    }
                }
                .disabled(projects.isEmpty)
                LabeledContent(createWorktree ? "仓库路径" : "目录") {
                    TextField(createWorktree ? "必填，例如 /work/project" : "选填，例如 /work/project", text: $directory)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("sessionDirectory")
                }
                if !createWorktree, let worktree, !worktree.branch.isEmpty {
                    LabeledContent("分支", value: worktree.branch)
                }
            } footer: {
                if createWorktree {
                    Text("会在主机上从所选仓库创建独立 Git Worktree，并自动进入该目录打开会话。")
                } else if let agentDefaults = syncedAgentDefaults {
                    let agentLabel = agentDefaults.agents.first(where: { $0.id == agentDefaults.defaultAgent })?.label ?? agentDefaults.defaultAgent
                    Text("默认使用上次主机和目录；Mac 已同步默认 Agent：\(agentLabel)\(agentDefaults.defaultWorktreeMode ? " · 默认通过 Worktree 启动" : "")。")
                } else {
                    Text("默认是上次用的主机和目录。")
                }
            }
            .listRowBackground(palette.sheet)

            Section {
                Toggle("新建独立 Worktree", isOn: Binding(
                    get: { createWorktree },
                    set: { next in
                        worktreeTouched = true
                        createWorktree = next
                        error = nil
                    }
                ))
                .tint(palette.accent)
                .accessibilityIdentifier("newSession.createWorktree")

                if createWorktree {
                    LabeledContent("任务名") {
                        TextField("选填，留空自动生成 moshi/…", text: $worktreeTask)
                            .multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("newSession.worktreeTask")
                    }
                    LabeledContent("分支名") {
                        TextField("选填，覆盖自动分支名", text: $worktreeBranch)
                            .multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("newSession.worktreeBranch")
                    }
                    LabeledContent("起点分支") {
                        TextField("选填，默认 HEAD", text: $worktreeBase)
                            .multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("newSession.worktreeBase")
                    }
                }
            } header: {
                Text("Worktree")
            } footer: {
                if createWorktree {
                    Text("分支与目录自动隔离，不影响原目录里未提交的改动。")
                }
            }
            .listRowBackground(palette.sheet)

            if supportsSessionStart {
                Section("启动方式") {
                    Picker("Agent / 终端", selection: $selectedAgent) {
                        ForEach(agentOptions, id: \.id) { opt in
                            Text(opt.title).tag(opt.id)
                        }
                    }
                    .accessibilityIdentifier("newSession.agent")
                }
                .listRowBackground(palette.sheet)
            }

            if !createWorktree && selectedAgent == "shell" {
                Section("类型") {
                    Picker("类型", selection: $kind) {
                        Text("tmux").tag(SessionKind.tmux)
                        Text("普通终端").tag(SessionKind.shell)
                    }
                    .pickerStyle(.segmented)
                    .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
                }
                .listRowBackground(palette.sheet)
            }

            if createWorktree || kind == .tmux || selectedAgent != "shell" {
                Section("名称") {
                    TextField("自动命名：\(suggestion)", text: $name)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("sessionName")
                }
                .listRowBackground(palette.sheet)
            }
        }
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 0, for: .scrollContent)
        .background(palette.sheet)
        // Pinned under the form, so the button is in reach at the sheet's short height too.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 8) {
                let blockMessage: String? = if host == nil {
                    "请先添加一台主机。"
                } else if host?.online == false {
                    "所选主机离线，暂时不能创建。"
                } else if worktreeUnsupported {
                    "当前 Mac 的手机连接服务不支持创建 Worktree，请更新 ELO。"
                } else if missingWorktreeDir {
                    "请先选择仓库或填写以 / 开头的绝对目录路径。"
                } else {
                    nil
                }
                if let message = error ?? blockMessage {
                    Text(message).font(.footnote).foregroundStyle(palette.bad).frame(maxWidth: .infinity, alignment: .leading)
                }
                Button(action: create) {
                    if creating {
                        ProgressView().tint(palette.onAccent)
                    } else {
                        Text(createWorktree ? "创建 Worktree 并打开" : "创建并打开")
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(creating || host?.online != true || missingWorktreeDir || worktreeUnsupported)
                .accessibilityIdentifier("createSession")
            }
            .padding(.horizontal, 20).padding(.top, 8).padding(.bottom, 8)
            .background(palette.sheet)
        }
        .scrollDismissesKeyboard(.interactively)
        .disabled(creating)
        .interactiveDismissDisabled(creating)
        .navigationTitle(createWorktree ? "新建 Worktree" : "新建会话")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
        }
        .onAppear {
            guard !loaded else { return }
            loaded = true
            createWorktree = defaultCreateWorktree
            let defaults = NewSessionDefaults.resolve(store: store, preferredHostID: preferredHostID)
            hostID = preferredHostID ?? defaults?.hostID ?? topology.hosts.first { $0.online }?.id ?? topology.hosts.first?.id
            let seededDir = initialDirectory?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            directory = seededDir.isEmpty ? (defaults?.directory ?? "") : seededDir
            kind = defaults?.kind ?? .tmux
            if let id = hostID {
                let allWorktrees = topology.projects(for: id).flatMap(\.worktrees)
                if let matched = allWorktrees.first(where: { !directory.isEmpty && $0.path == directory }) {
                    worktreeID = matched.id
                } else if directory.isEmpty, let first = allWorktrees.first(where: { $0.path.hasPrefix("/") }) {
                    worktreeID = first.id
                    directory = first.path
                }
            }
        }
        .task(id: store.connectionGeneration) {
            let generation = store.connectionGeneration
            syncedAgentDefaults = store.cachedAgentDefaults
            let originalHost = hostID
            let originalDirectory = directory
            let originalWorktree = worktreeID
            guard store.isRemote else { return }
            if let fresh = try? await ModelCatalogCache.shared.fetchDefaults(store: store),
               !Task.isCancelled, generation == store.connectionGeneration {
                syncedAgentDefaults = fresh
                if !defaultCreateWorktree, !worktreeTouched, fresh.defaultWorktreeMode, supportsWorktreeCreation,
                   hostID == originalHost, directory == originalDirectory, worktreeID == originalWorktree,
                   directory.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
                    createWorktree = true
                }
            }
        }
        .onChange(of: hostID) { previous, _ in
            guard loaded, previous != nil else { return }
            worktreeID = nil; directory = ""; error = nil
            if let id = hostID, createWorktree,
               let first = topology.projects(for: id).flatMap(\.worktrees).first(where: { $0.path.hasPrefix("/") }) {
                worktreeID = first.id
                directory = first.path
            }
        }
        .onChange(of: worktreeID) { _, id in
            guard loaded, let id, let chosen = topology.worktreesByID[id] else { return }
            directory = chosen.path; error = nil
        }
    }

    private func create() {
        guard !creating, let hostID else { return }
        creating = true; error = nil
        let topology = store.topology
        let worktree = worktreeID.flatMap { topology.worktreesByID[$0] }
        Task { @MainActor in
            defer { creating = false }
            do {
                let session = try await SessionCreator.start(
                    store: store,
                    hostID: hostID,
                    name: name,
                    directory: directory,
                    kind: kind,
                    agent: selectedAgent,
                    createWorktree: createWorktree,
                    worktreeTask: worktreeTask,
                    worktreeBranch: worktreeBranch,
                    worktreeBase: worktreeBase,
                    worktree: worktree?.hostID == hostID ? worktree : nil
                )
                Haptics.success()
                onCreated(session)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
