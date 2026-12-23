import Foundation
import MoshiCore

/// Value-only inputs for background list work. Bot messages, presentation state
/// and unrelated preferences cannot invalidate these lists.
struct WorkspaceListSource: Equatable, Sendable {
    let connection: UUID
    let hosts: [Host]
    let sessions: [TerminalSession]
    let tasks: [WorkTask]
    let query: String

    init(snapshot: WorkspaceSnapshot, connection: UUID, query: String = "") {
        self.connection = connection
        hosts = snapshot.hosts
        sessions = snapshot.sessions
        tasks = snapshot.tasks
        self.query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func matches(_ fields: String?...) -> Bool {
        query.isEmpty || fields.contains { $0?.localizedCaseInsensitiveContains(query) == true }
    }

    var sessionsByID: [String: TerminalSession] {
        Dictionary(sessions.lazy.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
}

struct WorkspaceTree: Sendable {
    struct Entry: Identifiable, Sendable {
        let session: TerminalSession
        let tasks: [WorkTask]
        var id: String { session.id }
    }

    struct Repository: Identifiable, Sendable {
        let id: String
        var directories: [String] = []
        var entries: [String: [Entry]] = [:]
    }

    struct Branch: Identifiable, Sendable {
        let host: Host
        let repos: [Repository]
        let siblings: [String]
        var id: String { host.id }
    }

    let input: WorkspaceListSource
    var hosts: [Branch] = []
    var unassigned: [WorkTask] = []

    @concurrent static func build(_ source: WorkspaceListSource) async -> Self {
        var tree = Self(input: source)
        var tasksBySession: [String: [WorkTask]] = [:]
        for task in source.tasks {
            if let id = task.sessionID { tasksBySession[id, default: []].append(task) }
        }
        let sessions = Dictionary(grouping: source.sessions, by: \.hostID)
        let sessionsByID = source.sessionsByID
        let hostNames = Dictionary(source.hosts.lazy.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        var placed = Set<String>()
        for host in source.hosts {
            let hostMatches = source.matches(host.name, host.address)
            var paths: [String] = []
            var repos: [String: Repository] = [:]
            var ids: [String: [String]] = [:]
            for session in sessions[host.id, default: []] {
                if Task.isCancelled { return tree }
                let tasks = tasksBySession[session.id, default: []].sorted { $0.updatedAt > $1.updatedAt }
                let dir = normalized(session.directory)
                let repo = repository(directory: dir, tasks: tasks)
                let matched = hostMatches || source.matches(session.name, session.directory, repo)
                let visible = matched ? tasks : tasks.filter { source.matches($0.title, $0.note, $0.assistant, $0.repo) }
                guard matched || !visible.isEmpty else { continue }
                if repos[repo] == nil {
                    paths.append(repo)
                    repos[repo] = Repository(id: repo)
                }
                if repos[repo]?.entries[dir] == nil { repos[repo]?.directories.append(dir) }
                repos[repo]?.entries[dir, default: []].append(Entry(session: session, tasks: visible))
                ids[repo, default: []].append(session.id)
                placed.formUnion(visible.lazy.map(\.id))
            }
            if hostMatches || !paths.isEmpty {
                // Pager order follows each repo's session order, even across interleaved directories.
                tree.hosts.append(Branch(host: host, repos: paths.compactMap { repos[$0] },
                                         siblings: paths.flatMap { ids[$0, default: []] }))
            }
        }
        // A task with a known host is already placed if that host matched.
        tree.unassigned = source.tasks.filter { task in
            guard !placed.contains(task.id) else { return false }
            let hostName = task.sessionID.flatMap { sessionsByID[$0]?.hostID }.flatMap { hostNames[$0] }
            return source.matches(task.title, task.note, task.repo, hostName)
        }
        return tree
    }

    private static func repository(directory: String, tasks: [WorkTask]) -> String {
        if let repo = tasks.lazy.compactMap(\.repo).first(where: { !$0.allSatisfy(\.isWhitespace) }) {
            return normalized(repo)
        }
        if let range = directory.range(of: "/.worktrees/") {
            return normalized(String(directory[..<range.lowerBound]))
        }
        return directory
    }

    private static func normalized(_ path: String) -> String {
        var path = path.trimmingCharacters(in: .whitespacesAndNewlines)
        while path != "/" && path.last == "/" { path.removeLast() }
        return path.isEmpty ? "~" : path
    }
}

struct TaskBoardInput: Equatable, Sendable {
    let source: WorkspaceListSource
    let hostID: String?
    let stageID: String?
    let focusIDs: [String]?

    struct Rows: Sendable {
        let input: TaskBoardInput
        var tasks: [WorkTask] = []
        var stageCounts: [String: Int] = [:]
        var siblings: [String] = []
    }

    @concurrent func rows() async -> Rows {
        var result = Rows(input: self)
        let sessions = source.sessionsByID
        let online = Set(source.hosts.lazy.filter(\.online).map(\.id))
        for task in source.tasks {
            if let hostID, task.sessionID.flatMap({ sessions[$0]?.hostID }) != hostID { continue }
            result.stageCounts[task.stageID, default: 0] += 1
            if focusIDs == nil, stageID == nil || task.stageID == stageID { result.tasks.append(task) }
        }
        // Focus mode spans hosts and stages, in the user's focus order.
        if let focusIDs {
            let tasks = Dictionary(source.tasks.lazy.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            result.tasks = focusIDs.compactMap { tasks[$0] }
        }
        var seen = Set<String>()
        for task in result.tasks {
            if let id = task.sessionID, let session = sessions[id], online.contains(session.hostID), seen.insert(id).inserted {
                result.siblings.append(id)
            }
        }
        return result
    }
}

struct FeedListInput: Equatable, Sendable {
    let source: WorkspaceListSource
    let filter: FeedFilter
    let hostID: String?
    let focusIDs: [String]

    struct Item: Identifiable, Sendable {
        var task: WorkTask?
        let session: TerminalSession?
        var id: String { task.map { "task.\($0.id)" } ?? "session.\(session?.id ?? "")" }
    }

    struct Sections: Sendable {
        let input: FeedListInput
        var hosts: [String: Host] = [:]
        var attention: [WorkTask] = []
        var waitingSessions: [TerminalSession] = []
        var active: [Item] = []
        var settled: [Item] = []
        var activeSessionIDs: [String] = []
    }

    @concurrent func sections() async -> Sections {
        var sections = Sections(input: self)
        let sessions = source.sessionsByID
        let focused = Set(focusIDs)
        var linked = Set<String>()
        var unfinished = Set<String>()
        for host in source.hosts { sections.hosts[host.id] = host }

        for task in source.tasks.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            if Task.isCancelled { return sections }
            let session = task.sessionID.flatMap { sessions[$0] }
            guard hostID == nil || session?.hostID == hostID else { continue }
            // Query and focus filtering must never resurrect a hidden linked session.
            if let id = task.sessionID {
                linked.insert(id)
                if task.completed != true { unfinished.insert(id) }
            }
            if filter == .focused && !focused.contains(task.id) { continue }
            if !source.query.isEmpty, !source.matches(task.title, task.note, task.repo, task.assistant,
                session.flatMap { sections.hosts[$0.hostID]?.name }, session?.name, session?.directory) { continue }

            let activity = AgentActivity(session?.state)
            if task.completed == true {
                if filter == .all || filter == .focused { sections.settled.append(Item(task: task, session: session)) }
            } else if task.needsAttention || activity == .waiting {
                if filter != .working { sections.attention.append(task) }
            } else if filter != .attention && (filter != .working || activity == .working) {
                sections.active.append(Item(task: task, session: session))
            }
        }
        if filter != .focused {
            for session in source.sessions {
                if Task.isCancelled { return sections }
                guard hostID == nil || session.hostID == hostID else { continue }
                let activity = AgentActivity(session.state)
                let active = activity.isActive
                if linked.contains(session.id) && (!active || unfinished.contains(session.id)) { continue }
                if !source.query.isEmpty, !source.matches(sections.hosts[session.hostID]?.name, session.name, session.directory) { continue }
                if activity == .waiting {
                    if filter != .working { sections.waitingSessions.append(session) }
                } else if filter == .all {
                    if active { sections.active.append(Item(session: session)) }
                    else { sections.settled.append(Item(session: session)) }
                } else if filter == .working && activity == .working {
                    sections.active.append(Item(session: session))
                }
            }
        }
        var seen = Set<String>()
        for item in sections.active {
            if let session = item.session, sections.hosts[session.hostID]?.online == true, seen.insert(session.id).inserted {
                sections.activeSessionIDs.append(session.id)
            }
        }
        return sections
    }
}
