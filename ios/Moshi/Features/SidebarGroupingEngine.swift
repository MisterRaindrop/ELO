import Foundation
import MoshiCore
import Observation

@Observable @MainActor final class SidebarPreferencesStore {
    private enum Key {
        static let groupBy = "elo.minimal.sidebar.groupBy"
        static let sortBy = "elo.minimal.sidebar.sortBy"
        static let hideIdle = "elo.minimal.sidebar.hideIdle"
        static let collapsedGroupIDs = "elo.minimal.sidebar.collapsedGroupIDs"
    }

    private let defaults: UserDefaults

    var groupBy: SidebarGroupBy {
        didSet {
            guard groupBy != oldValue else { return }
            defaults.set(groupBy.rawValue, forKey: Key.groupBy)
            collapsedGroupIDs.removeAll()
        }
    }

    var sortBy: SidebarSortBy {
        didSet { defaults.set(sortBy.rawValue, forKey: Key.sortBy) }
    }

    var hideIdle: Bool {
        didSet { defaults.set(hideIdle, forKey: Key.hideIdle) }
    }

    var collapsedGroupIDs: Set<String> {
        didSet { defaults.set(collapsedGroupIDs.sorted(), forKey: Key.collapsedGroupIDs) }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        groupBy = defaults.string(forKey: Key.groupBy).flatMap(SidebarGroupBy.init(rawValue:)) ?? .project
        sortBy = defaults.string(forKey: Key.sortBy).flatMap(SidebarSortBy.init(rawValue:)) ?? .recent
        hideIdle = defaults.bool(forKey: Key.hideIdle)
        collapsedGroupIDs = Set(defaults.stringArray(forKey: Key.collapsedGroupIDs) ?? [])
    }

    func isCollapsed(_ groupID: String) -> Bool {
        collapsedGroupIDs.contains(groupID)
    }

    func toggleCollapsed(_ groupID: String) {
        collapsedGroupIDs.formSymmetricDifference([groupID])
    }

    func areAllCollapsed(in groups: [SidebarGroupModel]) -> Bool {
        groups.allSatisfy { isCollapsed($0.id) }
    }

    func setAllCollapsed(_ collapse: Bool, in groups: [SidebarGroupModel]) {
        if collapse {
            collapsedGroupIDs.formUnion(groups.map(\.id))
        } else {
            collapsedGroupIDs.removeAll()
        }
    }

    func setGroupBy(_ next: SidebarGroupBy) {
        groupBy = next
    }
}

enum SidebarGroupingEngine {
    static func hostKind(for host: MoshiCore.Host?, hostID: String, macName: String) -> WorkHostKind {
        let id = hostID.lowercased()
        let name = host?.name.lowercased() ?? ""
        let address = host?.address.lowercased() ?? ""
        let localPrefixes = ["macbook", "imac", "mac mini", "mac studio", "mac pro", "此计算机"]
        if ["mac", "local", "localhost"].contains(id)
            || ["localhost", "127.0.0.1", "::1"].contains(address)
            || (!name.isEmpty && name == macName.lowercased())
            || localPrefixes.contains(where: { name.hasPrefix($0) }) {
            return .local
        }

        let cloudHints = ["cloud", "云端", "sandbox", "vm"]
        if cloudHints.contains(where: { id.contains($0) || name.contains($0) || address.contains($0) }) {
            return .cloud
        }
        return .ssh
    }

    static func hostShortLabel(for host: MoshiCore.Host?, hostID: String, kind: WorkHostKind) -> String {
        switch kind {
        case .local: return kind.shortDefaultLabel
        case .cloud:
            guard let name = host?.name, !name.isEmpty else { return kind.shortDefaultLabel }
            return name
        case .ssh: return host?.name ?? hostID
        }
    }

    static func isWorktreeSession(_ resolved: ResolvedSession) -> Bool {
        guard let worktree = resolved.worktree else { return false }
        if worktree.path.contains("/worktrees/") || worktree.path.contains("/.worktrees/")
            || (resolved.project?.worktrees.count ?? 0) > 1 {
            return true
        }

        // WorkspaceTopology gives ordinary directories a synthetic main branch.
        let branch = worktree.branch.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !branch.isEmpty, branch != "未上报" else { return false }
        return resolved.isManualLink || branch != "main" || worktree.name != "主工作区"
    }

    static func buildGroups(
        topology: WorkspaceTopology, macName: String, groupBy: SidebarGroupBy,
        sortBy: SidebarSortBy, hideIdle: Bool, archivedIDs: Set<String> = []
    ) -> [SidebarGroupModel] {
        let rows = topology.sessions.compactMap { resolved -> SidebarSessionRowItem? in
            guard !archivedIDs.contains(resolved.id), !hideIdle || isActive(resolved.column) else { return nil }
            return row(for: resolved, macName: macName)
        }.sorted { left, right in
            if sortBy == .recent {
                let leftRank = priority(left.column)
                let rightRank = priority(right.column)
                if leftRank != rightRank { return leftRank < rightRank }
                if left.lastActiveAt != right.lastActiveAt { return left.lastActiveAt > right.lastActiveAt }
            }
            let order = left.worktreeLabel.localizedCaseInsensitiveCompare(right.worktreeLabel)
            return order == .orderedSame ? left.id < right.id : order == .orderedAscending
        }

        // The first sorted row in each group determines its position in the drawer.
        var headers: [(id: String, title: String)] = []
        var groups: [String: [SidebarSessionRowItem]] = [:]
        for item in rows {
            let header: (id: String, title: String) = switch groupBy {
            case .project: ("\(item.projectName)@\(item.hostID)", item.projectName)
            case .host: ("host:\(item.hostID)", item.hostKind == .local ? "此计算机" : item.hostLabel)
            case .status:
                switch item.column {
                case .waiting, .running: ("status:active", "进行中")
                case .failed, .unavailable: ("status:exceptions", "异常")
                case .paused, .done: ("status:idle", "已暂停 / 空闲 / 已完成")
                }
            }
            if groups[header.id] == nil { headers.append(header) }
            groups[header.id, default: []].append(item)
        }

        return headers.map { header in
            let items = groups[header.id] ?? []
            let hostItem = groupBy == .status ? nil : items.first
            return SidebarGroupModel(
                id: header.id, title: header.title, hostKind: hostItem?.hostKind, hostLabel: hostItem?.hostLabel ?? "",
                items: items, hasWaiting: items.contains { $0.column == .waiting },
                hasRunning: items.contains { $0.column == .running }
            )
        }
    }

    static func partitionDailyChats(_ chats: [DailyChatSummary]) -> (pinned: [DailyChatSummary], recent: [DailyChatSummary]) {
        var pinned: [DailyChatSummary] = []
        var recent: [DailyChatSummary] = []
        for chat in chats {
            if chat.pinned { pinned.append(chat) }
            else { recent.append(chat) }
        }
        return (pinned, recent)
    }

    private static func row(for resolved: ResolvedSession, macName: String) -> SidebarSessionRowItem {
        let session = resolved.session
        let kind = hostKind(for: resolved.host, hostID: session.hostID, macName: macName)
        let worktreeName = resolved.worktree?.name ?? ""
        let projectName = resolved.project?.name ?? resolved.worktree?.projectName
            ?? (resolved.originalDirectory as NSString).lastPathComponent
        return SidebarSessionRowItem(
            id: session.id, title: session.name,
            worktreeLabel: worktreeName.isEmpty ? session.name : worktreeName,
            projectName: ["", "/", "~", ".", ".."].contains(projectName) ? "未分组" : projectName,
            hostID: session.hostID,
            hostLabel: hostShortLabel(for: resolved.host, hostID: session.hostID, kind: kind),
            hostKind: kind, isWorktree: isWorktreeSession(resolved), column: resolved.column,
            lastActiveAt: session.activityDate ?? .distantPast
        )
    }

    private static func isActive(_ column: SessionBoardColumn) -> Bool {
        column == .waiting || column == .running
    }

    private static func priority(_ column: SessionBoardColumn) -> Int {
        switch column {
        case .waiting: 0
        case .running: 1
        case .failed, .unavailable: 2
        case .paused, .done: 3
        }
    }
}
