import SwiftUI
import MoshiCore

struct SidebarDrawerView: View {
    let coordinator: NavigationCoordinator

    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState(resetTransaction: Transaction(animation: .spring(response: 0.26, dampingFraction: 0.90)))
    private var dragOffset: CGFloat = 0

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                if coordinator.drawerOpen {
                    Color.black.opacity(0.28)
                        .ignoresSafeArea()
                        .onTapGesture { coordinator.closeDrawer() }
                        .accessibilityHidden(true)
                        .transition(.opacity)

                    SidebarDrawerPanel(coordinator: coordinator)
                        .frame(width: min(geometry.size.width * 0.84, 320))
                        .frame(maxHeight: .infinity)
                        .background {
                            UnevenRoundedRectangle(bottomTrailingRadius: 24, topTrailingRadius: 24)
                                .fill(palette.background)
                                .shadow(color: .black.opacity(0.12), radius: 20, x: 6)
                                .ignoresSafeArea(.container, edges: [.top, .leading, .bottom])
                        }
                        .contentShape(Rectangle())
                        .offset(x: dragOffset)
                        .simultaneousGesture(closeDrag)
                        .accessibilityElement(children: .contain)
                        .accessibilityAddTraits(.isModal)
                        .accessibilityAction(.escape) { coordinator.closeDrawer() }
                        .transition(reduceMotion ? .opacity : .move(edge: .leading))
                        .zIndex(1)
                }
            }
        }
        .allowsHitTesting(coordinator.drawerOpen)
        .animation(
            reduceMotion ? .easeOut(duration: 0.18) : .spring(response: 0.30, dampingFraction: 0.88),
            value: coordinator.drawerOpen
        )
    }

    private var closeDrag: some Gesture {
        DragGesture(minimumDistance: 12)
            .updating($dragOffset) { drag, offset, _ in
                let horizontal = drag.translation.width
                offset = !reduceMotion && -horizontal > abs(drag.translation.height) ? horizontal : 0
            }
            .onEnded { drag in
                let horizontal = drag.translation.width
                guard -horizontal > abs(drag.translation.height) else { return }
                if horizontal <= -64 || drag.predictedEndTranslation.width <= -110 {
                    coordinator.closeDrawer()
                }
            }
    }
}

private struct SidebarDrawerPanel: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }

    @State private var expandedHostIDs: Set<String> = []
    @State private var expandedProjectIDs: Set<String> = []
    @State private var expandedWorktreeIDs: Set<String> = []
    @State private var showAllProjectHostIDs: Set<String> = []
    @State private var isSorting = false
    @State private var dropTargetHostID: String?

    var body: some View {
        let topology = store.topology
        let hostIDs = topology.hosts.map(\.id)
        let waitingCount = topology.waitingCount(hostIDs: coordinator.effectiveHostIDs(store: store))

        VStack(spacing: 0) {
            header

            ScrollView {
                VStack(spacing: 12) {
                    quickActions(waitingCount: waitingCount)

                    if discovery.allNodes.count > 1 || discovery.canOneTapJoinMacSpace {
                        discoveredNodesDrawerSection
                    }

                    VStack(spacing: 2) {
                        workspaceHeader(canSort: hostIDs.count > 1)

                        ForEach(topology.hosts) { host in
                            hostNode(host, topology: topology, hostIDs: hostIDs)
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 24)
            }
            .scrollIndicators(.hidden)
        }
    }

    private var header: some View {
        HStack(spacing: 0) {
            Text("导航")
                .font(.system(size: 20, weight: .bold))
                .foregroundStyle(palette.ink)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 0)

            Button {
                coordinator.closeDrawer()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭导航")
        }
        .padding(.leading, 18)
        .padding(.trailing, 8)
        .padding(.top, 2)
        .padding(.bottom, 7)
    }

    private var discoveredNodesDrawerSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("中继节点")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer()
                if discovery.hasSpaceAccount {
                    Circle()
                        .fill(discovery.discovery.connected ? palette.okDot : palette.faint)
                        .frame(width: 6, height: 6)
                }
            }
            .padding(.horizontal, 6)

            VStack(spacing: 0) {
                if discovery.canOneTapJoinMacSpace, let status = discovery.macSpaceStatus {
                    Button {
                        Task { await discovery.joinMacSpace(store: store) }
                    } label: {
                        HStack(spacing: 9) {
                            Image(systemName: "point.3.connected.trianglepath.dotted")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.accent)
                                .frame(width: 22)
                            Text("加入中继空间（\(status.hostCount) 台主机）")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            if discovery.joiningMacSpace {
                                ProgressView().controlSize(.small)
                            }
                        }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 42)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(discovery.joiningMacSpace)
                }

                ForEach(Array(discovery.allNodes.enumerated()), id: \.element.id) { index, node in
                    if index > 0 || discovery.canOneTapJoinMacSpace {
                        Rectangle()
                            .fill(palette.line)
                            .frame(height: 0.5)
                            .padding(.horizontal, 10)
                            .accessibilityHidden(true)
                    }
                    let active = discovery.isNodeActive(node, in: store)
                    let online = discovery.isNodeOnline(node, in: store)
                    let switching = discovery.switchingNodeID == node.id
                    Button {
                        guard !active else { coordinator.closeDrawer(); return }
                        Task {
                            let ok = await discovery.switchToNode(node, store: store, verifyFirst: true)
                            if ok { coordinator.closeDrawer() }
                        }
                    } label: {
                        HStack(spacing: 9) {
                            Image(systemName: node.alwaysOn ? "server.rack" : "laptopcomputer")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(active ? palette.accent : palette.secondary)
                                .frame(width: 22)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(node.name)
                                    .font(.subheadline.weight(active ? .semibold : .regular))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(online == true ? palette.okDot : (online == false ? palette.faint : palette.accent.opacity(0.5)))
                                        .frame(width: 6, height: 6)
                                    Text(node.alwaysOn ? "中继直连" : "Mac 主控")
                                        .font(.caption2)
                                        .foregroundStyle(palette.secondary)
                                }
                            }
                            Spacer(minLength: 4)
                            if switching {
                                ProgressView().controlSize(.small)
                            } else if active {
                                Image(systemName: "checkmark")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(palette.accent)
                            }
                        }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(discovery.switchingNodeID != nil)
                }
            }
            .background(palette.fill, in: .rect(cornerRadius: 14))
        }
    }

    private func quickActions(waitingCount: Int) -> some View {
        VStack(spacing: 0) {
            shortcut("自动化", icon: "bolt", tint: palette.ok) {
                coordinator.openAutomations()
            }

            Rectangle()
                .fill(palette.line)
                .frame(height: 0.5)
                .padding(.horizontal, 10)
                .accessibilityHidden(true)

            shortcut("待处理看板", icon: "square.grid.2x2", tint: palette.need, waitingCount: waitingCount) {
                coordinator.openPendingBoard()
            }
        }
        .background(palette.fill, in: .rect(cornerRadius: 14))
    }

    private func shortcut(
        _ title: String, icon: String, tint: Color, waitingCount: Int = 0, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Image(systemName: icon)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(tint)
                    .frame(width: 20)
                    .accessibilityHidden(true)

                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.ink)

                Spacer(minLength: 0)

                if waitingCount > 0 {
                    pendingPill(waitingCount)
                }
            }
            .padding(.horizontal, 11)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func workspaceHeader(canSort: Bool) -> some View {
        HStack(spacing: 6) {
            Text("工作区")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(palette.secondary)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 0)

            if canSort {
                Button {
                    isSorting.toggle()
                    dropTargetHostID = nil
                } label: {
                    Text(isSorting ? "完成" : "排序")
                        .font(.caption)
                        .foregroundStyle(isSorting ? palette.link : palette.secondary)
                        .padding(.horizontal, 5)
                        .frame(minHeight: 30)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            Button {
                coordinator.openCreateWorkspace(.host)
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(palette.link)
                    .frame(width: 30, height: 30)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("新建工作区")
            .accessibilityIdentifier("drawer.createWorkspace")
        }
        .padding(.leading, 5)
    }

    private func hostNode(_ host: Host, topology: WorkspaceTopology, hostIDs: [String]) -> some View {
        let expanded = expandedHostIDs.contains(host.id)
        let sessions = topology.sessions(for: host.id)
        let waitingCount = sessions.count { $0.column == .waiting }
        let index = hostIDs.firstIndex(of: host.id)

        return VStack(spacing: 0) {
            HStack(spacing: 0) {
                Button {
                    toggle(host.id, in: $expandedHostIDs)
                } label: {
                    HStack(spacing: 8) {
                        disclosureChevron(expanded)
                        hostIcon(host)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(host.name)
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)

                            Text(host.online ? "在线" : "离线")
                                .font(.caption2)
                                .foregroundStyle(palette.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        if waitingCount > 0 {
                            pendingPill(waitingCount)
                        } else {
                            rowCount("\(sessions.count) 会话")
                        }
                    }
                    .padding(.leading, 4)
                    .padding(.trailing, 5)
                    .frame(minHeight: 49)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(expanded ? "已展开" : "已收起")
                .accessibilityActions {
                    if isSorting, let index {
                        if index > 0 {
                            Button("上移主机") {
                                moveHost(host.id, relativeTo: hostIDs[index - 1], placeAfter: false, hostIDs: hostIDs)
                            }
                        }
                        if index < hostIDs.count - 1 {
                            Button("下移主机") {
                                moveHost(host.id, relativeTo: hostIDs[index + 1], placeAfter: true, hostIDs: hostIDs)
                            }
                        }
                    }
                }

                if isSorting && hostIDs.count > 1, let index {
                    HStack(spacing: 0) {
                        Button {
                            guard index > 0 else { return }
                            moveHost(host.id, relativeTo: hostIDs[index - 1], placeAfter: false, hostIDs: hostIDs)
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(index > 0 ? palette.secondary : palette.disabled)
                                .frame(width: 30, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(index == 0)
                        .accessibilityLabel("上移 \(host.name)")

                        Button {
                            guard index + 1 < hostIDs.count else { return }
                            moveHost(host.id, relativeTo: hostIDs[index + 1], placeAfter: true, hostIDs: hostIDs)
                        } label: {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(index + 1 < hostIDs.count ? palette.secondary : palette.disabled)
                                .frame(width: 30, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(index + 1 >= hostIDs.count)
                        .accessibilityLabel("下移 \(host.name)")
                    }
                }
            }
            .background(dropTargetHostID == host.id ? palette.fill : .clear, in: .rect(cornerRadius: 8))
            .draggable(host.id)
            .dropDestination(for: String.self) { items, _ in
                guard hostIDs.count > 1, items.count == 1, let source = items.first,
                      let sourceIndex = hostIDs.firstIndex(of: source), let index,
                      sourceIndex != index else { return false }
                dropTargetHostID = nil
                moveHost(source, relativeTo: host.id, placeAfter: sourceIndex < index, hostIDs: hostIDs)
                return true
            } isTargeted: { targeted in
                if targeted && hostIDs.count > 1 {
                    dropTargetHostID = host.id
                } else if dropTargetHostID == host.id {
                    dropTargetHostID = nil
                }
            }

            if expanded {
                projectRows(for: host, topology: topology)
            }
        }
    }

    private func hostIcon(_ host: Host) -> some View {
        // Host records have no platform field, so use the bridge's local identifiers and known Mac names.
        let name = host.name.lowercased()
        let isMac = ["mac", "local", "localhost"].contains(host.id.lowercased())
            || ["localhost", "127.0.0.1", "::1"].contains(host.address.lowercased())
            || name == store.macName.lowercased()
            || ["macbook", "imac", "mac mini", "mac studio", "mac pro"].contains { name.hasPrefix($0) }

        return Image(systemName: isMac ? "laptopcomputer" : "macmini")
            .font(.system(size: 20, weight: .regular))
            .foregroundStyle(palette.ink2)
            .frame(width: 25, height: 27)
            .overlay(alignment: .bottomTrailing) {
                Circle()
                    .fill(host.online ? palette.okDot : palette.faint)
                    .frame(width: 6, height: 6)
                    .padding(1)
                    .background(palette.background, in: Circle())
            }
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private func projectRows(for host: Host, topology: WorkspaceTopology) -> some View {
        let projects = topology.projects(for: host.id)
        let showsAll = showAllProjectHostIDs.contains(host.id)
        let needsToggle = projects.count > 5

        if projects.isEmpty {
            quietRow("进入 \(host.name)", indentation: 24) {
                coordinator.openServer(host.id)
            }
        } else {
            ForEach(projects.prefix(needsToggle && !showsAll ? 4 : projects.count)) { project in
                let expanded = expandedProjectIDs.contains(project.id)
                if project.isCloudProject {
                    let sessions = topology.sessions(inProject: project)
                    branchRow(project.name, icon: "cloud", count: "\(sessions.count) 会话",
                              indentation: 24, expanded: expanded) {
                        toggle(project.id, in: $expandedProjectIDs)
                    }
                    .accessibilityLabel("云端项目 \(project.name)，\(sessions.count) 会话")
                    if expanded {
                        ForEach(sessions) { item in
                            sessionRow(item, topology: topology)
                        }
                    }
                } else {
                    projectBranchRow(
                        project, count: "\(project.worktrees.count) 个 Worktree",
                        indentation: 24, expanded: expanded
                    ) {
                        toggle(project.id, in: $expandedProjectIDs)
                    }

                    if expanded {
                        ForEach(project.worktrees) { worktree in
                            worktreeNode(worktree, topology: topology)
                        }
                    }
                }
            }

            if needsToggle {
                quietRow(showsAll ? "收起部分项目" : "展开其余 \(projects.count - 4) 个项目", indentation: 24) {
                    toggle(host.id, in: $showAllProjectHostIDs)
                }
                .accessibilityValue(showsAll ? "已展开" : "已收起")
            }
        }
    }

    private func worktreeNode(_ worktree: DerivedWorktree, topology: WorkspaceTopology) -> some View {
        let expanded = expandedWorktreeIDs.contains(worktree.id)
        let sessions = topology.sessions(inWorktree: worktree.id, hostID: worktree.hostID)

        return VStack(spacing: 0) {
            branchRow(
                worktree.name, icon: "arrow.triangle.branch", count: "\(sessions.count) 会话",
                indentation: 40, expanded: expanded
            ) {
                toggle(worktree.id, in: $expandedWorktreeIDs)
            }

            if expanded {
                if sessions.isEmpty {
                    quietRow("打开 Worktree 目录", indentation: 56) {
                        coordinator.openWorktree(worktree.id, hostID: worktree.hostID)
                    }
                } else {
                    ForEach(sessions) { item in
                        sessionRow(item, topology: topology)
                    }
                }
            }
        }
    }

    private func projectBranchRow(
        _ project: DerivedProject, count: String, indentation: CGFloat,
        expanded: Bool, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 7) {
                disclosureChevron(expanded)

                ProjectIconBadge(
                    title: project.name,
                    override: store.preferences.projectIcons?[project.id],
                    size: 20
                )

                Text(project.name)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)

                rowCount(count)
            }
            .frame(minHeight: 42)
            .padding(.leading, indentation)
            .padding(.trailing, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? "已展开" : "已收起")
    }

    private func branchRow(
        _ title: String, icon: String, count: String, indentation: CGFloat,
        expanded: Bool, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 7) {
                disclosureChevron(expanded)

                Image(systemName: icon)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 17)
                    .accessibilityHidden(true)

                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)

                rowCount(count)
            }
            .frame(minHeight: 42)
            .padding(.leading, indentation)
            .padding(.trailing, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? "已展开" : "已收起")
    }

    private func sessionRow(_ item: ResolvedSession, topology: WorkspaceTopology) -> some View {
        let (title, dot, tint): (String, Color, Color) = switch item.column {
        case .waiting: ("等批准", palette.needDot, palette.need)
        case .running: ("运行中", palette.link, palette.link)
        case .done: ("已完成", palette.okDot, palette.ok)
        case .failed: ("失败", palette.bad, palette.bad)
        case .paused: ("空闲", palette.okDot, palette.secondary)
        case .unavailable: ("离线", palette.faint, palette.secondary)
        }

        return Button {
            coordinator.openSession(item, topology: topology)
        } label: {
            HStack(spacing: 7) {
                Circle()
                    .fill(dot)
                    .frame(width: 6, height: 6)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    Text(item.session.displayTitle)
                        .font(.system(size: 13))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if let provider = item.session.cloudProvider {
                        CloudSessionBadge(provider: provider)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Text(title)
                    .font(.caption2)
                    .foregroundStyle(tint)
                    .fixedSize()
            }
            .frame(minHeight: item.session.cloudProvider == nil ? 40 : 48)
            .padding(.leading, item.session.cloudProvider == nil ? 56 : 40)
            .padding(.trailing, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func quietRow(_ title: String, indentation: CGFloat, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.caption)
                .foregroundStyle(palette.secondary)
                .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                .padding(.leading, indentation)
                .padding(.trailing, 5)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func disclosureChevron(_ expanded: Bool) -> some View {
        Image(systemName: "chevron.right")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(palette.secondary)
            .rotationEffect(.degrees(expanded ? 90 : 0))
            .frame(width: 11)
            .accessibilityHidden(true)
    }

    private func rowCount(_ title: String) -> some View {
        Text(title)
            .font(.caption2)
            .monospacedDigit()
            .foregroundStyle(palette.secondary)
            .fixedSize()
    }

    private func pendingPill(_ count: Int) -> some View {
        Text("\(count)")
            .font(.caption2.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(palette.need)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(palette.needBackground, in: Capsule())
            .fixedSize()
            .accessibilityLabel("\(count) 个待处理会话")
    }

    private func toggle(_ id: String, in ids: Binding<Set<String>>) {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
            if ids.wrappedValue.contains(id) {
                ids.wrappedValue.remove(id)
            } else {
                ids.wrappedValue.insert(id)
            }
        }
    }

    private func moveHost(_ source: String, relativeTo target: String, placeAfter: Bool, hostIDs: [String]) {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
            coordinator.moveHost(source, relativeTo: target, placeAfter: placeAfter, visibleHostIDs: hostIDs, store: store)
        }
    }
}
