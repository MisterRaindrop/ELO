import SwiftUI
import MoshiCore

/// The first line of every task row: the Agent's mark, the project, and its state.
struct TaskStatusLine: View {
    let task: WorkTask
    var statusOverride: String?
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        let (status, activity) = statusOverride.map { ($0, AgentActivity.waiting) } ?? state
        HStack(spacing: 6) {
            if !task.assistant.isEmpty { AgentMark(assistant: task.assistant).equatable() }
            Text(project).lineLimit(1)
            Spacer(minLength: 6)
            if store.isFocused(task.id) { Image(systemName: "star.fill").foregroundStyle(palette.claude).accessibilityLabel("已聚焦") }
            AgentActivityMark(activity: activity).accessibilityHidden(true)
            Text(status).fontWeight(.bold).foregroundStyle(activity.color(palette)).lineLimit(1)
        }
        .font(.caption).foregroundStyle(palette.secondary)
    }
    private var project: String {
        if let repo = task.repo, !repo.isEmpty { return (repo as NSString).lastPathComponent }
        return store.snapshot.stages.first { $0.id == task.stageID }?.title ?? "任务"
    }
    /// The session's state, not the task's list: the list already shows on the left.
    private var state: (String, AgentActivity) {
        if task.completed == true { return ("已完成", .ready) }
        guard let session = store.session(task.sessionID) else { return ("未关联会话", .unknown) }
        if store.host(session.hostID)?.online == false { return ("主机离线", .offline) }
        let activity = AgentActivity(session.state)
        return (activity.label, activity)
    }
}

/// A small colored tile for the Agent that runs the task.
private struct AgentMark: View, Equatable {
    private static let claude = Color(hex: 0xd97757)
    private static let codex = Color(hex: 0x10a37f)
    private static let other = Color(hex: 0x8a91a0)
    let assistant: String
    var body: some View {
        let name = assistant.lowercased()
        let color = name.contains("claude") ? Self.claude : name.contains("codex") || name.contains("gpt") ? Self.codex : Self.other
        Text(assistant.first.map { String($0).uppercased() } ?? "·")
            .font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
            .frame(width: 16, height: 16)
            .background(color, in: .rect(cornerRadius: 5))
            .accessibilityLabel(assistant)
    }
}

/// "host · Agent", without a dangling separator when the session has no Agent.
@MainActor private func hostLine(_ task: WorkTask, host: Host?) -> String {
    [host?.name ?? "未关联主机", task.assistant].filter { !$0.isEmpty }.joined(separator: " · ")
}

/// Three lines: project and state, title, then host, Agent and checklist.
struct TaskRow: View {
    let task: WorkTask
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        let host = store.hostForTask(task)
        VStack(alignment: .leading, spacing: 4) {
            TaskStatusLine(task: task)
            Text(task.title).font(.system(size: 16, weight: .bold)).foregroundStyle(task.completed == true ? palette.secondary : palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                Text(hostLine(task, host: host)).lineLimit(1)
                    .padding(.horizontal, 7).padding(.vertical, 3)
                    .background(palette.fill, in: Capsule())
                Spacer(minLength: 6)
                if let checklist = task.checklist, !checklist.isEmpty {
                    Text("\(checklist.count { $0.done })/\(checklist.count) 项").monospacedDigit()
                }
                Text(task.updatedAt, style: .relative).lineLimit(1)
            }.font(.caption).foregroundStyle(palette.secondary)
            if !task.note.isEmpty { Text(task.note).font(.caption).foregroundStyle(palette.secondary).lineLimit(2) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        .opacity(host?.online == false ? 0.55 : 1)
    }
}

/// A task blocked on the user; it opens through the same `task.<id>` button as
/// any other row, since a task shows once on the page. When its Agent is waiting on a permission prompt
/// the Mac can answer, the card shows the request with 拒绝 / 批准 right here.
struct AttentionCard: View {
    let task: WorkTask
    var open: () -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var approval: JSONValue?
    @State private var approvalSource: ApprovalSource?
    @State private var decisionRevision = 0
    @State private var deciding = false
    @State private var error: String?

    private struct ApprovalSource: Equatable {
        let deviceID: String
        let hostID: String
        let sessionID: String
    }

    var body: some View {
        let state = store.session(task.sessionID)?.state
        let source = approvalContext
        let current = approvalSource == source ? approval : nil
        let sequence = current?["canAnswer"].bool == true ? current?["permissionSeq"].number : nil
        VStack(alignment: .leading, spacing: 8) {
            Button(action: open) {
                VStack(alignment: .leading, spacing: 4) {
                    TaskStatusLine(task: task, statusOverride: sequence != nil ? "等你批准" : AgentActivity(state) == .waiting ? "等你确认" : "待你处理")
                    Text(task.title).font(.system(size: 16, weight: .bold)).foregroundStyle(palette.ink).fixedSize(horizontal: false, vertical: true)
                    Text(hostLine(task, host: store.hostForTask(task))).font(.caption.monospaced()).foregroundStyle(palette.secondary).lineLimit(1)
                }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityIdentifier("task.\(task.id)")
            if let ask = ask(for: current) {
                Text(ask).font(.caption.monospaced()).foregroundStyle(palette.need).lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 9).padding(.vertical, 7)
                    .background(palette.needBackground, in: .rect(cornerRadius: 10))
            }
            if let error { Text(error).font(.caption).foregroundStyle(palette.bad) }
            HStack(spacing: 8) {
                if let source, let sequence {
                    pill("拒绝", foreground: palette.bad, background: palette.badBackground, id: "attention.deny.\(task.id)") {
                        Task { await decide(false, sequence: sequence, source: source) }
                    }
                    pill("批准", foreground: palette.onAccent, background: palette.accent, id: "attention.allow.\(task.id)") {
                        Task { await decide(true, sequence: sequence, source: source) }
                    }
                } else {
                    pill(AgentActivity(state) == .waiting ? "去终端处理" : "打开", foreground: palette.ink, background: palette.fill, id: "attention.open.\(task.id)", action: open)
                }
            }.disabled(deciding)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("attention.\(task.id)")
        .task(id: source) {
            guard let source else { return }
            while !Task.isCancelled {
                await load(source)
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
            }
        }
    }

    private var approvalContext: ApprovalSource? {
        guard let session = store.session(task.sessionID), AgentActivity(session.state) == .waiting,
              let deviceID = store.client(forSessionID: session.id)?.credentials.deviceID,
              store.host(session.hostID)?.online == true,
              store.supports(command: "mobile:session-approval", forSessionID: session.id),
              store.supports(command: "mobile:session-approval-decide", forSessionID: session.id) else { return nil }
        return ApprovalSource(deviceID: deviceID, hostID: session.hostID, sessionID: session.id)
    }

    private var currentApproval: JSONValue? { approvalSource == approvalContext ? approval : nil }

    private func ask(for current: JSONValue?) -> String? {
        if let approval = current {
            let summary = AgentToolSummary(name: approval["tool"].string ?? "", input: approval["input"].string ?? "")
            let tool = approval["tool"].string ?? ""
            if !summary.detail.isEmpty { return tool.isEmpty ? summary.detail : "\(tool)：\(summary.detail)" }
            if let prompt = approval["prompt"].string, !prompt.isEmpty { return prompt }
            if !tool.isEmpty { return tool }
        }
        return task.note.isEmpty ? nil : task.note
    }

    private func pill(_ title: String, foreground: Color, background: Color, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Group { if deciding && title == "批准" { ProgressView() } else { Text(title) } }
                .font(.subheadline.weight(.semibold)).foregroundStyle(foreground)
                .frame(maxWidth: .infinity, minHeight: 38).background(background, in: Capsule())
        }.buttonStyle(.plain).accessibilityIdentifier(id)
    }

    private func load(_ source: ApprovalSource) async {
        guard !deciding else { return }
        let revision = decisionRevision
        do {
            let next = try await store.command("mobile:session-approval", input: [
                "hostId": .string(source.hostID), "sessionId": .string(source.sessionID)
            ])
            guard !Task.isCancelled, !deciding, decisionRevision == revision, approvalContext == source else { return }
            let value = next["open"].bool == true ? next : nil
            if approvalSource != source { approvalSource = source }
            if approval != value { approval = value }
        } catch {
            // Keep previous approval state on transient polling errors to prevent UI flicker.
            return
        }
    }

    /// The Mac presses the key only while this same request is open.
    private func decide(_ allow: Bool, sequence: Double, source: ApprovalSource) async {
        guard !deciding, approvalContext == source, currentApproval?["permissionSeq"].number == sequence else { return }
        deciding = true
        defer { deciding = false }
        let connection = store.connectionGeneration
        if allow {
            let verified = await BiometricSecurityManager.shared.authenticateForApproval(
                reason: EloL10n.t("Authenticate to approve this remote session action", zh: "验证身份以批准远程会话操作")
            )
            guard verified else { return }
        }
        guard !Task.isCancelled, store.connectionGeneration == connection, approvalContext == source, currentApproval?["permissionSeq"].number == sequence else { return }
        decisionRevision += 1
        do {
            _ = try await store.command("mobile:session-approval-decide", input: ["hostId": .string(source.hostID),
                "sessionId": .string(source.sessionID), "permissionSeq": .number(sequence), "approve": .bool(allow)])
            approval = nil; error = nil
            await store.refreshRemote()
        } catch { self.error = error.localizedDescription }
    }
}

enum FeedFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部"
    case attention = "待处理"
    case focused = "★ 聚焦"
    case working = "工作中"

    var id: String { rawValue }
}

struct FeedView: View {
    @Binding var path: [AppRoute]
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var query = ""
    @State private var filter: FeedFilter = .all
    @State private var filtersVisible = false
    @State private var settledExpanded = false
    @State private var sheet: AppSheet?
    @State private var taskToDelete: WorkTask?
    @State private var sessionToRemove: TerminalSession?
    @State private var error: String?

    @State private var result: FeedListInput.Sections?
    private typealias Sections = FeedListInput.Sections

    var body: some View {
        let input = FeedListInput(
            source: WorkspaceListSource(snapshot: store.snapshot, connection: store.connectionGeneration, query: query),
            filter: filter, hostID: store.preferences.selectedHostID,
            focusIDs: filter == .focused ? store.preferences.focusedTaskIDs : []
        )
        let sections = result?.input == input ? result : nil
        NavigationStack(path: $path) {
            ZStack {
                WorkspaceBackground()
                list(sections ?? Sections(input: input))
                    .task(id: input) {
                        let next = await input.sections()
                        if !Task.isCancelled { result = next }
                    }
            }
            .foregroundStyle(palette.ink)
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: AppRoute.self) { AppDestination(route: $0) }
            .sheet(item: $sheet) { item in
                NavigationStack { sheetContent(item) }
                    .tint(palette.link)
                    .presentationDragIndicator(.visible)
            }
            .alert("暂时无法完成", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("知道了", role: .cancel) { error = nil }
            } message: { Text(error ?? "") }
            .confirmationDialog("删除这个任务？", isPresented: Binding(
                get: { taskToDelete != nil }, set: { if !$0 { taskToDelete = nil } }
            ), titleVisibility: .visible, presenting: taskToDelete) { task in
                Button("删除任务", role: .destructive) { Task { await removeTask(task.id) } }
            } message: { _ in
                Text(store.isRemote ? "从 Mac 删除任务，远端终端会话继续运行。" : "从预览列表移除任务。")
            }
            .confirmationDialog("移除这个连接？", isPresented: Binding(
                get: { sessionToRemove != nil }, set: { if !$0 { sessionToRemove = nil } }
            ), titleVisibility: .visible, presenting: sessionToRemove) { session in
                Button("移除连接", role: .destructive) { Task { await removeSession(session.id) } }
            } message: { _ in
                Text("移除 Mac 中的连接记录，远端 tmux 会话继续运行。")
            }
        }
    }

    private func list(_ sections: Sections) -> some View {
        List {
            Section {
                header.listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 4, trailing: 2))
            }.listSectionSeparator(.hidden)

            if store.isRemote, store.connectionError != nil { connectionTroubleshooting }
            if let error = store.persistenceError {
                Section {
                    ErrorText(text: error)
                    if store.isRemote {
                        Button("检查手机存储") { sheet = .storage }.accessibilityIdentifier("home.storage")
                    }
                }.listRowBackground(palette.card)
            }
            if !sections.attention.isEmpty || !sections.waitingSessions.isEmpty { attentionSection(sections) }

            Section {
                if sections.active.isEmpty {
                    Text("没有匹配的活跃会话").font(.subheadline).foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity, minHeight: 42)
                }
                ForEach(sections.active) { item in row(item, hosts: sections.hosts, siblings: sections.activeSessionIDs) }
            } header: {
                Text("Active · \(sections.active.count)").font(.footnote.weight(.semibold)).textCase(nil)
            }
            .listRowBackground(palette.card)

            Section {
                Button {
                    withAnimation(.snappy) { settledExpanded.toggle() }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: settledExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption.weight(.semibold)).accessibilityHidden(true)
                        Text("Settled · \(sections.settled.count)").font(.footnote.weight(.semibold))
                        Spacer()
                        Text(settledExpanded ? "收起" : "展开").font(.footnote)
                    }
                    .foregroundStyle(palette.secondary)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .accessibilityIdentifier("home.done")

                if settledExpanded {
                    ForEach(sections.settled) { item in row(item, hosts: sections.hosts, siblings: []) }
                }
            }

        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(12)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .contentMargins(.top, 6)
        .contentMargins(.bottom, BottomTabBar.clearance, for: .scrollContent)
        .statusBarScrim()
        .refreshable { await store.refreshRemote() }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("动态").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
            HomeSearchBar(query: $query, identifier: "home.searchField") {
                Button {
                    withAnimation(.snappy) { filtersVisible.toggle() }
                } label: {
                    toolbarIcon("line.3.horizontal.decrease", highlighted: filtersVisible || filter != .all)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("筛选会话")
                .accessibilityIdentifier("home.search")
                .accessibilityAddTraits(filtersVisible ? .isSelected : [])

                Button {
                    sheet = store.isRemote ? .newTask : .sessionPicker
                } label: {
                    toolbarIcon("folder.badge.plus")
                }
                .buttonStyle(.plain)
                .accessibilityLabel(store.isRemote ? "新建任务" : "选择主机")
                .accessibilityIdentifier("newTask")

                Menu {
                    Button("新建会话", systemImage: "terminal") { sheet = .sessionPicker }
                    if store.isRemote {
                        Button("新建任务", systemImage: "checklist") { sheet = .newTask }
                    }
                } label: {
                    toolbarIcon("square.and.pencil")
                }
                .buttonStyle(.plain)
                .accessibilityLabel("新建会话或任务")
            }
            if filtersVisible {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(FeedFilter.allCases) { option in
                            HomeFilterChip(title: option.rawValue, selected: filter == option) { filter = option }
                                .accessibilityIdentifier("feed.filter.\(option.rawValue)")
                        }
                    }.padding(.vertical, 2)
                }
            }
            if let hostID = store.preferences.selectedHostID, let host = store.host(hostID) {
                Button {
                    store.preferences.selectedHostID = nil
                } label: {
                    Label(host.name, systemImage: "xmark.circle.fill")
                        .font(.footnote).foregroundStyle(palette.link)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除主机筛选：\(host.name)")
            }
        }
    }

    private func toolbarIcon(_ symbol: String, highlighted: Bool = false) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(highlighted ? palette.link : palette.ink2)
            .frame(width: 36, height: 44)
            .background {
                if highlighted { RoundedRectangle(cornerRadius: 8).fill(palette.runBackground).padding(.vertical, 5) }
            }
            .contentShape(Rectangle())
    }

    private var connectionTroubleshooting: some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                Label("连不上 \(store.macName)", systemImage: "wifi.exclamationmark")
                    .font(.subheadline.weight(.semibold)).foregroundStyle(palette.need)
                Text("请确认 Mac 已唤醒、ELO 的手机连接服务已开启，并且两端网络可达。")
                    .font(.footnote).foregroundStyle(palette.secondary)
                HStack {
                    Button("重新连接") { Task { await store.refreshRemote() } }
                        .buttonStyle(.borderedProminent).accessibilityIdentifier("home.reconnect")
                    Button("连接设置") { sheet = .macConnection }.buttonStyle(.bordered)
                }.controlSize(.small)
            }.padding(.vertical, 4)
        }.listRowBackground(palette.needBackground)
    }

    private func attentionSection(_ sections: Sections) -> some View {
        Section {
            ForEach(sections.attention) { task in
                AttentionCard(task: task, open: { open(task, siblings: sections.activeSessionIDs) })
                    .listRowBackground(palette.needBackground)
                    .listRowInsets(EdgeInsets(top: 12, leading: 14, bottom: 12, trailing: 14))
                    .contextMenu { taskActions(task, siblings: sections.activeSessionIDs) }
            }
            ForEach(sections.waitingSessions) { session in
                Button { open(session, siblings: sections.activeSessionIDs) } label: {
                    SessionFeedRow(session: session, host: sections.hosts[session.hostID]).equatable()
                }
                .buttonStyle(.plain)
                .listRowBackground(palette.needBackground)
                .accessibilityIdentifier("session.\(session.id)")
            }
        } header: {
            Label {
                Text("置顶 · 待审批")
            } icon: {
                Circle().fill(palette.needDot).frame(width: 7, height: 7)
            }
            .font(.footnote.weight(.semibold)).foregroundStyle(palette.need)
            .textCase(nil).accessibilityIdentifier("attention.header")
        }
    }

    @ViewBuilder private func row(_ item: FeedListInput.Item, hosts: [String: Host], siblings: [String]) -> some View {
        if let task = item.task {
            Button { open(task, siblings: siblings) } label: { TaskRow(task: task) }
                .buttonStyle(.plain)
                .accessibilityIdentifier(item.id)
                .contextMenu { taskActions(task, siblings: siblings) }
                .swipeActions(edge: .leading) {
                    Button(store.isFocused(task.id) ? "取消聚焦" : "聚焦") { store.toggleFocus(task.id) }.tint(palette.claude)
                }
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button("删除", role: .destructive) { taskToDelete = task }
                    Button("修改") { sheet = .editTask(task.id) }.tint(.orange)
                    Button("信息") { sheet = .taskDetail(task.id) }.tint(palette.link)
                }
                .listRowBackground(palette.card)
        } else if let session = item.session {
            Button { open(session, siblings: siblings) } label: { SessionFeedRow(session: session, host: hosts[session.hostID]).equatable() }
                .buttonStyle(.plain)
                .accessibilityIdentifier(item.id)
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    if store.isRemote && session.id.hasPrefix("manual:") {
                        Button("移除", role: .destructive) { sessionToRemove = session }
                    }
                    Button("信息") { sheet = .sessionDetail(session.id) }.tint(palette.link)
                }
                .listRowBackground(palette.card)
        }
    }

    @ViewBuilder private func taskActions(_ task: WorkTask, siblings: [String]) -> some View {
        Button("打开会话", systemImage: "terminal") { open(task, siblings: siblings) }
        Button(store.isFocused(task.id) ? "取消聚焦" : "聚焦", systemImage: store.isFocused(task.id) ? "star.slash" : "star") { store.toggleFocus(task.id) }
        Button("连接信息", systemImage: "info.circle") { sheet = .taskDetail(task.id) }
        Button("修改任务", systemImage: "pencil") { sheet = .editTask(task.id) }
        Button("删除任务", systemImage: "trash", role: .destructive) { taskToDelete = task }
    }

    private func open(_ task: WorkTask, siblings: [String]) {
        guard let session = store.session(task.sessionID) else {
            sheet = .taskDetail(task.id)
            return
        }
        open(session, siblings: siblings)
    }

    private func open(_ session: TerminalSession, siblings: [String]) {
        do {
            try store.validateHost(session.hostID)
            let ids = siblings.contains(session.id) ? siblings : [session.id] + siblings
            path.append(.session(id: session.id, siblingIDs: ids))
        } catch { self.error = error.localizedDescription }
    }

    private func removeTask(_ id: String) async {
        do { try await store.removeTask(id) }
        catch { self.error = error.localizedDescription }
    }

    private func removeSession(_ id: String) async {
        do { try await store.command("session:delete", input: ["sessionId": .string(id)]) }
        catch { self.error = error.localizedDescription }
    }

    @ViewBuilder private func sheetContent(_ item: AppSheet) -> some View {
        switch item {
        case .storage: CacheRecoveryView()
        case .macConnection: MacConnectionView()
        case .newTask: RemoteTaskEditor()
        case .sessionPicker:
            FeedSessionPicker { session in
                sheet = nil
                open(session, siblings: result?.activeSessionIDs ?? [])
            }
        case .taskDetail(let id): TaskInfoView(taskID: id)
        case .editTask(let id):
            if store.isRemote { RemoteTaskEditor(taskID: id) } else { EditTaskView(taskID: id) }
        case .sessionDetail(let id): SessionConnectionInfo(sessionID: id)
        default: EmptyView()
        }
    }
}

private struct FeedSessionPicker: View {
    var open: (TerminalSession) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            if store.snapshot.hosts.isEmpty {
                ContentUnavailableView("暂无主机", systemImage: "desktopcomputer", description: Text("请在「系统」中连接 Mac，或添加一台主机。"))
            }
            ForEach(store.snapshot.hosts) { host in
                NavigationLink {
                    HostRouterView(hostID: host.id, onOpen: open)
                } label: {
                    LabeledContent(host.name, value: host.online ? "在线" : "离线")
                }
            }
        }
        .navigationTitle("选择主机")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
    }
}

private struct SessionFeedRow: View, Equatable {
    let session: TerminalSession
    let host: Host?
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.session == rhs.session && lhs.host == rhs.host
    }
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let activity: AgentActivity = host?.online == true ? AgentActivity(session.state) : .offline
        HStack(spacing: 8) {
            AgentActivityMark(activity: activity).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(session.name).font(.body.weight(.semibold))
                Text(session.directory).font(.caption.monospaced()).lineLimit(1).foregroundStyle(palette.secondary)
                Text([host?.name ?? "未关联主机", session.kind == .tmux ? "tmux" : "终端"].joined(separator: " · "))
                    .font(.caption).foregroundStyle(palette.secondary)
            }
            Spacer(minLength: 4)
            AgentActivityBadge(activity: activity)
        }
        .frame(minHeight: 50)
        .contentShape(Rectangle())
    }
}

private struct SessionConnectionInfo: View {
    let sessionID: String
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            if let session = store.session(sessionID) {
                Section { Text(session.name).font(.headline) }
                Section("连接信息") {
                    LabeledContent("主机", value: store.host(session.hostID)?.name ?? "未关联主机")
                    LabeledContent("目录", value: session.directory)
                    LabeledContent("类型", value: session.kind == .tmux ? "tmux" : "普通终端")
                }
            } else {
                ContentUnavailableView("会话已移除", systemImage: "terminal")
            }
        }
        .navigationTitle("会话信息")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
    }
}
