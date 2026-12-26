import SwiftUI
import MoshiCore

struct WorkspaceCreateView: View {
    let initialKind: WorkspaceCreationKind
    let coordinator: NavigationCoordinator
    let sessionPrefill: SessionCreationPrefill?

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var kind: WorkspaceCreationKind
    @State private var isSaving = false
    @State private var error: String?

    @State private var hostName = ""
    @State private var address = ""
    @State private var username = ""
    @State private var port = "22"
    @State private var transport = "mosh"
    @State private var authKind = "ssh-agent"
    @State private var password = ""
    @State private var privateKeyPath = ""
    @State private var privateKeyPassphrase = ""

    @State private var hostIDs: [WorkspaceCreationKind: String] = [:]
    @State private var folderName = ""
    @State private var folderPath = ""

    @State private var projectID: String?
    @State private var worktreeName = ""
    @State private var branch = ""
    @State private var worktreePath = ""
    @State private var worktreeBase = ""

    @State private var worktreeID: String?
    @State private var prefilledDirectory: String?
    @State private var sessionName = ""
    @State private var sessionDirectory = ""
    @State private var sessionKind: SessionKind = .tmux
    @State private var prompt: String

    init(initialKind: WorkspaceCreationKind = .host, coordinator: NavigationCoordinator, sessionPrefill: SessionCreationPrefill? = nil) {
        self.initialKind = initialKind
        self.coordinator = coordinator
        self.sessionPrefill = sessionPrefill
        _kind = State(initialValue: initialKind)
        _prompt = State(initialValue: sessionPrefill?.prompt ?? "")
        if let hostID = sessionPrefill?.hostID, !hostID.isEmpty {
            _hostIDs = State(initialValue: [.session: hostID])
        }
        if let directory = sessionPrefill?.directory, !directory.isEmpty {
            _sessionName = State(initialValue: (directory as NSString).lastPathComponent)
            _sessionDirectory = State(initialValue: directory)
            _prefilledDirectory = State(initialValue: directory)
        }
    }

    var body: some View {
        let topology = makeTopology()
        let host = selectedHost(in: topology)
        let projects = host.map { topology.projects(for: $0.id) } ?? []
        let blockedReason = submissionBlock(for: host)

        ScrollView {
            VStack(alignment: .leading, spacing: 23) {
                kindSelector
                VStack(alignment: .leading, spacing: 14) {
                    if kind != .host {
                        hostField(host, hosts: topology.hosts)
                    }
                    switch kind {
                    case .host:
                        hostFields
                    case .folder:
                        input("文件夹 / 项目名称", "moshi-ios", text: $folderName)
                        input("目录路径", "/work/moshi-ios 或 ~/code/moshi-ios", text: $folderPath)
                    case .worktree:
                        worktreeFields(projects: projects)
                    case .session:
                        sessionFields(projects: projects)
                    }
                    ErrorText(text: blockedReason ?? error)
                    submitButton(disabled: blockedReason != nil)
                }
            }
            .frame(maxWidth: 520)
            .padding(.horizontal, 20)
            .padding(.top, 20)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .background { WorkspaceBackground() }
        .disabled(isSaving)
        .interactiveDismissDisabled(isSaving)
        .navigationBarBackButtonHidden(isSaving)
        .navigationTitle("新建")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbarBackground(palette.background, for: .navigationBar)
    }

    private var kindSelector: some View {
        HStack(spacing: 3) {
            ForEach(WorkspaceCreationKind.allCases) { option in
                let selected = option == kind
                Button {
                    kind = option
                    error = nil
                } label: {
                    VStack(spacing: 5) {
                        Image(systemName: symbol(for: option))
                            .font(.system(size: 18, weight: .medium))
                            .accessibilityHidden(true)
                        Text(option.title)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                    }
                    .foregroundStyle(selected ? palette.ink : palette.ink2)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, minHeight: 54)
                    .background {
                        if selected {
                            Capsule()
                                .fill(palette.card)
                                .shadow(color: palette.shadow, radius: 3, y: 1)
                        }
                    }
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(4)
        .background(palette.fill, in: Capsule())
        .accessibilityElement(children: .contain)
        .accessibilityLabel("新建类型")
    }

    private func symbol(for kind: WorkspaceCreationKind) -> String {
        switch kind {
        case .host: "server.rack"
        case .folder: "folder"
        case .worktree: "arrow.triangle.branch"
        case .session: "terminal"
        }
    }

    @ViewBuilder private var hostFields: some View {
        input("主机名称", "Linux 开发机", text: $hostName)
        input("地址", "Tailscale IP 或主机名", text: $address, keyboard: .URL)
        input("SSH 用户", "例如 dev", text: $username)
        input("端口", "22", text: $port, keyboard: .numberPad)
        choiceField("连接方式", value: transport == "mosh" ? "Mosh" : "SSH") {
            option("Mosh", selected: transport == "mosh") { transport = "mosh" }
            option("SSH", selected: transport == "ssh") { transport = "ssh" }
        }
        if store.isRemote {
            choiceField("认证方式", value: authKind) {
                ForEach(["ssh-agent", "password", "private-key"], id: \.self) { optionID in
                    option(optionID, selected: authKind == optionID) { authKind = optionID }
                }
            }
            if authKind == "password" {
                secureInput("SSH 密码", "输入 SSH 密码", text: $password)
            }
            if authKind == "private-key" {
                input("私钥路径", "Mac 上的私钥路径", text: $privateKeyPath)
                secureInput("私钥口令", "选填", text: $privateKeyPassphrase)
            }
        }
    }

    private func hostField(_ host: Host?, hosts: [Host]) -> some View {
        let value = host?.name ?? (hosts.isEmpty ? "暂无主机" : "选择主机")
        return choiceField("主机", value: value, online: kind == .session ? host?.online : nil) {
            ForEach(hosts) { candidate in
                let status = candidate.online ? "在线" : "离线"
                option(kind == .session ? "\(candidate.name) · \(status)" : candidate.name,
                       selected: host?.id == candidate.id) {
                    guard host?.id != candidate.id else { return }
                    hostIDs[kind] = candidate.id
                    if kind == .worktree { projectID = nil }
                    if kind == .session { selectWorktree(nil) }
                    error = nil
                }
            }
        }
        .disabled(hosts.isEmpty)
    }

    @ViewBuilder private func worktreeFields(projects: [DerivedProject]) -> some View {
        let project = projects.first { $0.id == projectID }
        let selectedRepoPath = defaultRepoPath(for: project)

        if !projects.isEmpty {
            choiceField("所属仓库", value: project?.name ?? "选择项目（或下方手填路径）") {
                ForEach(projects) { candidate in
                    option(candidate.name, selected: projectID == candidate.id) {
                        projectID = candidate.id
                        if let repo = defaultRepoPath(for: candidate) {
                            worktreePath = repo
                        }
                        error = nil
                    }
                }
            }
        }
        input("仓库绝对路径", selectedRepoPath ?? "/work/moshi-ios", text: $worktreePath)
        input("任务名（选填）", "留空自动生成 moshi/…", text: $worktreeName)
        input("分支名（选填）", "例如 feat/v8", text: $branch)
        input("起点分支（选填）", "默认 HEAD", text: $worktreeBase)
    }

    @ViewBuilder private func sessionFields(projects: [DerivedProject]) -> some View {
        let selected = projects.lazy.flatMap(\.worktrees).first { $0.id == worktreeID }
        choiceField("Worktree", value: selected.map { "\($0.projectName) / \($0.name)" } ?? "不关联 Worktree") {
            option("不关联 Worktree", selected: selected == nil) { selectWorktree(nil) }
            ForEach(projects) { project in
                Section(project.name) {
                    ForEach(project.worktrees) { worktree in
                        option(worktree.name, selected: worktreeID == worktree.id) { selectWorktree(worktree) }
                    }
                }
            }
        }
        .disabled(projects.isEmpty)
        input("会话名称", sessionKind == .tmux ? "例如 moshi-v8" : "普通终端", text: $sessionName)
        input("目录", "选填，例如 /work/moshi-ios", text: $sessionDirectory)
        if sessionPrefill != nil {
            field("会话聊天草稿") {
                fieldSurface(TextEditor(text: $prompt)
                    .frame(minHeight: 120)
                    .scrollContentBackground(.hidden)
                    .accessibilityLabel("会话聊天草稿"))
            }
        } else {
            choiceField("类型", value: sessionKind == .tmux ? "tmux" : "普通终端") {
                option("tmux", selected: sessionKind == .tmux) { sessionKind = .tmux }
                option("普通终端", selected: sessionKind == .shell) { sessionKind = .shell }
            }
        }
    }

    private func selectWorktree(_ worktree: DerivedWorktree?) {
        if let worktree {
            sessionDirectory = worktree.path
        } else if sessionDirectory == prefilledDirectory {
            sessionDirectory = ""
        }
        worktreeID = worktree?.id
        prefilledDirectory = worktree?.path
        error = nil
    }

    private func field<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(palette.ink2)
                .accessibilityHidden(true)
            content()
        }
    }

    private func fieldSurface<Content: View>(_ content: Content) -> some View {
        content
            .font(.body)
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
            .background(palette.fill, in: .rect(cornerRadius: 12))
            .contentShape(.rect(cornerRadius: 12))
    }

    private func input(_ title: String, _ placeholder: String, text: Binding<String>,
                       keyboard: UIKeyboardType = .default) -> some View {
        field(title) {
            fieldSurface(
                TextField(title, text: text, prompt: Text(placeholder).foregroundStyle(palette.secondary))
                    .textFieldStyle(.plain)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(keyboard)
            )
        }
    }

    private func secureInput(_ title: String, _ placeholder: String, text: Binding<String>) -> some View {
        field(title) {
            fieldSurface(
                SecureField(title, text: text, prompt: Text(placeholder).foregroundStyle(palette.secondary))
                    .textFieldStyle(.plain)
            )
        }
    }

    private func choiceField<Choices: View>(_ title: String, value: String, online: Bool? = nil,
                                           @ViewBuilder choices: () -> Choices) -> some View {
        field(title) {
            Menu(content: choices) {
                fieldSurface(
                    HStack(spacing: 9) {
                        Text(value).lineLimit(1)
                        Spacer(minLength: 0)
                        if let online {
                            Circle()
                                .fill(online ? palette.okDot : palette.faint)
                                .frame(width: 7, height: 7)
                            Text(online ? "在线" : "离线")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.ink2)
                        }
                        Image(systemName: "arrowtriangle.down.fill")
                            .font(.system(size: 8, weight: .semibold))
                            .foregroundStyle(palette.secondary)
                    }
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue(online.map { "\(value)，\($0 ? "在线" : "离线")" } ?? value)
        }
    }

    private func option(_ title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            if selected { Label(title, systemImage: "checkmark") }
            else { Text(title) }
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var submitTitle: String {
        switch kind {
        case .host: "创建主机"
        case .folder: "添加文件夹"
        case .worktree: "创建 Worktree 并打开"
        case .session: "创建并打开会话"
        }
    }

    private func submitButton(disabled: Bool) -> some View {
        Button(action: submit) {
            HStack(spacing: 8) {
                if isSaving {
                    ProgressView().tint(palette.onAccent).accessibilityHidden(true)
                }
                Text(isSaving ? "正在创建…" : submitTitle)
                    .font(.subheadline.weight(.semibold))
            }
            .foregroundStyle(disabled ? palette.ink2 : palette.onAccent)
            .frame(maxWidth: .infinity, minHeight: 46)
            .background(disabled ? palette.fill : palette.accent, in: .rect(cornerRadius: 12))
            .contentShape(.rect(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .disabled(disabled || isSaving)
        .padding(.top, 5)
    }

    private func makeTopology() -> WorkspaceTopology {
        store.topology
    }

    private func selectedHost(in topology: WorkspaceTopology) -> Host? {
        if let id = hostIDs[kind] { return topology.hosts.first { $0.id == id } }
        return topology.hosts.first { $0.id == coordinator.currentHostID } ?? topology.hosts.first
    }

    private func submissionBlock(for host: Host?) -> String? {
        guard kind != .host else { return nil }
        guard let host else { return "请选择主机。若暂无主机，请先创建主机。" }
        if (kind == .session || kind == .worktree), !host.online {
            return "所选主机离线。请连接该主机或选择在线的主机。"
        }
        if kind == .worktree, store.isRemote,
           !store.capabilities.contains("mobile:session-start"),
           !store.capabilities.contains("remote-git:worktree-create") {
            return "当前 Mac 的手机连接服务不支持创建 Worktree，请更新 ELO。"
        }
        if kind == .session, !clean(prompt).isEmpty, !store.capabilities.contains("mobile:session-chat") {
            return "请连接支持会话聊天的 Mac Hub 以创建带草稿的会话。"
        }
        return nil
    }

    private func requireHost(in topology: WorkspaceTopology) throws -> Host {
        let host = selectedHost(in: topology)
        if let message = submissionBlock(for: host) { throw ValidationError(message: message) }
        guard let host else { throw WorkspaceError.missingHost }
        return host
    }

    private func submit() {
        guard !isSaving else { return }
        error = nil
        isSaving = true
        Task { @MainActor in
            defer { isSaving = false }
            do {
                switch kind {
                case .host:
                    try await createHost()
                case .folder:
                    let host = try requireHost(in: makeTopology())
                    try addFolder(hostID: host.id)
                case .worktree:
                    let topology = makeTopology()
                    let host = try requireHost(in: topology)
                    try await createWorktree(hostID: host.id, projects: topology.projects(for: host.id))
                    return
                case .session:
                    let topology = makeTopology()
                    let host = try requireHost(in: topology)
                    let worktree = worktreeID.flatMap { topology.worktreesByID[$0] }
                    try await createSession(hostID: host.id, worktree: worktree?.hostID == host.id ? worktree : nil)
                    return
                }
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func createHost() async throws {
        let name = clean(hostName)
        let address = clean(address)
        let username = clean(username)
        let port = clean(port)
        guard !name.isEmpty, !address.isEmpty, !username.isEmpty,
              !address.contains(where: \.isWhitespace), !username.contains(where: \.isWhitespace) else {
            throw ValidationError(message: "请填写主机名称、地址和 SSH 用户。地址与用户不能包含空格。")
        }
        guard let portNumber = Int(port), (1...65535).contains(portNumber) else {
            throw ValidationError(message: "端口须为 1–65535 之间的数字。")
        }
        let authentication = store.isRemote ? authKind : "ssh-agent"
        let keyPath = clean(privateKeyPath)
        if authentication == "password", password.isEmpty {
            throw ValidationError(message: "请输入 SSH 密码。")
        }
        if authentication == "private-key", keyPath.isEmpty {
            throw ValidationError(message: "请输入 Mac 上的私钥路径。")
        }
        try await store.saveHost(name: name, address: address, username: username, port: port, hostID: nil,
                                 authKind: authentication, password: authentication == "password" ? password : "",
                                 privateKeyPath: authentication == "private-key" ? keyPath : "",
                                 privateKeyPassphrase: authentication == "private-key" ? privateKeyPassphrase : "",
                                 preferredTransport: transport)
        password = ""
        privateKeyPassphrase = ""
    }

    private func addFolder(hostID: String) throws {
        let project = clean(folderName)
        let path = clean(folderPath)
        guard !project.isEmpty else { throw ValidationError(message: "请输入文件夹 / 项目名称。") }
        guard isWorkspacePath(path) else {
            throw ValidationError(message: "请填写以 / 或 ~/ 开头的目录路径。")
        }
        try appendWorktree(SessionWorktreeLink(hostID: hostID, projectName: project,
                                               worktreeName: "主工作区", branch: "main", path: path))
    }

    private func createWorktree(hostID: String, projects: [DerivedProject]) async throws {
        let project = projects.first { $0.id == projectID }
        let repoPath = clean(worktreePath).isEmpty ? (defaultRepoPath(for: project) ?? "") : clean(worktreePath)
        guard repoPath.hasPrefix("/") else {
            throw ValidationError(message: "请选择所属仓库，或填写以 / 开头的仓库绝对路径。")
        }
        let session = try await SessionCreator.start(
            store: store,
            hostID: hostID,
            name: "",
            directory: repoPath,
            kind: .tmux,
            agent: "shell",
            createWorktree: true,
            worktreeTask: clean(worktreeName),
            worktreeBranch: clean(branch),
            worktreeBase: clean(worktreeBase),
            worktree: project?.worktrees.first
        )
        let siblings = makeTopology().siblings(for: session.id).map(\.id)
        if coordinator.feedPath.last == .createWorkspace(kind: initialKind, session: sessionPrefill) {
            coordinator.feedPath.removeLast()
        } else {
            dismiss()
        }
        coordinator.openTerminal(session.id, siblings: siblings)
    }

    private func defaultRepoPath(for project: DerivedProject?) -> String? {
        guard let project else { return nil }
        if let primary = project.worktrees.first(where: { $0.name == "主工作区" && clean($0.path).hasPrefix("/") }) {
            return clean(primary.path)
        }
        return project.worktrees.map { clean($0.path) }.first(where: { $0.hasPrefix("/") })
    }

    private func appendWorktree(_ link: SessionWorktreeLink) throws {
        let previous = store.preferences.customWorktrees
        let saved = previous ?? []
        guard !saved.contains(where: { $0.hostID == link.hostID && clean($0.path) == link.path }) else {
            throw ValidationError(message: "这个目录已添加到所选主机。")
        }
        store.preferences.customWorktrees = saved + [link]
        if let message = store.persistenceError {
            store.preferences.customWorktrees = previous
            throw ValidationError(message: message)
        }
    }

    private func createSession(hostID: String, worktree: DerivedWorktree?) async throws {
        let name = clean(sessionName)
        let directory = clean(sessionDirectory)
        let usesWorktreePath = worktree.map { clean($0.path) == directory } ?? false
        if sessionKind == .tmux, name.isEmpty {
            throw ValidationError(message: "请输入会话名称。")
        }
        let usesLinkedPath = sessionPrefill?.hostID == hostID && sessionPrefill?.directory == directory
        guard directory.isEmpty || directory.hasPrefix("/") || ((usesWorktreePath || usesLinkedPath) && directory.hasPrefix("~/")) else {
            throw ValidationError(message: "请输入绝对目录路径，或直接使用所选 Worktree 的目录。")
        }
        let session = try await store.openSession(hostID: hostID, name: name, directory: directory, kind: sessionKind)
        if let worktree, usesWorktreePath {
            // Keep the chosen Worktree when the host reports a different spelling of its directory.
            var links = store.preferences.manualSessionWorktrees ?? [:]
            links[session.id] = SessionWorktreeLink(hostID: hostID, projectName: worktree.projectName,
                                                    worktreeName: worktree.name, branch: worktree.branch, path: worktree.path)
            store.preferences.manualSessionWorktrees = links
        }
        let siblings = makeTopology().siblings(for: session.id).map(\.id)
        let hasPrompt = !clean(prompt).isEmpty
        if hasPrompt, let scope = store.conversationScope(session.id) {
            DraftPersistenceHelper.shared.save(prompt, for: .scoped(.chat, scope))
        }
        // Update the bound stack before pushing, so Back skips the completed form.
        if coordinator.feedPath.last == .createWorkspace(kind: initialKind, session: sessionPrefill) {
            coordinator.feedPath.removeLast()
        } else {
            dismiss()
        }
        coordinator.openTerminal(session.id, siblings: siblings, openChat: hasPrompt)
    }

    private func isWorkspacePath(_ path: String) -> Bool {
        path.hasPrefix("/") || path.hasPrefix("~/")
    }

    private func clean(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private struct ValidationError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }
}
