import SwiftUI
import MoshiCore

/// One session on screen. Its title lists the sessions next to it and the ones that
/// need attention elsewhere, so switching never goes back through the lists.
struct SessionPagerView: View {
    let sessionID: String
    let sessionIDs: [String]
    let messageID: String?
    let openChat: Bool
    var coordinator: NavigationCoordinator? = nil
    @State private var activeSessionID: String
    @Environment(WorkspaceStore.self) private var store

    init(sessionID: String, sessionIDs: [String] = [], coordinator: NavigationCoordinator? = nil,
         messageID: String? = nil, openChat: Bool = false) {
        self.sessionID = sessionID
        self.sessionIDs = sessionIDs
        self.coordinator = coordinator
        self.messageID = messageID
        self.openChat = openChat
        _activeSessionID = State(initialValue: sessionID)
    }

    #if DEBUG
    /// Shows the live screen without a Mac, so its layout can be checked in the simulator.
    private static let previewsLiveScreen = ProcessInfo.processInfo.arguments.contains("--live-terminal-preview")
    #else
    private static let previewsLiveScreen = false
    #endif

    private func siblingIDs(in topology: WorkspaceTopology) -> [String] {
        let liveSiblings = topology.siblings(for: activeSessionID)
            .filter { $0.isOpenable && $0.session.kind == .tmux }
            .map(\.id)
        let eligible = Set(liveSiblings)
        var seen = Set<String>()
        var ids = sessionIDs.filter { (eligible.contains($0) || $0 == activeSessionID) && seen.insert($0).inserted }
        for id in liveSiblings where seen.insert(id).inserted {
            ids.append(id)
        }
        if !ids.contains(activeSessionID) { ids.insert(activeSessionID, at: 0) }
        return ids
    }

    var body: some View {
        let topology = store.topology
        let switcher = makeSwitcher(topology)
        Group {
            if store.isRemote || Self.previewsLiveScreen {
                LiveTerminalScreen(sessionID: activeSessionID, switcher: switcher, store: store,
                                   messageID: activeSessionID == sessionID ? messageID : nil,
                                   openChat: activeSessionID == sessionID && openChat).id(activeSessionID)
            } else {
                TerminalScreen(sessionID: activeSessionID, switcher: switcher).id(activeSessionID)
            }
        }
        .toolbar(.hidden, for: .tabBar)
        // Just the back chevron: the title in the middle needs the room.
        .toolbarRole(.editor)
        .onChange(of: sessionID) { _, next in
            activeSessionID = next
        }
    }

    private func makeSwitcher(_ topology: WorkspaceTopology) -> SessionSwitcher {
        let current = topology.sessionsByID[activeSessionID]
        var groups: [SessionSwitcher.Group] = []
        // Leaving a shell closes its PTY. Only tmux has switch targets.
        if current?.session.kind == .tmux {
            let siblings = siblingIDs(in: topology).compactMap { topology.sessionsByID[$0] }
            groups.append(.init(id: "near", title: nil, sessions: siblings))
            let near = Set(siblings.map(\.id))
            func reachable(_ item: ResolvedSession) -> Bool {
                !near.contains(item.id) && item.isOpenable && item.worktree != nil && item.session.kind == .tmux
            }
            // The menu has six slots. Stop as soon as they are filled and use
            // the topology's index for recent sessions instead of rescanning.
            var others = Array(topology.sessions.lazy.filter {
                ($0.column == .waiting || $0.column == .running) && reachable($0)
            }.prefix(6))
            if others.count < 6 {
                for id in RecentSessions.shared.ids {
                    guard let item = topology.sessionsByID[id], reachable(item),
                          !others.contains(where: { $0.id == id }) else { continue }
                    others.append(item)
                    if others.count == 6 { break }
                }
            }
            if !others.isEmpty { groups.append(.init(id: "other", title: "其他会话", sessions: others)) }
        }

        let host = current?.host?.name ?? store.host(current?.session.hostID ?? store.session(activeSessionID)?.hostID)?.name ?? "主机待确认"
        let place = current?.worktree.map { $0.branch.isEmpty ? $0.name : $0.branch }
        var switcher = SessionSwitcher(
            subtitle: place.map { "\(host) · \($0)" } ?? host,
            groups: groups,
            select: { id in
                guard id != activeSessionID, let target = store.session(id), store.host(target.hostID)?.online == true else { return }
                activeSessionID = target.id
            }
        )
        if let coordinator {
            if let hostID = current?.session.hostID, current?.host != nil {
                switcher.showAll = { coordinator.showServer(hostID) }
            }
            if let worktree = current?.worktree, let hostID = current?.host?.id {
                switcher.openLocation = { coordinator.openWorktree(worktree.id, hostID: hostID) }
            } else {
                let id = activeSessionID
                switcher.locationTitle = "会话详情"
                switcher.openLocation = { coordinator.openSessionDetail(id) }
            }
        }
        return switcher
    }
}
