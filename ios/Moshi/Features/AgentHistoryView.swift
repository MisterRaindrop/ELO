import SwiftUI
import MoshiCore

/// Browse recent historical Claude / Codex / Antigravity sessions on a host
/// and Resume or Fork directly into a live terminal session.
struct AgentHistoryView: View {
    let hostID: String
    var directory: String? = nil
    var onOpenSession: ((String) -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var items: [AgentHistoryItem] = []
    @State private var query = ""
    @State private var agentFilter = "all"
    @State private var loading = false
    @State private var launchingID: String?
    @State private var error: String?

    private var filtered: [AgentHistoryItem] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return items.filter { item in
            let matchesAgent = agentFilter == "all" || item.agentType.lowercased() == agentFilter
            let matchesQuery = q.isEmpty
                || item.title.localizedCaseInsensitiveContains(q)
                || (item.directory?.localizedCaseInsensitiveContains(q) ?? false)
            return matchesAgent && matchesQuery
        }
    }

    var body: some View {
        List {
            if !RemoteGitActionsClient.canBrowseHistory(store: store, hostID: hostID) {
                ContentUnavailableView(
                    store.isFederated ? "所选主机暂不支持历史会话" : "Mac Hub 暂不支持历史会话",
                    systemImage: "clock.arrow.circlepath",
                    description: Text(store.isFederated ? "请在连接与设备中查看 Core 能力。" : "请更新并连接支持 mobile:agent-history 的 Mac Hub。")
                )
                .listRowBackground(palette.background)
            } else {
                Section {
                    Picker("Agent", selection: $agentFilter) {
                        Text("全部").tag("all")
                        Text("Claude").tag("claude")
                        Text("Codex").tag("codex")
                        Text("AGY").tag("antigravity")
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(palette.background)
                    .listRowSeparator(.hidden)
                }

                if let error {
                    Section {
                        ErrorText(text: error)
                            .listRowBackground(palette.card)
                    }
                }

                if loading && items.isEmpty {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在扫描历史会话…").foregroundStyle(palette.secondary)
                        }
                        .listRowBackground(palette.background)
                    }
                } else if filtered.isEmpty {
                    ContentUnavailableView(
                        query.isEmpty ? "暂无历史会话" : "没有匹配的历史会话",
                        systemImage: "clock.arrow.circlepath",
                        description: Text(query.isEmpty ? (store.isFederated ? "主机快照中暂无可恢复的对话。" : "在 Mac 上运行过的 Claude、Codex、Antigravity 会话会显示在这里。") : "换个关键词试试。")
                    )
                    .listRowBackground(palette.background)
                } else {
                    Section {
                        ForEach(filtered) { item in
                            historyRow(item)
                                .listRowBackground(palette.background)
                        }
                    } header: {
                        ListHeader(title: "最近会话", detail: "\(filtered.count)")
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle("历史会话")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "搜索标题或目录")
        .refreshable { await load() }
        .task(id: store.isFederated ? store.sessionsRevision : nil) { await load() }
    }

    private func historyRow(_ item: AgentHistoryItem) -> some View {
        let busy = launchingID == item.id
        let color = MoshiAgentBrandIcon.spec(for: item.agentType, palette: palette).color
        return HStack(spacing: 10) {
            MoshiAgentBrandIcon(agentType: item.agentType, size: 16)
                .frame(width: 34, height: 34)
                .background(color.opacity(0.10), in: .rect(cornerRadius: 9))

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(item.updatedAt.formatted(.relative(presentation: .named)))
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                }
                if let dir = item.directory, !dir.isEmpty {
                    Text(SessionNaming.shortPath(dir))
                        .font(.caption.monospaced())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }

            if busy {
                ProgressView().controlSize(.small)
            } else {
                Menu {
                    if RemoteGitActionsClient.canResumeHistory(store: store, hostID: hostID) {
                        Button("继续会话 (Resume)", systemImage: "play") {
                            Task { await launch(item, fork: false) }
                        }
                    }
                    if RemoteGitActionsClient.canFork(store: store, hostID: hostID) {
                        Button("分叉新会话 (Fork)", systemImage: "arrow.triangle.branch") {
                            Task { await launch(item, fork: true) }
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.title3)
                        .foregroundStyle(palette.secondary)
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                }
                .disabled(launchingID != nil)
            }
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
        .onTapGesture {
            guard launchingID == nil, RemoteGitActionsClient.canResumeHistory(store: store, hostID: hostID) else { return }
            Task { await launch(item, fork: false) }
        }
    }

    private func load() async {
        guard !loading, RemoteGitActionsClient.canBrowseHistory(store: store, hostID: hostID) else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            items = try await RemoteGitActionsClient.fetchAgentHistory(store: store, hostID: hostID, directory: directory)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func launch(_ item: AgentHistoryItem, fork: Bool) async {
        launchingID = item.id
        error = nil
        defer { launchingID = nil }
        do {
            let result = fork
                ? try await RemoteGitActionsClient.forkSession(store: store, item: item)
                : try await RemoteGitActionsClient.resumeHistorySession(store: store, item: item)
            if !store.isFederated { await store.refreshRemote() }
            if let launchError = result.launchError, !launchError.isEmpty {
                error = launchError
            }
            if !result.sessionID.isEmpty {
                Haptics.success()
                onOpenSession?(result.sessionID)
                dismiss()
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
