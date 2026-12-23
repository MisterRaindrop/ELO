import SwiftUI
import MoshiCore

struct SessionLinkDetailView: View {
    let sessionID: String
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var associationHost: Host?

    init(sessionID: String, coordinator: NavigationCoordinator) {
        self.sessionID = sessionID
        self.coordinator = coordinator
    }

    var body: some View {
        let topology = store.topology

        Group {
            if let item = topology.sessionsByID[sessionID] {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        heading(item)

                        if let issue = item.linkIssue {
                            warning(issue, hostName: item.host?.name)
                        }

                        metadata(item)

                        if item.isOpenable, let host = item.host {
                            actions(item, host: host, topology: topology)
                                .padding(.top, 2)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
                    .padding(.bottom, 26)
                }
            } else {
                ContentUnavailableView("会话不可用", systemImage: "terminal", description: Text("当前找不到这条会话。"))
            }
        }
        .background { WorkspaceBackground() }
        .tint(palette.link)
        .navigationTitle("会话归属与状态")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $associationHost) { host in
            ManualSessionAssociationSheet(sessionID: sessionID, hostID: host.id)
                .presentationDetents([.fraction(0.78), .large])
                .presentationDragIndicator(.visible)
                .presentationBackground(palette.background)
        }
    }

    private func heading(_ item: ResolvedSession) -> some View {
        HStack(alignment: .lastTextBaseline, spacing: 10) {
            Text(item.session.name)
                .font(.system(size: 26, weight: .bold))
                .tracking(-0.7)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 0)

            statusPill(item)
        }
        .padding(.horizontal, 2)
        .padding(.top, 2)
    }

    private func statusPill(_ item: ResolvedSession) -> some View {
        let colors: (ink: Color, fill: Color) = switch item.column {
        case .waiting: (palette.need, palette.needBackground)
        case .running: (palette.ok, palette.okBackground)
        case .paused: (palette.run, palette.runBackground)
        case .done: (palette.secondary, palette.fill)
        case .failed, .unavailable: (palette.bad, palette.badBackground)
        }
        let title = item.column == .unavailable ? item.linkIssue?.title ?? item.column.title : item.column.title

        return HStack(spacing: 4) {
            Circle().fill(colors.ink).frame(width: 5, height: 5)
                .accessibilityHidden(true)
            Text(title)
                .font(.system(size: 11, weight: .semibold))
        }
        .foregroundStyle(colors.ink)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(colors.fill, in: Capsule())
        .fixedSize()
    }

    private func warning(_ issue: SessionLinkIssue, hostName: String?) -> some View {
        let message: String = switch issue {
        case .missingHost:
            "此会话缺少有效的来源主机标识。等待来源补齐信息后，才能确认归属。"
        case .hostOffline:
            "已保留会话记录和已知工作区归属。\(hostName ?? "主机") 上线后即可续接终端。"
        case .unmatchedWorktree:
            "原始运行目录已保留。可以打开终端，或手动选择 \(hostName ?? "来源主机") 上的 Worktree。"
        case .missingDirectory:
            "\(hostName ?? "来源主机") 未上报运行目录。可以打开终端，或选择同一台主机上的 Worktree。"
        }
        let shape = RoundedRectangle(cornerRadius: 14)

        return VStack(alignment: .leading, spacing: 3) {
            Text(issue.title)
                .fontWeight(.semibold)
                .accessibilityAddTraits(.isHeader)

            Text(message)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 13))
        .foregroundStyle(palette.need)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(palette.needBackground, in: shape)
        .overlay { shape.strokeBorder(palette.needLine, lineWidth: 0.5) }
    }

    private func metadata(_ item: ResolvedSession) -> some View {
        let host = item.host.map { "\($0.name) (#\(item.hostNumber))" } ?? "主机待确认"
        let worktree = item.worktree.map { "\($0.name) (\($0.branch))" } ?? "未匹配"
        let rows = [
            ("来源主机", host),
            ("归属项目", item.project?.name ?? "未关联"),
            ("归属 Worktree", worktree),
            ("原始运行目录", item.originalDirectory.isEmpty ? "未上报" : item.originalDirectory),
            ("最近状态", item.summaryText)
        ]

        return VStack(spacing: 0) {
            ForEach(rows.indices, id: \.self) { index in
                let (title, value) = rows[index]
                let isDirectory = index == 3

                if index > 0 {
                    Rectangle().fill(palette.line).frame(height: 0.5)
                }

                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(title)
                        .font(.system(size: 13))
                        .foregroundStyle(palette.secondary)
                        .fixedSize()

                    Spacer(minLength: 0)

                    Text(value)
                        .font(.system(size: isDirectory ? 11.5 : 13, weight: .medium, design: isDirectory ? .monospaced : .default))
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.trailing)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                .padding(.vertical, 10)
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .glassSurface(radius: 16)
    }

    private func actions(_ item: ResolvedSession, host: Host, topology: WorkspaceTopology) -> some View {
        VStack(spacing: 8) {
            Button {
                guard store.session(sessionID)?.hostID == host.id, store.host(host.id)?.online == true else { return }
                coordinator.openTerminal(sessionID, siblings: topology.siblings(for: sessionID).map(\.id))
            } label: {
                actionLabel("打开终端")
                    .foregroundStyle(.white)
                    .background(palette.link, in: .rect(cornerRadius: 11))
            }
            .buttonStyle(.plain)

            Button {
                associationHost = host
            } label: {
                actionLabel(item.worktree == nil ? "手动关联 \(host.name) 的 Worktree" : "调整归属 Worktree", icon: "link")
                    .foregroundStyle(palette.ink)
                    .background(palette.card, in: .rect(cornerRadius: 11))
                    .overlay { RoundedRectangle(cornerRadius: 11).strokeBorder(palette.line, lineWidth: 0.5) }
            }
            .buttonStyle(.plain)

            if item.isManualLink {
                Button(role: .destructive) {
                    guard store.session(sessionID)?.hostID == host.id,
                          store.host(host.id)?.online == true,
                          var links = store.preferences.manualSessionWorktrees,
                          links[sessionID]?.hostID == host.id
                    else { return }
                    links.removeValue(forKey: sessionID)
                    store.preferences.manualSessionWorktrees = links.isEmpty ? nil : links
                } label: {
                    actionLabel("清除手动关联")
                        .foregroundStyle(palette.bad)
                        .background(palette.badBackground, in: .rect(cornerRadius: 11))
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func actionLabel(_ title: String, icon: String? = nil) -> some View {
        HStack(spacing: 6) {
            if let icon {
                Image(systemName: icon).accessibilityHidden(true)
            }
            Text(title)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 13.5, weight: .semibold))
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, minHeight: 44)
        .contentShape(Rectangle())
    }
}

struct UnlinkedSessionsListView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        let topology = store.topology
        let items = topology.unlinkedSessions()

        Group {
            if items.isEmpty {
                ContentUnavailableView(
                    "没有异常会话",
                    systemImage: "checkmark.circle",
                    description: Text("现有会话均已关联到在线主机的 Worktree。")
                )
            } else {
                List {
                    section("未关联工作区", symbol: "link", items: items.filter {
                        $0.linkIssue == .missingDirectory || $0.linkIssue == .unmatchedWorktree
                    })
                    section("主机离线", symbol: "bolt.slash", items: items.filter { $0.linkIssue == .hostOffline })
                    section("主机待确认", symbol: "questionmark", items: items.filter { $0.linkIssue == .missingHost })
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
            }
        }
        .background { WorkspaceBackground() }
        .navigationTitle("未关联与异常会话")
        .navigationBarTitleDisplayMode(.large)
    }

    @ViewBuilder
    private func section(_ title: String, symbol: String, items: [ResolvedSession]) -> some View {
        if !items.isEmpty {
            Section(title) {
                ForEach(items) { item in
                    Button {
                        coordinator.openSessionDetail(item.id)
                    } label: {
                        row(item, symbol: symbol)
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(palette.card)
                    .listRowSeparatorTint(palette.line)
                }
            }
        }
    }

    private func row(_ item: ResolvedSession, symbol: String) -> some View {
        let source = item.host.map { "\($0.name) (#\(item.hostNumber))" }
        let context = switch item.linkIssue {
        case .missingDirectory, .unmatchedWorktree:
            [source, item.linkIssue?.title].compactMap { $0 }.joined(separator: " · ")
        case .hostOffline:
            item.worktree == nil ? source ?? item.summaryText : item.locationLabelWithHostNumber
        case .missingHost, nil:
            item.originalDirectory.isEmpty ? item.summaryText : item.originalDirectory
        }

        return HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(palette.need)
                .frame(width: 32, height: 32)
                .background(palette.needBackground, in: .rect(cornerRadius: 8))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(item.session.name)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(context)
                    .font(.system(size: 12))
                    .foregroundStyle(palette.secondary)
                    .lineLimit(2)
            }

            Spacer(minLength: 0)

            Image(systemName: "chevron.right")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(palette.faint)
                .accessibilityHidden(true)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
}

private struct ManualSessionAssociationSheet: View {
    let sessionID: String
    let hostID: String

    @Environment(\.dismiss) private var dismiss
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var projectName = ""
    @State private var worktreeName = ""

    private var topology: WorkspaceTopology {
        store.topology
    }

    private var sourceHost: Host? {
        guard store.session(sessionID)?.hostID == hostID, let host = store.host(hostID), host.online else { return nil }
        return host
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header

            if sourceHost != nil {
                Text("手动关联只更新工作区归属，原始运行目录仍会保留。")
                    .font(.system(size: 12))
                    .foregroundStyle(palette.secondary)

                ScrollView {
                    let topology = topology
                    let worktrees = topology.projects(for: hostID).flatMap(\.worktrees)
                    if worktrees.isEmpty {
                        customFields
                    } else {
                        worktreeOptions(worktrees, selectedID: topology.sessionsByID[sessionID]?.worktree?.id)
                    }
                }
                .scrollDismissesKeyboard(.interactively)
            } else {
                ContentUnavailableView(
                    "来源主机不可用",
                    systemImage: "exclamationmark.circle",
                    description: Text("请确认会话来源及主机在线状态后重试。")
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 17)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var header: some View {
        HStack(spacing: 12) {
            Text(sourceHost.map { "选择 \($0.name) 的 Worktree" } ?? "手动关联 Worktree")
                .font(.system(size: 17, weight: .bold))
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 0)

            Button("取消", role: .cancel) { dismiss() }
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(palette.run)
                .buttonStyle(.plain)
                .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                .fixedSize()
        }
    }

    private func worktreeOptions(_ worktrees: [DerivedWorktree], selectedID: String?) -> some View {
        LazyVStack(spacing: 0) {
            ForEach(worktrees) { worktree in
                if worktree.id != worktrees.first?.id {
                    Rectangle().fill(palette.line).frame(height: 0.5).padding(.leading, 52)
                }

                Button {
                    guard let currentWorktree = topology.worktreesByID[worktree.id], currentWorktree.hostID == hostID else { return }
                    save(SessionWorktreeLink(
                        hostID: currentWorktree.hostID,
                        projectName: currentWorktree.projectName,
                        worktreeName: currentWorktree.name,
                        branch: currentWorktree.branch,
                        path: currentWorktree.path
                    ))
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(palette.run)
                            .frame(width: 30, height: 30)
                            .background(palette.runBackground, in: .rect(cornerRadius: 8))
                            .accessibilityHidden(true)

                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(worktree.projectName) / \(worktree.name)")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text(worktree.path.isEmpty ? worktree.branch : "\(worktree.branch) · \(worktree.path)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(palette.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        if worktree.id == selectedID {
                            Image(systemName: "checkmark")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(palette.link)
                                .accessibilityHidden(true)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(worktree.id == selectedID ? .isSelected : [])
            }
        }
        .glassSurface(radius: 15)
    }

    private var customFields: some View {
        let project = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let worktree = worktreeName.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSave = !project.isEmpty && !worktree.isEmpty

        return VStack(alignment: .leading, spacing: 10) {
            Text("此主机暂无已识别的 Worktree，可输入项目和 Worktree 名称。")
                .font(.footnote)
                .foregroundStyle(palette.secondary)

            VStack(spacing: 0) {
                TextField("项目名称", text: $projectName)
                    .padding(12)
                Rectangle().fill(palette.line).frame(height: 0.5).padding(.leading, 12)
                TextField("Worktree 名称", text: $worktreeName)
                    .padding(12)
            }
            .font(.subheadline)
            .foregroundStyle(palette.ink)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .glassSurface(radius: 15)

            Button {
                guard canSave, let session = store.session(sessionID), topology.projects(for: hostID).isEmpty else { return }
                let directory = session.directory.trimmingCharacters(in: .whitespacesAndNewlines)
                save(SessionWorktreeLink(
                    hostID: hostID,
                    projectName: project,
                    worktreeName: worktree,
                    branch: "未上报",
                    path: directory == "~" ? "" : directory
                ))
            } label: {
                Text("保存关联")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(canSave ? .white : palette.secondary)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .background(canSave ? palette.link : palette.fill, in: .rect(cornerRadius: 11))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canSave)
        }
    }

    private func save(_ link: SessionWorktreeLink) {
        guard let host = sourceHost, link.hostID == host.id else { return }
        var links = store.preferences.manualSessionWorktrees ?? [:]
        links[sessionID] = link
        store.preferences.manualSessionWorktrees = links
        dismiss()
    }
}
