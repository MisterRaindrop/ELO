import SwiftUI
import MoshiCore

/// Drawer listing archived sessions with search, 1-tap restore, and direct open.
struct ArchivedSessionsSheet: View {
    let coordinator: NavigationCoordinator
    var onArchiveChanged: (() -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var archivedIDs: Set<String> = SessionArchiveStore.archivedIDs()
    @State private var query = ""

    @State private var result: (search: Search, rows: [TerminalSession])?

    struct Search: Equatable, Sendable {
        let connection: UUID
        let query: String
        let archivedIDs: Set<String>
        let sessions: [TerminalSession]

        @concurrent func matches() async -> [TerminalSession] {
            guard !archivedIDs.isEmpty else { return [] }
            var matches = [TerminalSession]()
            for session in sessions where archivedIDs.contains(session.id) {
                if Task.isCancelled { return [] }
                if query.isEmpty || session.name.localizedCaseInsensitiveContains(query)
                    || session.directory.localizedCaseInsensitiveContains(query)
                    || session.preview?.localizedCaseInsensitiveContains(query) == true {
                    matches.append(session)
                }
            }
            return matches
        }
    }

    var body: some View {
        let search = Search(connection: store.connectionGeneration, query: query.trimmingCharacters(in: .whitespacesAndNewlines),
                            archivedIDs: archivedIDs, sessions: store.snapshot.sessions)
        let loaded = result?.search == search
        let archivedSessions = loaded ? result?.rows ?? [] : []
        NavigationStack {
            List {
                if loaded && archivedSessions.isEmpty {
                    ContentUnavailableView(
                        search.query.isEmpty ? "归档箱为空" : "没有匹配的归档会话",
                        systemImage: "archivebox",
                        description: Text("在服务器列表左滑任意会话即可归档，随时可以在这里恢复。")
                    )
                    .listRowBackground(palette.background)
                } else {
                    ForEach(archivedSessions) { session in
                        HStack(spacing: 12) {
                            MoshiAgentBrandIcon(agentType: session.agentType, size: 18)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(session.name)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Text(session.directory)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            Spacer()
                            Button("恢复") {
                                MoshiHaptics.play(.selection)
                                archivedIDs = SessionArchiveStore.setArchived(false, sessionID: session.id)
                                onArchiveChanged?()
                            }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            let topology = store.topology
                            dismiss()
                            coordinator.selectTab(.feed)
                            coordinator.openTerminal(session.id, siblings: topology.siblings(for: session.id).map(\.id))
                        }
                        .listRowBackground(palette.background)
                    }
                }
            }
            .task(id: search) {
                let rows = await search.matches()
                if !Task.isCancelled { result = (search, rows) }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .searchable(text: $query, prompt: "搜索归档会话")
            .navigationTitle("已归档会话 (\(archivedSessions.count))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}
