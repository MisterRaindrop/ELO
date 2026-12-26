import SwiftUI
import MoshiCore

enum WorkspaceRoute: Hashable {
    case app(AppRoute)
    case workbench(WorkbenchTool)
}

enum WorkbenchTool: String, CaseIterable, Identifiable {
    case reviews, board, automation, knowledge, web, simulator, mcp

    var id: String { rawValue }

    var title: String {
        switch self {
        case .reviews: "PR / MR 审查"
        case .board: "任务看板与聚焦"
        case .automation: "自动化与 Autopilot"
        case .knowledge: "知识库与 Skills"
        case .web: "网页隧道"
        case .simulator: "实时画面"
        case .mcp: "MCP Servers"
        }
    }

    var detail: String {
        switch self {
        case .reviews: "GitHub PR · GitLab MR"
        case .board: "阶段 · 聚焦 ★ · 子任务"
        case .automation: "定时计划 · 退避重试"
        case .knowledge: "文档 · 记忆 · 技能"
        case .web: "打开终端本地 Web 服务"
        case .simulator: "iOS 模拟器 · Mac 应用窗口"
        case .mcp: "Mac Hub 的 MCP 配置"
        }
    }

    var symbol: String {
        switch self {
        case .reviews: "arrow.triangle.branch"
        case .board: "checklist"
        case .automation: "clock.arrow.circlepath"
        case .knowledge: "books.vertical"
        case .web: "globe"
        case .simulator: "macwindow.on.rectangle"
        case .mcp: "server.rack"
        }
    }
}

struct WorkspacesView: View {
    @Binding var path: [WorkspaceRoute]
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var query = ""
    @State private var workbenchOpen = false
    @State private var collapsedHosts: Set<String> = []
    @State private var collapsedBranches: Set<BranchID> = []
    @State private var sheet: AppSheet?
    @State private var error: String?
    @State private var wakingIDs: Set<String> = []

    private struct BranchID: Hashable {
        var host: String
        var repo: String
        var directory: String? = nil
    }

    @State private var result: WorkspaceTree?

    var body: some View {
        NavigationStack(path: $path) {
            ZStack {
                WorkspaceBackground()
                tree
            }
            .foregroundStyle(palette.ink)
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: WorkspaceRoute.self) { route in
                switch route {
                case .app(let app): AppDestination(route: app)
                case .workbench(let tool): workbenchDestination(tool)
                }
            }
            .sheet(item: $sheet) { item in
                NavigationStack { sheetContent(item) }
                    .tint(palette.link)
                    .presentationDragIndicator(.visible)
            }
            .alert("暂时无法打开", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("知道了", role: .cancel) { error = nil }
            } message: { Text(error ?? "") }
        }
    }

    private var tree: some View {
        let input = WorkspaceListSource(snapshot: store.snapshot, connection: store.connectionGeneration, query: query)
        let needle = input.query
        let tree = result?.input == input ? result : nil
        let hosts = tree?.hosts ?? []
        let unassigned = tree?.unassigned ?? []

        return List {
            Section {
                header.listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 4, trailing: 2))
            }.listSectionSeparator(.hidden)

            Section {
                if tree != nil && hosts.isEmpty && unassigned.isEmpty {
                    ContentUnavailableView(needle.isEmpty ? "暂无主机" : "没有匹配的工作区",
                        systemImage: needle.isEmpty ? "desktopcomputer" : "magnifyingglass")
                        .listRowBackground(palette.card)
                }
                if let first = hosts.first {
                    hostRows(first, searching: !needle.isEmpty)
                        .listRowBackground(palette.card)
                }
            } header: { treeHeader }

            ForEach(hosts.dropFirst()) { branch in
                Section {
                    hostRows(branch, searching: !needle.isEmpty)
                        .listRowBackground(palette.card)
                }
            }
            if !unassigned.isEmpty {
                Section("未关联会话") {
                    ForEach(unassigned) { task in taskRow(task, session: nil, siblings: [], depth: 0) }
                }.listRowBackground(palette.card)
            }

            if needle.isEmpty {
                Section {
                    Button("添加主机", systemImage: "plus") { sheet = .addHost }
                        .accessibilityIdentifier("addHost")
                }.listRowBackground(palette.card)
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(12)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .contentMargins(.top, 6)
        .contentMargins(.bottom, BottomTabBar.clearance, for: .scrollContent)
        .statusBarScrim()
        .task(id: input) {
            let next = await WorkspaceTree.build(input)
            if !Task.isCancelled { result = next }
        }
        .refreshable { await store.refreshRemote() }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("工作区").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                Button { workbenchOpen.toggle() } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(workbenchOpen ? palette.link : palette.ink)
                        .frame(width: 34, height: 34)
                        .background(palette.card, in: Circle())
                        .overlay(Circle().strokeBorder(palette.line, lineWidth: 0.5))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("工作台功能")
                .accessibilityIdentifier("workspaces.workbench")
                .popover(isPresented: $workbenchOpen, arrowEdge: .top) {
                    workbenchMenu.presentationCompactAdaptation(.popover)
                }
            }
            HomeSearchBar(query: $query, identifier: "workspaces.search") { EmptyView() }
        }
    }

    private var workbenchMenu: some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(WorkbenchTool.allCases) { tool in
                    Button {
                        workbenchOpen = false
                        path.append(.workbench(tool))
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: tool.symbol)
                                .foregroundStyle(palette.link).frame(width: 24)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(tool.title).font(.subheadline.weight(.semibold)).foregroundStyle(palette.ink)
                                Text(tool.detail).font(.caption).foregroundStyle(palette.secondary)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .frame(minHeight: 48)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if tool != .mcp { Divider().padding(.leading, 50) }
                }
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(idealWidth: 286, maxWidth: 320, idealHeight: 356, maxHeight: 430)
        .padding(.vertical, 4)
    }

    private var treeHeader: some View {
        HStack {
            Text("主机与工作区").font(.footnote.weight(.semibold))
            Spacer()
            if store.isRemote {
                Button {
                    sheet = .hostOrder
                } label: {
                    Label("排序", systemImage: "arrow.up.arrow.down")
                        .font(.footnote.weight(.medium))
                }
                .buttonStyle(.plain)
                .foregroundStyle(palette.link)
                .accessibilityIdentifier("orderHosts")
            }
        }.textCase(nil)
    }

    @ViewBuilder private func hostRows(_ tree: WorkspaceTree.Branch, searching: Bool) -> some View {
        let host = tree.host
        let expanded = searching || !collapsedHosts.contains(host.id)
        HStack(spacing: 12) {
            Button {
                withAnimation(.snappy) {
                    if collapsedHosts.contains(host.id) { collapsedHosts.remove(host.id) }
                    else { collapsedHosts.insert(host.id) }
                }
            } label: {
                HStack(spacing: 9) {
                    chevron(expanded)
                    Circle().fill(host.online ? palette.okDot : palette.faint)
                        .frame(width: 7, height: 7).accessibilityHidden(true)
                    Text(host.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if let envState = WorktreeEnvironmentState.resolve(host: host) {
                        WorktreeEnvironmentBadge(
                            state: envState,
                            isWaking: wakingIDs.contains(host.id),
                            onWake: envState.isHibernated ? { wake(id: host.id) } : nil
                        )
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(searching)
            .accessibilityValue("\(host.online ? "在线" : "离线") · \(expanded ? "已展开" : "已折叠")")
            .accessibilityIdentifier("host.\(host.id)")
            Button {
                sheet = .host(host.id)
            } label: {
                HStack(spacing: 4) {
                    Text("路由")
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).accessibilityHidden(true)
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.link)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(host.name) 路由")
            .accessibilityIdentifier("hostRouter.\(host.id)")
        }
        if expanded {
            if tree.repos.isEmpty {
                Text("暂无会话").font(.caption).foregroundStyle(palette.secondary).padding(.leading, 19)
            }
            ForEach(tree.repos) { repo in
                repoRows(repo, host: host, siblings: tree.siblings, searching: searching)
            }
        }
    }

    @ViewBuilder private func repoRows(_ repo: WorkspaceTree.Repository, host: Host, siblings: [String], searching: Bool) -> some View {
        let repoID = BranchID(host: host.id, repo: repo.id)
        branchRow(repo.id == "~" ? "主目录" : pathName(repo.id), symbol: "folder", id: repoID, depth: 1, searching: searching)
        if searching || !collapsedBranches.contains(repoID) {
            ForEach(repo.directories, id: \.self) { directory in
                let children = repo.entries[directory, default: []]
                let nested = directory != repo.id && directory != "~"
                let worktreeID = BranchID(host: host.id, repo: repo.id, directory: directory)
                if nested {
                    branchRow(pathName(directory), symbol: "arrow.triangle.branch",
                        id: worktreeID, depth: 2, searching: searching)
                }
                if !nested || searching || !collapsedBranches.contains(worktreeID) {
                    ForEach(children) { entry in sessionRows(entry, host: host, siblings: siblings, depth: nested ? 3 : 2) }
                }
            }
        }
    }

    private func branchRow(_ title: String, symbol: String, id: BranchID, depth: Int, searching: Bool) -> some View {
        let expanded = searching || !collapsedBranches.contains(id)
        return Button {
            withAnimation(.snappy) {
                if collapsedBranches.contains(id) { collapsedBranches.remove(id) }
                else { collapsedBranches.insert(id) }
            }
        } label: {
            HStack(spacing: 8) {
                chevron(expanded)
                Image(systemName: symbol).foregroundStyle(palette.secondary).accessibilityHidden(true)
                Text(title).font(.subheadline.weight(.medium)).lineLimit(1)
            }
            .padding(.leading, CGFloat(depth) * 14)
            .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(searching)
        .accessibilityValue(expanded ? "已展开" : "已折叠")
    }

    @ViewBuilder private func sessionRows(_ entry: WorkspaceTree.Entry, host: Host, siblings: [String], depth: Int) -> some View {
        let session = entry.session
        Button {
            open(session, siblings: siblings)
        } label: {
            let activity: AgentActivity = host.online ? AgentActivity(session.state) : .offline
            HStack(spacing: 8) {
                AgentActivityMark(activity: activity).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(session.name).font(.subheadline.weight(.medium)).lineLimit(1)
                    HStack(spacing: 6) {
                        Text(activity.label).font(.caption).foregroundStyle(palette.secondary)
                        if let envState = WorktreeEnvironmentState.resolve(host: host, session: session) {
                            WorktreeEnvironmentBadge(
                                state: envState,
                                isWaking: wakingIDs.contains(session.id),
                                onWake: envState.isHibernated ? { wake(id: session.id) } : nil
                            )
                        }
                    }
                }
                Spacer(minLength: 4)
                chevron(false)
            }
            .padding(.leading, CGFloat(depth) * 14)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("session.\(session.id)")

        ForEach(entry.tasks) { task in
            taskRow(task, session: session, siblings: siblings, depth: depth + 1)
        }
    }

    private func taskRow(_ task: WorkTask, session: TerminalSession?, siblings: [String], depth: Int) -> some View {
        Button {
            if let session { open(session, siblings: siblings) }
            else { sheet = .taskDetail(task.id) }
        } label: {
            HStack(spacing: 8) {
                let focused = store.isFocused(task.id)
                Image(systemName: focused ? "star.fill" : task.completed == true ? "checkmark.circle" : "checklist")
                    .foregroundStyle(focused ? palette.claude : palette.secondary)
                VStack(alignment: .leading, spacing: 3) {
                    Text(task.title).font(.subheadline).lineLimit(1)
                    if !task.note.isEmpty {
                        Text(task.note).font(.caption).lineLimit(1).foregroundStyle(palette.secondary)
                    }
                }
                Spacer(minLength: 4)
                chevron(false)
            }
            .padding(.leading, CGFloat(depth) * 14)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("workspace.task.\(task.id)")
    }

    private func chevron(_ expanded: Bool) -> some View {
        Image(systemName: expanded ? "chevron.down" : "chevron.right")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(palette.faint)
            .frame(width: 12)
            .accessibilityHidden(true)
    }

    private func pathName(_ path: String) -> String { (path as NSString).lastPathComponent }

    private func wake(id: String) {
        guard !wakingIDs.contains(id) else { return }
        wakingIDs.insert(id)
        Task {
            defer { wakingIDs.remove(id) }
            await store.refreshRemote()
        }
    }

    private func open(_ session: TerminalSession, siblings: [String]) {
        do {
            try store.validateHost(session.hostID)
            path.append(.app(.session(id: session.id, siblingIDs: siblings.contains(session.id) ? siblings : [session.id] + siblings)))
        } catch { self.error = error.localizedDescription }
    }

    @ViewBuilder private func workbenchDestination(_ tool: WorkbenchTool) -> some View {
        switch tool {
        case .reviews: WorkbenchPRMRView()
        case .board: WorkbenchTaskBoardView { session, siblings in open(session, siblings: siblings) }
        case .automation: WorkbenchAutomationView()
        case .knowledge: WorkbenchKnowledgeView()
        case .web: HostPreviewView()
        case .simulator: SimulatorPreviewView()
        case .mcp: WorkbenchMCPView()
        }
    }

    @ViewBuilder private func sheetContent(_ item: AppSheet) -> some View {
        switch item {
        case .addHost: AddHostView { host in sheet = .host(host.id) }
        case .hostOrder: RemoteOrderView()
        case .host(let id):
            HostRouterView(hostID: id) { session in
                sheet = nil
                open(session, siblings: store.snapshot.sessions.filter { $0.hostID == id }.map(\.id))
            }
        case .taskDetail(let id): TaskInfoView(taskID: id)
        default: EmptyView()
        }
    }
}

struct WorkbenchTaskBoardView: View {
    var open: (TerminalSession, [String]) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var focusOnly = false
    @State private var sheet: AppSheet?

    @State private var result: TaskBoardInput.Rows?

    var body: some View {
        let input = TaskBoardInput(
            source: WorkspaceListSource(snapshot: store.snapshot, connection: store.connectionGeneration),
            hostID: store.preferences.selectedHostID,
            stageID: store.snapshot.stages.isEmpty ? nil : store.preferences.selectedStageID,
            focusIDs: focusOnly ? store.preferences.focusedTaskIDs : nil
        )
        let rows = result?.input == input ? result : nil
        let tasks = rows?.tasks ?? []
        let siblings = rows?.siblings ?? []
        List {
            Section {
                filters(counts: rows?.stageCounts ?? [:]).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            }.listSectionSeparator(.hidden)
            Section {
                if rows != nil && tasks.isEmpty {
                    ContentUnavailableView(focusOnly ? "还没有聚焦任务" : "此阶段暂无任务",
                        systemImage: focusOnly ? "star" : "tray")
                }
                ForEach(tasks) { task in
                    Button {
                        if let session = store.session(task.sessionID) { open(session, siblings) }
                        else { sheet = .taskDetail(task.id) }
                    } label: {
                        TaskRow(task: task)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("board.task.\(task.id)")
                    .contextMenu {
                        Button(store.isFocused(task.id) ? "取消聚焦" : "聚焦", systemImage: "star") { store.toggleFocus(task.id) }
                        Button("修改任务", systemImage: "pencil") { sheet = .editTask(task.id) }
                        Button("任务信息", systemImage: "info.circle") { sheet = .taskDetail(task.id) }
                    }
                    .swipeActions(edge: .leading) {
                        Button(store.isFocused(task.id) ? "取消聚焦" : "聚焦") { store.toggleFocus(task.id) }.tint(palette.claude)
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button("修改") { sheet = .editTask(task.id) }.tint(palette.link)
                    }
                }
            }.listRowBackground(palette.card)
        }
        .listStyle(.insetGrouped)
        .task(id: input) {
            let next = await input.rows()
            if !Task.isCancelled { result = next }
        }
        .navigationTitle("任务看板")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if store.isRemote {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("新建任务", systemImage: "plus") { sheet = .newTask }
                        .labelStyle(.iconOnly).accessibilityIdentifier("board.newTask")
                }
            }
        }
        .refreshable { await store.refreshRemote() }
        .sheet(item: $sheet) { item in
            NavigationStack {
                switch item {
                case .stages: StagePickerView()
                case .focus: FocusPickerView()
                case .newTask: RemoteTaskEditor()
                case .taskDetail(let id): TaskInfoView(taskID: id)
                case .editTask(let id):
                    if store.isRemote { RemoteTaskEditor(taskID: id) } else { EditTaskView(taskID: id) }
                default: EmptyView()
                }
            }
            .tint(palette.link)
            .presentationDragIndicator(.visible)
        }
    }

    private func filters(counts: [String: Int]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    HomeFilterChip(title: "★ 仅看聚焦", selected: focusOnly) { focusOnly.toggle() }
                    ForEach(store.snapshot.stages) { stage in
                        HomeFilterChip(title: "\(stage.title) · \(counts[stage.id, default: 0])",
                            selected: !focusOnly && store.preferences.selectedStageID == stage.id) {
                            store.preferences.selectedStageID = stage.id
                            focusOnly = false
                        }
                        .accessibilityIdentifier("stageChip.\(stage.id)")
                    }
                }.padding(.vertical, 2)
            }
            HStack {
                Button("管理聚焦") { sheet = .focus }.accessibilityIdentifier("manageFocus")
                Spacer()
                Button("选择阶段") {
                    focusOnly = false
                    sheet = .stages
                }.accessibilityIdentifier("chooseStage")
            }
            .buttonStyle(.borderless)
            .font(.footnote.weight(.medium))
        }
    }
}

struct WorkbenchPRMRView: View {
    var body: some View { WorkbenchSyncView(tool: .reviews) }
}

struct WorkbenchAutomationView: View {
    var body: some View { WorkbenchSyncView(tool: .automation) }
}

struct WorkbenchKnowledgeView: View {
    var body: some View { WorkbenchSyncView(tool: .knowledge) }
}

struct WorkbenchMCPView: View {
    var body: some View { WorkbenchSyncView(tool: .mcp) }
}

private struct WorkbenchSyncView: View {
    let tool: WorkbenchTool
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var groups: [ResultGroup] = []
    @State private var didSync = false
    @State private var requestID: UUID?
    @State private var error: String?

    private struct ResultGroup: Identifiable {
        let title: String
        let entries: [JSONValue]
        var id: String { title }
    }

    private struct SyncSource: Equatable {
        let deviceID: String?
        let commands: [String]
    }

    // Workspace-wide lists use the same capability name as their read command.
    // Older bridges only advertise the Autopilot summary and Bot schedules.
    private var command: String? {
        switch tool {
        case .reviews: "mobile:pr-mr-list"
        case .automation: "mobile:autopilot-summary"
        case .knowledge: "mobile:knowledge-list"
        case .mcp: "mobile:mcp-list"
        default: nil
        }
    }

    private var source: SyncSource {
        let advertised = [command, tool == .automation ? "mobile:bot-schedule-list" : nil]
            .compactMap { $0 }
            .filter { store.isRemote && store.capabilities.contains($0) }
        return SyncSource(deviceID: store.macClient?.credentials.deviceID, commands: advertised)
    }

    var body: some View {
        List {
            if groups.isEmpty {
                Section {
                    if requestID != nil {
                        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 16)
                    } else {
                        ContentUnavailableView(
                            didSync ? "暂无同步项目" : "等待 Mac Hub 同步",
                            systemImage: tool.symbol,
                            description: Text(statusDetail)
                        )
                    }
                }.listRowBackground(palette.card)
            }
            if let error { Section { ErrorText(text: error) }.listRowBackground(palette.card) }
            ForEach(groups) { group in
                Section(group.title) {
                    ForEach(group.entries.indices, id: \.self) { index in
                        resultRow(group.entries[index])
                    }
                }.listRowBackground(palette.card)
            }
            Section {
                Button("刷新", systemImage: "arrow.clockwise") {
                    Task { await load(refreshCapabilities: true) }
                }.disabled(requestID != nil)
            }.listRowBackground(palette.card)
        }
        .listStyle(.insetGrouped)
        .navigationTitle(tool.title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: source) {
            groups = []
            didSync = false
            await load()
        }
        .refreshable { await load(refreshCapabilities: true) }
    }

    private var statusDetail: String {
        if didSync { return "\(store.macName) 当前没有可显示的项目。" }
        if !store.isRemote { return "请在「系统」配对 Mac，连接后可以刷新同步状态。" }
        if store.connectionError != nil { return "请检查 Mac Hub 的手机连接服务，然后刷新。" }
        if error != nil { return "读取 Mac Hub 数据失败，可以刷新重试。" }
        return "当前 Mac Hub 尚未开放此列表。更新 Mac Hub 后可刷新检查。"
    }

    @ViewBuilder private func resultRow(_ value: JSONValue) -> some View {
        let title = value["title"].string ?? value["name"].string ?? value["runTitle"].string ?? value.string
        let details = [
            value["projectName"].string ?? value["repository"].string,
            value["summary"].string ?? value["description"].string,
            value["status"].string ?? value["state"].string,
            value["localTime"].string ?? value["intervalMinutes"].number.map { "每 \($0.formatted()) 分钟" }
        ].compactMap { $0 }.filter { !$0.isEmpty }
        let label = VStack(alignment: .leading, spacing: 4) {
            Text(title ?? "Mac Hub 项目").font(.subheadline.weight(.semibold))
            if !details.isEmpty {
                Text(details.joined(separator: " · ")).font(.caption).foregroundStyle(palette.secondary).lineLimit(3)
            }
        }.padding(.vertical, 4)
        if tool == .reviews, let rawURL = value["url"].string, let url = URL(string: rawURL),
           url.scheme == "https", url.host != nil {
            Link(destination: url) { label }
        } else {
            label
        }
    }

    private func load(refreshCapabilities: Bool = false) async {
        let request = UUID()
        requestID = request
        error = nil
        defer { if requestID == request { requestID = nil } }

        if refreshCapabilities { await store.refreshRemote() }
        guard requestID == request, !Task.isCancelled else { return }
        let commands = source.commands

        var next: [ResultGroup] = []
        var failures: [String] = []
        for name in commands {
            do {
                let result = try await store.command(name)
                try Task.checkCancellation()
                next += resultGroups(result, command: name)
            } catch {
                if Task.isCancelled { return }
                failures.append(error.localizedDescription)
            }
            guard requestID == request else { return }
        }
        groups = next
        error = failures.isEmpty ? nil : failures.joined(separator: "\n")
        didSync = commands.count > failures.count
    }

    private func resultGroups(_ result: JSONValue, command: String) -> [ResultGroup] {
        if command == "mobile:bot-schedule-list" {
            return result.array.isEmpty ? [] : [ResultGroup(title: "Bot 定时计划", entries: result.array)]
        }
        let keys: [(String, String)]
        switch tool {
        case .reviews: keys = [("GitHub PR", "pullRequests"), ("GitLab MR", "mergeRequests")]
        case .automation:
            keys = [("运行中", "activeRuns"), ("审查收件箱", "inboxRuns"), ("待决定", "openDecisions"), ("待审批", "openApprovals")]
        case .knowledge: keys = [("文档", "documents"), ("记忆", "memories"), ("Skills", "skills")]
        case .mcp: keys = [("MCP Servers", "servers")]
        default: keys = []
        }
        let groups = keys.compactMap { title, key -> ResultGroup? in
            let entries = result[key].array
            return entries.isEmpty ? nil : ResultGroup(title: title, entries: entries)
        }
        if !groups.isEmpty { return groups }
        let entries = result.array.isEmpty ? result["items"].array : result.array
        return entries.isEmpty ? [] : [ResultGroup(title: tool.title, entries: entries)]
    }
}
