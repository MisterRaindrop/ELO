import SwiftUI
import MoshiCore

struct AddHostView: View {
    var editingHostID: String? = nil
    var onCreated: (Host) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    @State private var name = ""
    @State private var address = ""
    @State private var username = ""
    @State private var port = "22"
    @State private var error: String?
    @State private var authKind = "ssh-agent"
    @State private var password = ""
    @State private var privateKeyPath = ""
    @State private var privateKeyPassphrase = ""
    @State private var preferredTransport = "ssh"
    @State private var saving = false
    var body: some View {
        Form {
            Section {
                TextField("主机名称", text: $name)
                    .font(EloTypography.settingsBody)
                    .accessibilityIdentifier("hostName")
                TextField("Tailscale IP 或主机名", text: $address)
                    .font(HostType.monoInput)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    .accessibilityIdentifier("hostAddress")
                TextField("SSH 用户", text: $username)
                    .font(EloTypography.settingsBody)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("hostUsername")
                HStack {
                    HostRowTitle("端口")
                    Spacer()
                    TextField("22", text: $port)
                        .font(HostType.monoInput)
                        .keyboardType(.numberPad).multilineTextAlignment(.trailing).frame(width: 100)
                }
            } header: {
                EloSettingsSectionHeader("主机信息")
            }
            .listRowBackground(palette.settingsCard)
            if store.isRemote {
                Section {
                    Picker(selection: $authKind) {
                        Text("Mac SSH Agent").tag("ssh-agent")
                        Text("密码").tag("password")
                        Text("Mac 私钥文件").tag("private-key")
                    } label: {
                        HostRowTitle("认证方式")
                    }
                    .font(EloTypography.settingsValue)
                    if authKind == "password" {
                        SecureField(editingHostID == nil ? "SSH 密码" : "SSH 密码（留空保留）", text: $password)
                            .font(EloTypography.settingsBody)
                    }
                    if authKind == "private-key" {
                        TextField(editingHostID == nil ? "Mac 上的私钥路径" : "Mac 私钥路径（留空保留）", text: $privateKeyPath)
                            .font(HostType.monoInput)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        SecureField("私钥口令（可选，留空保留）", text: $privateKeyPassphrase)
                            .font(EloTypography.settingsBody)
                    }
                    Picker(selection: $preferredTransport) {
                        Text("SSH").tag("ssh")
                        Text("Mosh（由 Mac 连接）").tag("mosh")
                    } label: {
                        HostRowTitle("终端连接方式")
                    }
                    .font(EloTypography.settingsValue)
                } header: {
                    EloSettingsSectionHeader("由 Mac 认证")
                } footer: {
                    EloSettingsSectionFooter("密码经加密连接交给 Mac 钥匙串保存；手机不保存主机密码。添加前请在 Mac 确认这台主机的 SSH 指纹。")
                }
                .listRowBackground(palette.settingsCard)
            } else {
                Section {
                    Text("当前添加到本地预览。请先连接 Mac。")
                        .font(EloTypography.settingsValue)
                        .foregroundStyle(palette.secondary)
                }
                .listRowBackground(palette.settingsCard)
            }
            if error != nil {
                Section { ErrorText(text: error) }
                    .listRowBackground(palette.settingsCard)
            }
        }
        .eloSettingsListChrome()
        .listSectionSpacing(14)
        .navigationTitle(editingHostID == nil ? "添加主机" : "编辑主机").navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if let host = store.host(editingHostID) {
                    name = host.name; address = host.address; username = host.username; port = String(host.port); authKind = host.authKind ?? "ssh-agent"; preferredTransport = host.preferredTransport ?? "ssh"
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button(editingHostID == nil ? "添加" : "保存") {
                    saving = true
                    Task { defer { saving = false }; do { onCreated(try await store.saveHost(name: name, address: address, username: username, port: port, hostID: editingHostID, authKind: authKind, password: password, privateKeyPath: privateKeyPath, privateKeyPassphrase: privateKeyPassphrase, preferredTransport: preferredTransport)); password = ""; privateKeyPassphrase = "" }
                    catch { self.error = error.localizedDescription } }
                }.disabled(saving).accessibilityIdentifier("saveHost") }
            }
    }
}

struct HostRouterView: View {
    let hostID: String
    var onOpen: (TerminalSession) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    @State private var confirmDelete = false
    @State private var error: String?
    private struct Source: Equatable {
        let hostID: String
        let connection: UUID
        let instance: String?
    }
    private var source: Source {
        Source(hostID: hostID, connection: store.connectionGeneration, instance: store.remoteInstanceID)
    }
    private struct SessionInput: Equatable {
        let hostID: String
        let sessions: [TerminalSession]
    }

    @State private var tmuxSessions: [JSONValue] = []
    @State private var loading: Source?
    @State private var sessions: [TerminalSession] = []
    @State private var editing = false
    @State private var removingSession: TerminalSession?
    @State private var openingSession = false
    var body: some View {
        List {
            if let host = store.host(hostID) {
                Group {
                    Section {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(host.name)
                                .font(EloTypography.settingsTitle)
                                .tracking(EloTypography.settingsTitleTracking)
                                .foregroundStyle(palette.ink)
                            // Colour stays on the dot; the wording is plain secondary text.
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(host.online ? palette.dotOk : palette.dotOff)
                                    .frame(width: 6, height: 6)
                                    .accessibilityHidden(true)
                                Text(host.online ? "在线" : "离线")
                                    .font(EloTypography.settingsSubtitle)
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    Section {
                        NavigationLink { SessionEditorView(hostID: hostID, onOpen: onOpen) } label: { Label("新建 tmux 会话", systemImage: "plus.rectangle.on.rectangle") }.disabled(!host.online || openingSession).accessibilityIdentifier("newTmux")
                        Button {
                            Task { await openSession(name: "", kind: .shell) }
                        } label: { Label("创建普通终端", systemImage: "terminal") }.disabled(!host.online || openingSession).accessibilityIdentifier("newShell")
                    }
                    if store.isRemote {
                        remoteSessions(for: host)
                        Section {
                            NavigationLink { RemoteFilesView(hostID: hostID) } label: { Label("文件", systemImage: "folder") }.accessibilityIdentifier("hostFiles")
                            NavigationLink { RemoteGitView(hostID: hostID) } label: { Label("Git", systemImage: "arrow.triangle.branch") }.accessibilityIdentifier("hostGit")
                            Button(host.online ? "断开主机" : "连接主机") { Task { do { try await store.command(host.online ? "host:disconnect" : "host:connect", input: ["hostId": .string(hostID)]) } catch { self.error = error.localizedDescription } } }
                        } header: {
                            EloSettingsSectionHeader("工作区")
                        }
                    }
                    savedSessions(for: host)
                    Section {
                        HostInfoRow(title: "地址", value: host.address, mono: true)
                        HostInfoRow(title: "用户", value: host.username, mono: true)
                        HostInfoRow(title: "端口", value: String(host.port), mono: true)
                        HostInfoRow(title: "传输方式", value: host.preferredTransport == "mosh" ? "Mosh（由 Mac 连接）" : "SSH")
                        if store.isRemote { Button("编辑主机", systemImage: "pencil") { editing = true }.accessibilityIdentifier("editHost") }
                    } header: {
                        EloSettingsSectionHeader("连接信息")
                    }
                    Section {
                        Button("只看此主机的 Task") { store.preferences.selectedHostID = hostID; store.preferences.mode = .task; dismiss() }
                        Button("删除主机", role: .destructive) { confirmDelete = true }
                    }
                }
                .listRowBackground(palette.settingsCard)
            } else {
                // Compact empty state on the Settings scale instead of the 22pt system one.
                VStack(spacing: 8) {
                    Image(systemName: "laptopcomputer.slash")
                        .font(.system(size: 20, weight: .regular))
                        .foregroundStyle(palette.muted)
                        .accessibilityHidden(true)
                    Text("主机已移除")
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 28)
                .listRowBackground(Color.clear)
            }
            if error != nil { ErrorText(text: error).listRowBackground(palette.settingsCard) }
        }
        .eloSettingsListChrome()
        .listSectionSpacing(14)
        .labelStyle(HostRowLabelStyle())
        .navigationTitle("连接主机").navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(openingSession)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.disabled(openingSession) } }
            .confirmationDialog("删除这台主机？", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("删除主机", role: .destructive) { Task { do { try await store.deleteHost(hostID); dismiss() } catch { self.error = error.localizedDescription } } }
            } message: { Text(store.isRemote ? "从 Mac 删除这台主机及其连接信息，任务会保留。" : "从预览连接列表移除，保留已有任务。") }
            .task(id: source) {
                tmuxSessions = []
                if store.isRemote { await loadTmux() }
            }
            .sheet(isPresented: $editing) { NavigationStack { AddHostView(editingHostID: hostID) { _ in editing = false } } }
            .confirmationDialog("移除这个连接？", isPresented: Binding(get: { removingSession != nil }, set: { if !$0 { removingSession = nil } }), titleVisibility: .visible, presenting: removingSession) { session in
                Button("移除连接", role: .destructive) {
                    Task { do { try await store.command("session:delete", input: ["sessionId": .string(session.id)]) } catch { self.error = error.localizedDescription } }
                    removingSession = nil
                }
            } message: { _ in Text("移除 Mac 中的连接记录并取消任务关联，远端 tmux 会话继续运行。") }
    }

    private func savedSessions(for host: Host) -> some View {
        let input = SessionInput(hostID: host.id, sessions: store.snapshot.sessions)
        return Section {
            if sessions.isEmpty {
                Text("暂无会话")
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
            }
            ForEach(sessions) { session in
                Button { onOpen(session) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "terminal")
                            .font(HostType.rowGlyph)
                            .opacity(HostType.rowGlyphOpacity)
                            .frame(width: 22)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(session.name)
                                .font(EloTypography.settingsRow)
                                .tracking(EloTypography.settingsRowTracking)
                                .foregroundStyle(.primary)
                            Text(session.kind == .tmux ? "tmux" : "普通终端")
                                .font(EloTypography.settingsSubtitle)
                                .foregroundStyle(palette.secondary)
                        }
                        Spacer(minLength: 8)
                        EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                            .foregroundStyle(palette.muted)
                    }.padding(.vertical, 3)
                }
                .disabled(!host.online || openingSession)
                .accessibilityIdentifier("session.\(session.id)")
                .swipeActions {
                    if store.isRemote { Button("移除", role: .destructive) { removingSession = session } }
                }
            }
            if store.isRemote {
                NavigationLink { RemoteOrderView(hostID: hostID) } label: {
                    Label("会话排序", systemImage: "arrow.up.arrow.down")
                }.accessibilityIdentifier("orderSessions")
            }
        } header: {
            EloSettingsSectionHeader("已有会话")
        }
        .onChange(of: input, initial: true) { _, input in
            let next = input.sessions.filter { $0.hostID == input.hostID }
            if next != sessions { sessions = next }
        }
    }

    private func remoteSessions(for host: Host) -> some View {
        let rows = tmuxSessions
        return Section {
            Button("刷新会话", systemImage: "arrow.clockwise") { Task { await loadTmux() } }
                .disabled(loading != nil)
            ForEach(rows.indices, id: \.self) { index in
                let session = rows[index]
                if let name = session["name"].string {
                    let backend = session["backend"].string
                    let target = session["terminalId"].string ?? name
                    Button {
                        Task { await openSession(name: name, kind: .tmux, existing: true, backend: backend, target: target) }
                    } label: {
                        HStack(spacing: 8) {
                            Text(name)
                                .font(EloTypography.settingsRow)
                                .tracking(EloTypography.settingsRowTracking)
                            Spacer(minLength: 8)
                            if backend == "moshi" {
                                Text("Moshi")
                                    .font(EloTypography.settingsBadge)
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 7).padding(.vertical, 2)
                                    .background(palette.fill, in: Capsule())
                                    .fixedSize()
                            }
                        }
                    }
                    .disabled(!host.online || openingSession)
                    .accessibilityIdentifier("tmux.\(name)")
                }
            }
        } header: {
            EloSettingsSectionHeader("主机上的会话")
        }
    }

    private func openSession(name: String, kind: SessionKind, existing: Bool = false, backend: String? = nil, target: String? = nil) async {
        guard !openingSession else { return }
        if existing, kind == .tmux {
            let sessions = store.snapshot.sessions.lazy.filter { $0.hostID == hostID && $0.kind == .tmux }
            if backend == "moshi" {
                // Daemon terminals are identified strictly by terminalId; never match a stale same-name tmux record.
                if let target, !target.isEmpty,
                   let session = sessions.first(where: { $0.remoteSessionID == target }) {
                    onOpen(session)
                    return
                }
            } else {
                let lookupTarget = target ?? name
                if let session = sessions.first(where: { $0.remoteSessionID == lookupTarget })
                    ?? sessions.first(where: { $0.name == name }) {
                    onOpen(session)
                    return
                }
            }
        }
        openingSession = true; error = nil; defer { openingSession = false }
        do { onOpen(try await store.openSession(hostID: hostID, name: name, directory: "", kind: kind, existing: existing, backend: backend, target: target)) }
        catch { self.error = error.localizedDescription }
    }
    private func loadTmux() async {
        let request = source
        guard loading != request else { return }
        loading = request
        defer { if loading == request { loading = nil } }
        do {
            let sessions = try await store.command("tmux:list", input: ["hostId": .string(hostID)]).array
            guard !Task.isCancelled, request == source, loading == request else { return }
            if sessions != tmuxSessions { tmuxSessions = sessions }
        } catch {
            guard !Task.isCancelled, request == source, loading == request else { return }
            self.error = error.localizedDescription
        }
    }
}

struct SessionEditorView: View {
    let hostID: String
    var initialDirectory: String = ""
    var onOpen: (TerminalSession) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var name = ""
    @State private var directory: String
    @State private var error: String?
    @State private var creating = false

    init(hostID: String, initialDirectory: String = "", onOpen: @escaping (TerminalSession) -> Void) {
        self.hostID = hostID
        self.initialDirectory = initialDirectory
        self.onOpen = onOpen
        _directory = State(initialValue: initialDirectory)
    }
    var body: some View {
        Form {
            Section {
                TextField("例如 project-name", text: $name)
                    .font(EloTypography.settingsBody)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("sessionName")
            } header: {
                EloSettingsSectionHeader("会话名称")
            }
            .listRowBackground(palette.settingsCard)
            Section {
                TextField("/home/user/project", text: $directory)
                    .font(HostType.monoInput)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("sessionDirectory")
            } header: {
                EloSettingsSectionHeader("初始目录（可选）")
            } footer: {
                EloSettingsSectionFooter(store.isRemote ? "在所选主机上创建真实 tmux 会话。支持中英文字母、数字、短横线和下划线。初始目录请填写绝对路径。" : "当前创建预览会话，不在远端执行命令。")
            }
            .listRowBackground(palette.settingsCard)
            if error != nil {
                Section { ErrorText(text: error) }
                    .listRowBackground(palette.settingsCard)
            }
        }
        .eloSettingsListChrome()
        .listSectionSpacing(14)
        .disabled(creating).navigationTitle("新建 tmux").navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(creating).navigationBarBackButtonHidden(creating)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(creating ? "创建中" : "创建") {
                guard !creating else { return }
                creating = true; error = nil
                Task { defer { creating = false }; do { onOpen(try await store.openSession(hostID: hostID, name: name, directory: directory, kind: .tmux)) }
                catch { self.error = error.localizedDescription } }
            }.disabled(creating || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityIdentifier("createSession") } }
    }
}

// MARK: - Settings-scale pieces shared by the host screens

private enum HostType {
    /// Address, port and path inputs: the 13.5pt input size in a monospaced face, so they line up
    /// with the neighbouring text inputs instead of dropping to the 11pt metadata size.
    static let monoInput = EloTypography.settingsBody.monospaced()
    /// An SF Symbol in a row: the same 16.5pt glyph in a 22pt column as the shared `RowGlyph`.
    static let rowGlyph = Font.system(size: 16.5, weight: .regular)
    static let rowGlyphOpacity = 0.82
}

/// The 14pt title of a row.
private struct HostRowTitle: View {
    let title: String
    @Environment(\.moshiPalette) private var palette

    init(_ title: String) { self.title = title }

    var body: some View {
        Text(title)
            .font(EloTypography.settingsRow)
            .tracking(EloTypography.settingsRowTracking)
            .foregroundStyle(palette.ink)
    }
}

/// A read-only line: 14pt title and a muted value, at 13pt or at the 11pt mono size for addresses and ports.
private struct HostInfoRow: View {
    let title: String
    let value: String
    var mono = false
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        LabeledContent {
            Text(value)
                .font(mono ? EloTypography.settingsMono : EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.trailing)
        } label: {
            HostRowTitle(title)
        }
    }
}

/// `Label` rows on the Settings scale: a glyph column and a 14pt title. Both keep the row's own
/// colour, so a disabled row still dims as a whole.
private struct HostRowLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 12) {
            configuration.icon
                .font(HostType.rowGlyph)
                .opacity(HostType.rowGlyphOpacity)
                .frame(width: 22)
            configuration.title
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
        }
    }
}
