import MoshiCore
import SwiftUI

/// Global cross-session search & quick jump palette (⌘K).
/// Local matches can arrive independently of the debounced Mac transcript request.
struct GlobalCommandPaletteSheet: View {
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var query = ""
    @State private var results = CommandPaletteResults()
    @State private var remoteRequest: UUID?
    @State private var showMultiPlatformTrackers = false
    @FocusState private var searchFocused: Bool

    private struct LocalInput: Equatable {
        let key: CommandPaletteResults.Key
        let hosts: [Host]
        let sessions: [TerminalSession]
        let recent: [String]
    }

    private struct RemoteInput: Equatable {
        let key: CommandPaletteResults.Key
        let supported: Bool
    }

    var body: some View {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = CommandPaletteResults.Key(term: term, connection: store.connectionGeneration, instance: store.remoteInstanceID)
        let snapshot = store.snapshot
        let local = LocalInput(key: key, hosts: snapshot.hosts, sessions: snapshot.sessions,
                               recent: term.isEmpty ? RecentSessions.shared.ids : [])
        let remote = RemoteInput(key: key, supported: GlobalSearchClient.isSupported(store))
        let current = results.key == key ? results : CommandPaletteResults()
        let recentSessions = current.recent
        NavigationStack {
            VStack(spacing: 0) {
                searchFieldBar
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                Divider().overlay(palette.line)

                List {
                    if term.isEmpty {
                        Section("快捷跳转") {
                            quickJumpRow("待处理看板", symbol: "square.grid.2x2") {
                                dismiss()
                                coordinator.openPendingBoard()
                            }
                            quickJumpRow("新建会话", symbol: "plus.circle") {
                                dismiss()
                                coordinator.openCreateWorkspace(.session)
                            }
                            quickJumpRow("Daily Chat", symbol: "bubble.left") {
                                dismiss()
                                coordinator.selectTab(.chat)
                            }
                            quickJumpRow("用量与账号", symbol: "gauge.medium") {
                                dismiss()
                                coordinator.systemPath = [.usage]
                                coordinator.selectTab(.system)
                            }
                            if store.capabilities.contains("mobile:tracker-sources") {
                                quickJumpRow("多平台 Issue / PR / MR", symbol: "tray.full") {
                                    showMultiPlatformTrackers = true
                                }
                            }
                        }
                        if !recentSessions.isEmpty {
                            Section("最近会话") {
                                ForEach(recentSessions) { session in
                                    Button {
                                        let topology = store.topology
                                        guard let item = topology.sessionsByID[session.id] else { return }
                                        open(coordinator.route(for: item, topology: topology))
                                    } label: {
                                        HStack(spacing: 10) {
                                            Image(systemName: "terminal")
                                                .font(.caption.weight(.semibold))
                                                .foregroundStyle(palette.secondary)
                                                .frame(width: 24, height: 24)
                                                .background(palette.fill, in: RoundedRectangle(cornerRadius: 6))
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(session.name)
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundStyle(palette.ink)
                                                    .lineLimit(1)
                                                Text(session.directory)
                                                    .font(.caption2)
                                                    .foregroundStyle(palette.secondary)
                                                    .lineLimit(1)
                                                    .truncationMode(.head)
                                            }
                                            Spacer()
                                            Image(systemName: "chevron.right")
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(palette.faint)
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .listRowBackground(palette.card)
                                }
                            }
                        } else if current.localReady {
                            ContentUnavailableView(
                                "输入关键词全局搜索",
                                systemImage: "magnifyingglass",
                                description: Text("支持按会话名、历史消息内容、项目目录或 Agent 类型快速跳转。")
                            )
                            .listRowBackground(Color.clear)
                        }
                    } else {
                        if current.remoteFailed {
                            Section {
                                Text("深度消息检索暂不可用，已展示本地匹配")
                                    .font(.caption)
                                    .foregroundStyle(palette.secondary)
                                    .listRowBackground(palette.card)
                            }
                        }
                        if current.localReady && current.groups.isEmpty && remoteRequest == nil {
                            ContentUnavailableView(
                                "没有找到匹配项",
                                systemImage: "magnifyingglass",
                                description: Text("换个关键词试试会话名、目录名或聊天片段。")
                            )
                            .listRowBackground(Color.clear)
                        } else {
                            let sessionHits = current.groups["session", default: []]
                            let messageHits = current.groups["message", default: []]
                            let projectHits = current.groups["project", default: []]
                            if !sessionHits.isEmpty {
                                Section("会话") {
                                    ForEach(sessionHits) { hit in
                                        hitRow(hit)
                                    }
                                }
                            }
                            if !messageHits.isEmpty {
                                Section("聊天记录命中") {
                                    ForEach(messageHits) { hit in
                                        hitRow(hit)
                                    }
                                }
                            }
                            if !projectHits.isEmpty {
                                Section("项目目录") {
                                    ForEach(projectHits) { hit in
                                        hitRow(hit)
                                    }
                                }
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .background(palette.background)
            }
            .background(palette.background)
            .navigationTitle("全局搜索与跳转")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .onAppear { searchFocused = true }
            .sheet(isPresented: $showMultiPlatformTrackers) {
                NavigationStack {
                    MultiPlatformTrackerView { launchedSessionID, launchError in
                        showMultiPlatformTrackers = false
                        dismiss()
                        MoshiDeepLinkRouter.shared.enqueueLaunchedSession(id: launchedSessionID, launchError: launchError)
                    }
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { showMultiPlatformTrackers = false }
                        }
                    }
                }
                .environment(\.moshiPalette, palette)
                .tint(palette.link)
            }
            .task(id: local) {
                results.begin(key)
                let page = await CommandPaletteResults.search(term: term, snapshot: snapshot, recentIDs: local.recent)
                guard !Task.isCancelled else { return }
                results.updateLocal(page, for: key)
            }
            .task(id: remote) {
                results.begin(key)
                remoteRequest = nil
                guard !term.isEmpty, term.utf16.count <= 200, remote.supported else {
                    results.updateRemote([], for: key)
                    return
                }
                let requestID = UUID()
                remoteRequest = requestID
                defer { if remoteRequest == requestID { remoteRequest = nil } }
                do {
                    try await Task.sleep(for: .milliseconds(160))
                    let response = try await GlobalSearchClient.search(store: store, query: term, limit: 25)
                    guard !Task.isCancelled, remoteRequest == requestID, response.query == term else { return }
                    results.updateRemote(response.hits, for: key)
                } catch is CancellationError {
                    return
                } catch {
                    if !Task.isCancelled, remoteRequest == requestID { results.updateRemote([], for: key, failed: true) }
                }
            }
        }
    }

    private var searchFieldBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.secondary)
            TextField("搜索会话、聊天记录、项目目录…", text: $query)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .focused($searchFocused)
                .submitLabel(.search)
                .accessibilityIdentifier("globalSearch.field")
            if remoteRequest != nil {
                ProgressView().controlSize(.mini)
            } else if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.secondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.75))
    }

    @ViewBuilder
    private func hitRow(_ hit: GlobalSearchHit) -> some View {
        Button {
            guard let destination = coordinator.searchDestination(for: hit, topology: store.topology) else { return }
            open(destination)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Image(systemName: iconName(for: hit.kind))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(hit.kind == "message" ? palette.link : palette.secondary)
                    Text(hit.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let agentType = hit.agentType, !agentType.isEmpty {
                        Text(agentType)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(palette.fill, in: Capsule())
                    }
                }
                if !hit.subtitle.isEmpty {
                    Text(hit.subtitle)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                if let snippet = hit.snippet, !snippet.isEmpty {
                    Text(snippet)
                        .font(.caption)
                        .foregroundStyle(palette.ink.opacity(0.85))
                        .lineLimit(2)
                        .padding(.top, 1)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(palette.card)
    }

    private func open(_ route: PrimaryRoute) {
        MoshiHaptics.play(.selection)
        dismiss()
        coordinator.selectTab(.feed)
        coordinator.push(route)
    }

    private func quickJumpRow(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button {
            MoshiHaptics.play(.selection)
            action()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: symbol)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 24, height: 24)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 6))
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.faint)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(palette.card)
    }

    private func iconName(for kind: String) -> String {
        switch kind {
        case "message": "text.bubble"
        case "project": "folder"
        case "command": "bolt"
        default: "terminal"
        }
    }
}

struct CommandPaletteResults {
    struct Key: Equatable {
        let term: String
        let connection: UUID
        let instance: String?
    }

    struct Page: Sendable {
        var hits: [GlobalSearchHit] = []
        var recent: [TerminalSession] = []
    }

    private(set) var key: Key?
    private(set) var localReady = false
    private(set) var remoteFailed = false
    private(set) var groups: [String: [GlobalSearchHit]] = [:]
    private(set) var recent: [TerminalSession] = []
    private var local: [GlobalSearchHit] = []
    private var remote: [GlobalSearchHit] = []

    mutating func begin(_ key: Key) {
        if self.key != key {
            self = Self()
            self.key = key
        }
    }

    mutating func updateLocal(_ page: Page, for key: Key) {
        guard key == self.key else { return }
        localReady = true
        recent = page.recent
        local = page.hits
        merge()
    }

    mutating func updateRemote(_ hits: [GlobalSearchHit], for key: Key, failed: Bool = false) {
        guard key == self.key else { return }
        remoteFailed = failed
        remote = hits
        merge()
    }

    private mutating func merge() {
        let hits = LocalGlobalSearchEngine.merge(local: local, remote: remote, limit: 30)
        groups = Dictionary(grouping: hits, by: \.kind)
    }

    @concurrent static func search(term: String, snapshot: WorkspaceSnapshot, recentIDs: [String]) async -> Page {
        if !term.isEmpty {
            guard !Task.isCancelled else { return Page() }
            return Page(hits: LocalGlobalSearchEngine.search(query: term, snapshot: snapshot, limit: 20))
        }
        let sessions = snapshot.sessions
        let byID = Dictionary(sessions.lazy.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var seen = Set<String>()
        var recent = [TerminalSession]()
        for id in recentIDs where seen.insert(id).inserted {
            if let session = byID[id] { recent.append(session) }
            if recent.count == 10 { return Page(recent: recent) }
        }

        // Keep a bounded, stable top ten. Parse each timestamp at most once.
        let limit = 10 - recent.count
        var rest: [(session: TerminalSession, date: Date)] = []
        for session in sessions where !seen.contains(session.id) {
            if Task.isCancelled { return Page() }
            let date = session.activityDate ?? .distantPast
            let index = rest.firstIndex { $0.date < date } ?? rest.count
            if index < limit {
                rest.insert((session, date), at: index)
                if rest.count > limit { rest.removeLast() }
            }
        }
        recent.append(contentsOf: rest.map(\.session))
        return Page(recent: recent)
    }
}
