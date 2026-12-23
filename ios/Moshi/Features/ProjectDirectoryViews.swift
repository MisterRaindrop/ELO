import SwiftUI
import MoshiCore

struct WorkspacesDirectoryView: View {
    var onlyHostID: String? = nil
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var query = ""
    @State private var addsHost = false

    @State private var index: DirectoryIndex?
    @State private var filtered: [DirectoryIndex.HostSection] = []

    var body: some View {
        let source = DirectoryIndex.Source(connection: store.connectionGeneration, hostID: onlyHostID,
                                           snapshot: store.snapshot, preferences: store.preferences)
        let filter = DirectoryIndex.Filter(revision: index?.revision, query: query)
        let searching = query.contains { !$0.isWhitespace }
        let sections = searching ? filtered : (index?.sections ?? [])
        DirectoryPage {
            DirectorySearchField(query: $query, prompt: "搜索完整目录、项目、分支或路径", identifier: "workspaces.directorySearch")
            if index == nil {
                ProgressView().frame(maxWidth: .infinity)
            } else if sections.isEmpty {
                DirectoryCallout(
                    title: searching ? "没有匹配的项目目录" : "暂无可查看的服务器",
                    detail: searching ? "试试换个关键字。" : nil
                )
            }
            ForEach(sections) { section in
                let host = section.host
                let number = section.number
                VStack(spacing: 6) {
                    DirectorySectionHeader(title: "\(host.name) (#\(number))", detail: "\(section.projects.count) 个项目", online: host.online)
                    if section.projects.isEmpty {
                        DirectoryCallout(title: "暂无项目目录")
                    } else {
                        DirectoryCard {
                            ForEach(section.projects) { project in
                                if project.id != section.projects.first?.id { DirectoryRule(inset: 44) }
                                Button {
                                    coordinator.openProject(project.id, hostID: host.id)
                                } label: {
                                    HStack(spacing: 11) {
                                        ProjectIconBadge(
                                            title: project.name,
                                            override: store.preferences.projectIcons?[project.id],
                                            size: 28
                                        )
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(project.name)
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(palette.ink)
                                                .lineLimit(1)
                                            let count = project.activeCount
                                            Text("\(project.worktreeCount) 个 Worktree · \(count == 0 ? "暂无活跃会话" : "\(count) 个活跃会话")")
                                                .font(.caption)
                                                .foregroundStyle(palette.secondary)
                                        }
                                        Spacer(minLength: 6)
                                        DirectoryChevron()
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 10)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
        }
        .task(id: source) {
            guard let prepared = try? await DirectoryIndex.prepare(source), !Task.isCancelled else { return }
            index = prepared
        }
        .task(id: filter) {
            guard let index, searching, let result = try? await index.matching(filter.query), !Task.isCancelled else { return }
            filtered = result
        }
        .navigationTitle(onlyHostID == nil ? "全部工作区" : index?.sections.first.map { "\($0.host.name) · 全部项目" } ?? "全部项目")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Menu {
                    Button("添加主机", systemImage: "plus") { addsHost = true }
                    Section("工作台") {
                        ForEach(WorkbenchTool.allCases) { tool in
                            Button(tool.title, systemImage: tool.symbol) { coordinator.push(.workbench(tool)) }
                        }
                    }
                } label: {
                    Label("工作区操作", systemImage: "ellipsis.circle").labelStyle(.iconOnly)
                }
                .accessibilityIdentifier("workspaces.directoryActions")
            }
        }
        .sheet(isPresented: $addsHost) {
            NavigationStack {
                AddHostView { _ in addsHost = false }
            }
            .tint(palette.link)
            .presentationDragIndicator(.visible)
        }
        .refreshable { await store.refreshRemote() }
    }
}

struct ProjectWorktreesView: View {
    let projectID: String
    let hostID: String
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var editingIcon = false
    @State private var counts: [String: DirectoryWorktreeCounts] = [:]
    @State private var creation = SessionCreationFlow()

    var body: some View {
        let topology = store.topology
        let host = topology.hosts.first { $0.id == hostID }
        let matchedProject = topology.projectsByID[projectID]
        let primaryRepoPath: String? = matchedProject.flatMap { project in
            let mainPath = project.worktrees.first(where: { $0.name == "主工作区" && $0.path.hasPrefix("/") })?.path
            return mainPath ?? project.worktrees.first(where: { $0.path.hasPrefix("/") })?.path
        }
        DirectoryPage {
            if let host, let project = matchedProject, project.hostID == hostID {
                HStack(spacing: 12) {
                    Button { editingIcon = true } label: {
                        ProjectIconBadge(
                            title: project.name,
                            override: store.preferences.projectIcons?[project.id],
                            size: 38
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("自定义项目图标")
                    VStack(alignment: .leading, spacing: 4) {
                        DirectoryTitle(title: project.name)
                        Text("\(host.name) (#\(topology.hostNumber(for: hostID))) · \(project.worktrees.count) 个 Worktree")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                    }
                    Spacer(minLength: 0)
                    Button("图标") { editingIcon = true }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.secondary)
                        .buttonStyle(.plain)
                }
                .padding(.horizontal, 2)

                if project.worktrees.isEmpty {
                    DirectoryCallout(title: "暂无 Worktree")
                } else {
                    DirectoryCard {
                        ForEach(project.worktrees) { worktree in
                            if worktree.id != project.worktrees.first?.id { DirectoryRule(inset: 44) }
                            worktreeRow(worktree, counts: counts[worktree.id, default: .init()])
                        }
                    }
                }
            } else {
                DirectoryCallout(title: "找不到这个项目", detail: "请返回项目目录，或下拉刷新。")
            }
        }
        .navigationTitle(host?.name ?? "项目")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let host, matchedProject != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        creation.pick(hostID: hostID, directory: primaryRepoPath, createWorktree: true)
                    } label: {
                        Image(systemName: "plus")
                    }
                    .disabled(!host.online)
                    .accessibilityLabel("新建 Worktree")
                    .accessibilityIdentifier("project.newWorktree")
                }
            }
        }
        .task(id: DirectoryIndex.Source(connection: store.connectionGeneration, hostID: hostID,
                                        snapshot: store.snapshot, preferences: store.preferences)) {
            let result = await DirectoryWorktreeCounts.prepare(topology.sessions, host: hostID)
            guard !Task.isCancelled else { return }
            counts = result
        }
        .sessionCreation(creation, coordinator: coordinator)
        .refreshable { await store.refreshRemote() }
        .sheet(isPresented: $editingIcon) {
            ProjectIconPickerSheet(
                projectID: projectID,
                projectTitle: matchedProject?.name ?? "项目"
            )
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
            .presentationDragIndicator(.visible)
        }
    }

    private func worktreeRow(_ worktree: DerivedWorktree, counts: DirectoryWorktreeCounts) -> some View {
        let activeCount = counts.active
        let waitingCount = counts.waiting
        return Button {
            coordinator.openWorktree(worktree.id, hostID: hostID)
        } label: {
            DirectoryRowLabel(title: worktree.name, symbol: "arrow.triangle.branch", tone: .blue) {
                HStack(spacing: 4) {
                    if !worktree.branch.isEmpty {
                        DirectoryMonoBadge(value: worktree.branch)
                        Text("·")
                    }
                    Text(activeCount == 0 ? "无活跃会话" : "\(activeCount) 个活跃会话")
                        .fixedSize(horizontal: true, vertical: false)
                }
                .font(.caption)
                .foregroundStyle(palette.secondary)
                if !worktree.path.isEmpty {
                    Text(worktree.path)
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(2)
                        .truncationMode(.middle)
                }
            } accessory: {
                if waitingCount > 0 { DirectoryPill(title: "\(waitingCount) 待确认", tone: .waiting) }
                DirectoryChevron()
            }
        }
        .buttonStyle(.plain)
    }
}

struct WorktreeDetailView: View {
    let worktreeID: String
    let hostID: String
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var createsSession = false
    @State private var creation = SessionCreationFlow()

    var body: some View {
        let topology = store.topology
        let worktree = topology.worktreesByID[worktreeID].flatMap { $0.hostID == hostID ? $0 : nil }
        DirectoryPage {
            if let worktree, let host = topology.hosts.first(where: { $0.id == hostID }) {
                metadata(worktree, host: host, topology: topology)
                sessionSection(topology.sessions(inWorktree: worktreeID, hostID: hostID), topology: topology)
                actions(worktree, host: host)
            } else {
                DirectoryCallout(title: "找不到这个 Worktree", detail: "请返回项目目录，或下拉刷新。")
            }
        }
        .navigationTitle(worktree?.name ?? "Worktree")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $createsSession) {
            NavigationStack {
                SessionEditorView(hostID: hostID, initialDirectory: worktree?.path ?? "") { session in
                    createsSession = false
                    let latest = store.topology
                    coordinator.openTerminal(session.id, siblings: latest.siblings(for: session.id).map(\.id))
                }
            }
            .tint(palette.link)
            .presentationDragIndicator(.visible)
        }
        .sessionCreation(creation, coordinator: coordinator)
        .refreshable { await store.refreshRemote() }
    }

    private func metadata(_ worktree: DerivedWorktree, host: Host, topology: WorkspaceTopology) -> some View {
        DirectoryCard {
            VStack(spacing: 0) {
                metadataRow("服务器", value: "\(host.name) (#\(topology.hostNumber(for: hostID)))")
                DirectoryRule()
                metadataRow("项目", value: worktree.projectName)
                DirectoryRule()
                metadataRow("分支", value: worktree.branch, monospaced: true)
                DirectoryRule()
                metadataRow("路径", value: worktree.path, monospaced: true)
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 4)
        }
    }

    private func metadataRow(_ title: String, value: String, monospaced: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(title)
                .font(.footnote)
                .foregroundStyle(palette.secondary)
                .fixedSize()
            Spacer(minLength: 0)
            Text(value.isEmpty ? "—" : value)
                .font(monospaced ? .caption.monospaced() : .footnote.weight(.medium))
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
        .padding(.vertical, 10)
    }

    private func sessionSection(_ sessions: [ResolvedSession], topology: WorkspaceTopology) -> some View {
        VStack(spacing: 6) {
            DirectorySectionHeader(title: "该目录会话", detail: "\(sessions.count)")
            if sessions.isEmpty {
                DirectoryCallout(title: "当前没有会话")
            } else {
                DirectoryCard {
                    ForEach(sessions) { item in
                        if item.id != sessions.first?.id { DirectoryRule(inset: 44) }
                        DirectorySessionRow(item: item) { coordinator.openSession(item, topology: topology) }
                    }
                }
            }
        }
    }

    private func actions(_ worktree: DerivedWorktree, host: Host) -> some View {
        VStack(spacing: 6) {
            DirectorySectionHeader(title: "操作", detail: host.online ? nil : "主机离线")
            DirectoryCard {
                NavigationLink {
                    RemoteFilesView(hostID: hostID, initialPath: worktree.path)
                } label: {
                    actionLabel("浏览主机文件", symbol: "folder", online: host.online)
                }
                .buttonStyle(.plain)
                .disabled(!host.online)

                DirectoryRule(inset: 44)

                Button {
                    createsSession = true
                } label: {
                    actionLabel("新建会话", symbol: "plus.rectangle", online: host.online)
                }
                .buttonStyle(.plain)
                .disabled(!host.online)

                if worktree.path.hasPrefix("/") {
                    DirectoryRule(inset: 44)

                    Button {
                        creation.pick(hostID: hostID, directory: worktree.path, createWorktree: true)
                    } label: {
                        actionLabel("从该仓库新建 Worktree", symbol: "arrow.triangle.branch", online: host.online)
                    }
                    .buttonStyle(.plain)
                    .disabled(!host.online)
                }
            }
        }
    }

    private func actionLabel(_ title: String, symbol: String, online: Bool) -> some View {
        DirectoryRowLabel(title: title, symbol: symbol, tone: online ? .blue : .neutral) {
            EmptyView()
        } accessory: {
            DirectoryChevron()
        }
        .foregroundStyle(online ? palette.ink : palette.secondary)
    }
}

// Shared rows and surfaces for the server page and directory.

struct DirectoryPage<Content: View>: View {
    @Environment(\.moshiPalette) private var palette
    @ViewBuilder let content: () -> Content

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18, content: content)
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 26)
        }
        .scrollDismissesKeyboard(.interactively)
        .background { WorkspaceBackground() }
        .foregroundStyle(palette.ink)
        .tint(palette.link)
        .toolbar(.visible, for: .navigationBar)
    }
}

struct DirectoryTitle: View {
    let title: String
    @ScaledMetric(relativeTo: .largeTitle) private var size: CGFloat = 31

    var body: some View {
        Text(title).font(.system(size: size, weight: .bold)).tracking(-0.8)
            .accessibilityAddTraits(.isHeader)
    }
}

struct DirectorySearchField: View {
    @Binding var query: String
    let prompt: String
    let identifier: String
    @Environment(\.moshiPalette) private var palette
    @FocusState private var isFocused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(palette.secondary).accessibilityHidden(true)
            TextField("搜索", text: $query, prompt: Text(prompt).foregroundStyle(palette.secondary))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($isFocused)
                .onSubmit { isFocused = false }
                .accessibilityIdentifier(identifier)
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.secondary)
                        .frame(width: 40, height: 40)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除搜索")
            }
        }
        .font(.subheadline)
        .padding(.leading, 11)
        .padding(.trailing, 4)
        .frame(minHeight: 40)
        .background(palette.card, in: .rect(cornerRadius: 13))
        .overlay {
            RoundedRectangle(cornerRadius: 13)
                .strokeBorder(isFocused ? palette.link : palette.line, lineWidth: isFocused ? 1 : 0.5)
                .allowsHitTesting(false)
        }
    }
}

struct DirectoryCard<Content: View>: View {
    var radius: CGFloat = 16
    @ViewBuilder let content: () -> Content

    var body: some View {
        LazyVStack(spacing: 0, content: content)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct DirectoryCallout: View {
    let title: String
    var detail: String? = nil
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        DirectoryCard(radius: 14) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.footnote.weight(.semibold))
                if let detail { Text(detail).font(.footnote).foregroundStyle(palette.secondary) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 4)
            .padding(.vertical, 12)
        }
    }
}

struct DirectoryRule: View {
    var inset: CGFloat = 0
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Rectangle().fill(palette.line).frame(height: 0.5).padding(.leading, inset).accessibilityHidden(true)
    }
}

struct DirectorySectionHeader: View {
    let title: String
    var detail: String? = nil
    var online: Bool? = nil
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            if let online { DirectoryOnlineDot(online: online) }
            Text(title).font(.footnote.weight(.semibold))
            Spacer(minLength: 6)
            if let detail { Text(detail).font(.caption2.weight(.medium)).monospacedDigit() }
        }
        .foregroundStyle(palette.secondary)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

struct DirectoryOnlineDot: View {
    let online: Bool
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Circle().fill(online ? palette.okDot : palette.faint).frame(width: 7, height: 7)
            .background {
                if online { Circle().fill(palette.okBackground).frame(width: 12, height: 12) }
            }
            .accessibilityLabel(online ? "在线" : "离线")
    }
}

struct DirectoryChevron: View {
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold))
            .foregroundStyle(palette.faint).frame(width: 14).accessibilityHidden(true)
    }
}

enum DirectoryTone {
    case blue, green, waiting, offline, neutral

    func foreground(in palette: Palette) -> Color {
        switch self {
        case .blue: palette.run
        case .green: palette.ok
        case .waiting: palette.need
        case .offline: palette.bad
        case .neutral: palette.secondary
        }
    }

    func background(in palette: Palette) -> Color {
        switch self {
        case .blue: palette.runBackground
        case .green: palette.okBackground
        case .waiting: palette.needBackground
        case .offline: palette.badBackground
        case .neutral: palette.fill
        }
    }
}

struct DirectoryIcon: View {
    let symbol: String
    let tone: DirectoryTone
    var size: CGFloat = 32
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Image(systemName: symbol).font(.system(size: 19, weight: .regular))
            .foregroundStyle(tone == .neutral || tone == .offline ? palette.secondary : palette.ink)
            .frame(width: 28, height: size)
            .accessibilityHidden(true)
    }
}

struct DirectoryPill: View {
    let title: String
    let tone: DirectoryTone
    var showsDot = false
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 4) {
            if showsDot { Circle().frame(width: 5, height: 5).accessibilityHidden(true) }
            Text(title).monospacedDigit()
        }
        .font(.subheadline)
        .foregroundStyle(tone.foreground(in: palette))
        .fixedSize(horizontal: true, vertical: false)
    }
}

struct DirectoryMonoBadge: View {
    let value: String
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Text(value).font(.caption2.monospaced().weight(.medium)).lineLimit(1).truncationMode(.middle)
            .foregroundStyle(palette.ink2)
            .padding(.horizontal, 5).padding(.vertical, 1)
            .background(palette.fill, in: .rect(cornerRadius: 5))
    }
}

struct DirectoryRowLabel<Detail: View, Accessory: View>: View {
    let title: String
    let symbol: String
    let tone: DirectoryTone
    var leadingInset: CGFloat = 14
    @ViewBuilder let detail: () -> Detail
    @ViewBuilder let accessory: () -> Accessory
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 5)) : AnyLayout(HStackLayout(spacing: 6))
        HStack(spacing: 12) {
            DirectoryIcon(symbol: symbol, tone: tone)
            layout {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.body).lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    detail()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 6, content: accessory)
            }
        }
        .padding(.leading, leadingInset == 14 ? 4 : leadingInset)
        .padding(.trailing, 4)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }
}

struct DirectorySessionRow: View {
    let item: ResolvedSession
    var leadingInset: CGFloat = 14
    let onSelect: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let status: (title: String, tone: DirectoryTone) = switch item.column {
        case .waiting: ("待确认", .waiting)
        case .running: ("运行中", .neutral)
        case .paused: ("空闲", .neutral)
        case .failed: ("失败", .offline)
        case .done: ("已完成", .green)
        case .unavailable: (item.linkIssue?.title ?? "不可打开", .offline)
        }
        let iconTone: DirectoryTone = item.column == .unavailable ? .neutral : .blue
        Button(action: onSelect) {
            DirectoryRowLabel(title: item.session.name, symbol: "terminal", tone: iconTone, leadingInset: leadingInset) {
                Text(item.summaryText).font(.caption).foregroundStyle(palette.secondary).lineLimit(2)
            } accessory: {
                DirectoryPill(title: status.title, tone: status.tone, showsDot: true)
                DirectoryChevron()
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("directory.session.\(item.id)")
    }
}
