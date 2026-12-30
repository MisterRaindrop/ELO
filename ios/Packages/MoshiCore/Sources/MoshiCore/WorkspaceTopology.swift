import Foundation

/// The compact drawer receives a navigation label in place of the Git worktree for cloud sessions.
public enum CloudSessionLabel: String, Sendable {
    case codex = "☁︎ Codex 云端"
    case agy = "☁︎ AGY 云端"
    case unknown = "☁︎ 云端"

    public init(provider: String) {
        switch provider {
        case "codex": self = .codex
        case "agy": self = .agy
        default: self = .unknown
        }
    }
}

/// A worktree derived for a specific host. IDs always include `hostID` so
/// identical project/worktree names on different servers never collide.
public struct DerivedWorktree: Identifiable, Hashable, Sendable {
    public let id: String
    public let hostID: String
    public let projectID: String
    public let projectName: String
    public let name: String
    public let branch: String
    public let path: String

    public init(id: String, hostID: String, projectID: String, projectName: String, name: String, branch: String, path: String) {
        self.id = id
        self.hostID = hostID
        self.projectID = projectID
        self.projectName = projectName
        self.name = name
        self.branch = branch
        self.path = path
    }
}

/// A project grouped under a single host, containing one or more worktrees.
public struct DerivedProject: Identifiable, Hashable, Sendable {
    public let id: String
    public let hostID: String
    public let name: String
    public let worktrees: [DerivedWorktree]
    public let isCloudProject: Bool

    public init(id: String, hostID: String, name: String, worktrees: [DerivedWorktree], isCloudProject: Bool = false) {
        self.id = id
        self.hostID = hostID
        self.name = name
        self.worktrees = worktrees
        self.isCloudProject = isCloudProject
    }
}

/// Status columns for the session Kanban board (shared across multi-host and single-host views).
public enum SessionBoardColumn: String, CaseIterable, Identifiable, Sendable {
    case waiting
    case running
    case failed
    case paused
    case done
    case unavailable

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .waiting: "待确认"
        case .running: "运行中"
        case .failed: "失败"
        case .paused: "可继续"
        case .done: "已完成"
        case .unavailable: "不可打开"
        }
    }
}

/// Explicit reason why a session is unlinked or cannot be opened directly.
public enum SessionLinkIssue: Equatable, Sendable {
    case missingHost
    case hostOffline
    case missingDirectory
    case unmatchedWorktree

    public var title: String {
        switch self {
        case .missingHost: "主机待确认"
        case .hostOffline: "主机离线"
        case .missingDirectory: "未上报工作目录"
        case .unmatchedWorktree: "目录未匹配到 Worktree"
        }
    }
}

/// A session enriched with its host, derived/manual project & worktree, task, and board column.
public struct ResolvedSession: Identifiable, Equatable, Sendable {
    public let session: TerminalSession
    public let host: Host?
    public let hostNumber: String
    public let project: DerivedProject?
    public let worktree: DerivedWorktree?
    public let task: WorkTask?
    public let column: SessionBoardColumn
    public let linkIssue: SessionLinkIssue?
    public let isManualLink: Bool
    public let originalDirectory: String
    public let summaryText: String
    public let isCurrent: Bool
    public let isOpenable: Bool

    public var id: String { session.id }

    public var status: SessionListStatus { .resolve(session: session, host: host, task: task) }

    public var locationLabel: String {
        let hostText = host?.name ?? "主机待确认"
        if let project, project.isCloudProject { return "\(hostText) · \(project.name)" }
        if let project, let worktree {
            return "\(hostText) · \(project.name) / \(worktree.name)"
        }
        return "\(hostText) · 未关联工作区"
    }

    public var locationLabelWithHostNumber: String {
        let hostText = host.map { "\($0.name) (#\(hostNumber))" } ?? "主机待确认"
        if let project, project.isCloudProject { return "\(hostText) · \(project.name)" }
        if let project, let worktree {
            return "\(hostText) · \(project.name) / \(worktree.name)"
        }
        return "\(hostText) · 未关联工作区"
    }
}

public enum SessionListStatus: Equatable, Sendable {
    case waiting(String), working, completed, idle, failed, connecting, ready, offline

    fileprivate static func resolve(session: TerminalSession, host: Host?, task: WorkTask?) -> Self {
        let raw = session.state?.lowercased() ?? ""
        if raw == "connecting" || ["connecting", "syncing"].contains(host?.runtimeState ?? "") { return .connecting }
        if host?.online != true || ["unavailable", "disconnected", "offline"].contains(raw) { return .offline }
        if ["failed", "error"].contains(raw) { return .failed }
        let waiting = ["waiting", "waiting_permission", "needs_you"].contains(raw) || task?.needsAttention == true
        if session.programStatusKind == "auth" && (waiting || session.programStatusState == "blocked") { return .waiting("等登录") }
        if waiting {
            switch session.attentionType {
            case "permission": return .waiting("等批准")
            case "plan": return .waiting("等确认")
            case "question": return .waiting("等回答")
            default: return .waiting(raw == "waiting_permission" ? "等批准" : "待确认")
            }
        }
        if ["working", "running"].contains(raw) { return .working }
        if ["done", "completed"].contains(raw) || task?.completed == true { return .completed }
        if raw == "ready" || session.kind == .shell || (["", "unknown"].contains(raw) && (session.agentType ?? "").isEmpty) { return .ready }
        return .idle
    }

    public var label: String {
        switch self {
        case .waiting(let label): label
        case .working: "工作中"
        case .completed: "已完成"
        case .idle: "空闲"
        case .failed: "失败"
        case .connecting: "连接中"
        case .ready: "就绪"
        case .offline: "离线"
        }
    }
}

/// Pure, deterministic projection of `WorkspaceSnapshot` + `Preferences` into
/// server-first navigation (`Host -> Project -> Worktree -> Session`).
public struct WorkspaceTopology: Sendable {
    public let hosts: [Host]
    public let hostNumbers: [String: String]
    public let projectsByHost: [String: [DerivedProject]]
    public let projectsByID: [String: DerivedProject]
    public let worktreesByID: [String: DerivedWorktree]
    public let sessions: [ResolvedSession]
    public let sessionsByID: [String: ResolvedSession]
    private let hostsByID: [String: Host]
    // Keep offsets into the sorted array, not another copy of every resolved session.
    private let byHost: [String: [Int]]
    private let byWorktree: [String: [Int]]

    private static func ranks(_ ids: [String]?) -> [String: Int] {
        Dictionary((ids ?? []).enumerated().lazy.map { ($0.element, $0.offset) }, uniquingKeysWith: { first, _ in first })
    }

    /// Use one label even if older session references only contain some project fields.
    private static func cloudProjectNames(_ snapshot: WorkspaceSnapshot) -> [String: String] {
        var metadata: [String: (name: String?, repo: String?, project: String?)] = [:]
        for record in snapshot.cloudProjects ?? [] {
            metadata[record.id] = (record.name, record.repo, record.agyProject)
        }
        for session in snapshot.sessions where session.cloudProvider != nil {
            guard let id = session.cloudProjectId else { continue }
            let existing = metadata[id]
            metadata[id] = (existing?.name ?? session.cloudProjectName, existing?.repo ?? session.cloudRepo,
                            existing?.project ?? session.cloudProject)
        }
        var names = metadata.mapValues { $0.name ?? $0.repo ?? $0.project ?? "Cloud" }
        // Name-based views must not merge two different owners' repositories named alike.
        for group in Dictionary(grouping: names, by: \.value).values where group.count > 1 {
            for (id, name) in group {
                names[id] = metadata[id]?.repo ?? "\(name) · \(id)"
            }
        }
        return names
    }

    public init(snapshot: WorkspaceSnapshot, preferences: Preferences, lastSessionID: String? = nil) {
        let hostOrderRank = Self.ranks(preferences.hostOrder)
        let orderedHosts: [Host] = if hostOrderRank.isEmpty {
            snapshot.hosts
        } else {
            snapshot.hosts.enumerated().sorted { left, right in
                let lRank = hostOrderRank[left.element.id]
                let rRank = hostOrderRank[right.element.id]
                switch (lRank, rRank) {
                case let (l?, r?): return l < r
                case (_?, nil): return true
                case (nil, _?): return false
                case (nil, nil): return left.offset < right.offset
                }
            }.map(\.element)
        }
        self.hosts = orderedHosts
        var numbers: [String: String] = [:]
        for (index, host) in orderedHosts.enumerated() {
            numbers[host.id] = String(format: "%02d", index + 1)
        }
        self.hostNumbers = numbers

        let hostsByID = Dictionary(orderedHosts.lazy.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        self.hostsByID = hostsByID
        var tasksBySessionID: [String: WorkTask] = [:]
        for task in snapshot.tasks {
            guard let id = task.sessionID else { continue }
            if let current = tasksBySessionID[id], current.updatedAt >= task.updatedAt { continue }
            tasksBySessionID[id] = task
        }
        let manualLinks = preferences.manualSessionWorktrees ?? [:]
        let recentID = lastSessionID ?? preferences.lastTerminalSessionID

        // Collect all unique worktrees per host from sessions, manual links, custom creations, and tasks.
        var worktreeMap: [String: DerivedWorktree] = [:]
        var hostBySessionID: [String: String] = [:]
        var sessionWorktreeID: [String: (worktreeID: String, manual: Bool)] = [:]
        var cloudProjectIDs = Set<String>()
        let cloudNames = Self.cloudProjectNames(snapshot)

        func registerWorktree(hostID: String, projectName: String, worktreeName: String, branch: String, path: String) -> DerivedWorktree {
            let cleanProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "工作区" : projectName
            let cleanWT = worktreeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "主工作区" : worktreeName
            let projectID = Self.makeProjectID(hostID: hostID, projectName: cleanProject)
            let wtID = Self.makeWorktreeID(hostID: hostID, projectName: cleanProject, worktreeName: cleanWT, path: path)
            if let existing = worktreeMap[wtID] { return existing }
            let wt = DerivedWorktree(id: wtID, hostID: hostID, projectID: projectID, projectName: cleanProject,
                                     name: cleanWT, branch: branch, path: path)
            worktreeMap[wtID] = wt
            return wt
        }

        for custom in preferences.customWorktrees ?? [] {
            guard hostsByID[custom.hostID] != nil else { continue }
            _ = registerWorktree(hostID: custom.hostID, projectName: custom.projectName,
                                 worktreeName: custom.worktreeName, branch: custom.branch, path: custom.path)
        }

        for session in snapshot.sessions {
            guard hostsByID[session.hostID] != nil else { continue }
            if let provider = session.cloudProvider {
                // Keep the host's cwd out of Git navigation. The two providers are labels
                // within the same project and share its session switcher.
                let name = session.cloudProjectId.flatMap { cloudNames[$0] }
                    ?? session.cloudProjectName ?? session.cloudRepo ?? session.cloudProject ?? "Cloud"
                let key = session.cloudProjectId.map { "id:\($0)" }
                    ?? "name:\((session.cloudRepo ?? name).lowercased())"
                let projectID = "\(session.hostID)::cloud::\(key)"
                let wtID = "\(projectID)::sessions::\(provider)"
                cloudProjectIDs.insert(projectID)
                if worktreeMap[wtID] == nil {
                    worktreeMap[wtID] = DerivedWorktree(
                        id: wtID, hostID: session.hostID, projectID: projectID, projectName: name,
                        name: CloudSessionLabel(provider: provider).rawValue, branch: "", path: ""
                    )
                }
                sessionWorktreeID[session.id] = (wtID, false)
                continue
            }
            hostBySessionID[session.id] = session.hostID
            if let link = manualLinks[session.id], link.hostID == session.hostID {
                let wt = registerWorktree(hostID: session.hostID, projectName: link.projectName,
                                          worktreeName: link.worktreeName, branch: link.branch, path: link.path)
                sessionWorktreeID[session.id] = (wt.id, true)
                continue
            }
            if let parsed = Self.parseDirectory(session.directory, taskRepo: tasksBySessionID[session.id]?.repo) {
                let wt = registerWorktree(hostID: session.hostID, projectName: parsed.project,
                                          worktreeName: parsed.worktree, branch: parsed.branch, path: session.directory)
                sessionWorktreeID[session.id] = (wt.id, false)
            }
        }

        // Also register repos referenced by tasks whose host is known (even if no active session yet).
        for task in snapshot.tasks {
            guard let repo = task.repo?.trimmingCharacters(in: .whitespacesAndNewlines), !repo.isEmpty else { continue }
            guard let sid = task.sessionID, let hostID = hostBySessionID[sid] else { continue }
            if let parsed = Self.parseDirectory(repo, taskRepo: repo) {
                _ = registerWorktree(hostID: hostID, projectName: parsed.project,
                                     worktreeName: parsed.worktree, branch: parsed.branch, path: repo)
            }
        }

        // Assemble projects per host cleanly, respecting persisted folder & worktree orders.
        var projectsByHost: [String: [DerivedProject]] = [:]
        var projectsByID: [String: DerivedProject] = [:]
        let folderOrders = preferences.folderOrderByHost ?? [:]
        let worktreeOrders = preferences.worktreeOrderByProject ?? [:]

        let worktreesByHost = Dictionary(grouping: worktreeMap.values, by: \.hostID)
        for host in orderedHosts {
            let grouped = Dictionary(grouping: worktreesByHost[host.id] ?? [], by: \.projectID)
            let folderRank = Self.ranks(folderOrders[host.id])
            let built: [DerivedProject] = grouped.compactMap { projectID, wts in
                guard let first = wts.first else { return nil }
                let wtRank = Self.ranks(worktreeOrders[projectID])
                let sortedWTs = wts.sorted { left, right in
                    switch (wtRank[left.id], wtRank[right.id]) {
                    case let (l?, r?): return l < r
                    case (_?, nil): return true
                    case (nil, _?): return false
                    case (nil, nil):
                        if left.name == "主工作区" && right.name != "主工作区" { return true }
                        if right.name == "主工作区" && left.name != "主工作区" { return false }
                        return Self.orderedByName(left.name, right.name, ids: (left.id, right.id))
                    }
                }
                return DerivedProject(id: projectID, hostID: host.id, name: first.projectName,
                                      worktrees: sortedWTs, isCloudProject: cloudProjectIDs.contains(projectID))
            }.sorted { left, right in
                switch (folderRank[left.id], folderRank[right.id]) {
                case let (l?, r?): return l < r
                case (_?, nil): return true
                case (nil, _?): return false
                case (nil, nil):
                    return Self.orderedByName(left.name, right.name, ids: (left.id, right.id))
                }
            }
            projectsByHost[host.id] = built
            for project in built { projectsByID[project.id] = project }
        }

        self.projectsByHost = projectsByHost
        self.projectsByID = projectsByID
        self.worktreesByID = worktreeMap

        // Resolve sessions with status columns and link issues.
        var resolved: [ResolvedSession] = []
        var resolvedByID: [String: ResolvedSession] = [:]
        resolved.reserveCapacity(snapshot.sessions.count)
        resolvedByID.reserveCapacity(snapshot.sessions.count)
        let focusedTaskIDs = Set(preferences.focusedTaskIDs)

        for session in snapshot.sessions {
            let host = hostsByID[session.hostID]
            let hostNum = host.flatMap { numbers[$0.id] } ?? "--"
            let task = tasksBySessionID[session.id]
            let binding = sessionWorktreeID[session.id]
            let wt = binding.flatMap { worktreeMap[$0.worktreeID] }
            let proj = wt.flatMap { projectsByID[$0.projectID] }
            let trimmedDir = session.directory.trimmingCharacters(in: .whitespacesAndNewlines)

            let issue: SessionLinkIssue?
            if host == nil {
                issue = .missingHost
            } else if host?.online == false {
                issue = .hostOffline
            } else if wt == nil {
                issue = trimmedDir.isEmpty || trimmedDir == "~" ? .missingDirectory : .unmatchedWorktree
            } else {
                issue = nil
            }

            let status = SessionListStatus.resolve(session: session, host: host, task: task)
            let column: SessionBoardColumn = switch status {
            case .waiting: .waiting
            case .working: .running
            case .completed: .done
            case .failed: .failed
            case .offline: .unavailable
            case .connecting: host?.online == true ? .paused : .unavailable
            case .idle, .ready: .paused
            }

            let summary: String
            if let note = task?.note.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
                summary = note
            } else if let title = task?.title.trimmingCharacters(in: .whitespacesAndNewlines),
                      !title.isEmpty, title != session.name, title != session.displayTitle {
                summary = title
            } else if let issue {
                switch issue {
                case .missingHost: summary = "缺少来源主机，等待补齐归属信息。"
                case .hostOffline: summary = "主机当前离线，上线后可续接终端。"
                case .missingDirectory: summary = "未上报工作目录，可手动选择同主机 Worktree。"
                case .unmatchedWorktree: summary = "目录 \(trimmedDir) 未匹配到 Worktree。"
                }
            } else if let proj, proj.isCloudProject {
                summary = session.cloudRepo ?? proj.name
            } else {
                summary = trimmedDir.isEmpty ? "会话就绪" : trimmedDir
            }

            let isCurrent = column == .waiting || column == .running || session.id == recentID
                || (task.map { focusedTaskIDs.contains($0.id) && $0.completed != true } ?? false)
            let isOpenable = host?.online == true && status != .offline

            let item = ResolvedSession(
                session: session,
                host: host,
                hostNumber: hostNum,
                project: proj,
                worktree: wt,
                task: task,
                column: column,
                linkIssue: issue,
                isManualLink: binding?.manual ?? false,
                originalDirectory: trimmedDir,
                summaryText: summary,
                isCurrent: isCurrent,
                isOpenable: isOpenable
            )
            resolved.append(item)
            resolvedByID[item.id] = item
        }

        let order: [SessionBoardColumn: Int] = [.waiting: 0, .running: 1, .failed: 2, .paused: 3, .done: 4, .unavailable: 5]
        resolved.sort { left, right in
            let lRank = order[left.column] ?? 9
            let rRank = order[right.column] ?? 9
            if lRank != rRank { return lRank < rRank }
            return left.session.name.localizedCaseInsensitiveCompare(right.session.name) == .orderedAscending
        }

        self.sessions = resolved
        self.sessionsByID = resolvedByID
        var hostIndex: [String: [Int]] = [:]
        var worktreeIndex: [String: [Int]] = [:]
        for (index, item) in resolved.enumerated() {
            hostIndex[item.session.hostID, default: []].append(index)
            if let id = item.worktree?.id { worktreeIndex[id, default: []].append(index) }
        }
        byHost = hostIndex
        byWorktree = worktreeIndex
    }

    private static func orderedByName(_ left: String, _ right: String, ids: (String, String)) -> Bool {
        let order = left.localizedCaseInsensitiveCompare(right)
        return order == .orderedSame ? ids.0 < ids.1 : order == .orderedAscending
    }

    public func hostNumber(for hostID: String) -> String {
        hostNumbers[hostID] ?? "--"
    }

    public func projects(for hostID: String) -> [DerivedProject] {
        projectsByHost[hostID] ?? []
    }

    public func sessions(for hostID: String) -> [ResolvedSession] {
        byHost[hostID]?.map { sessions[$0] } ?? []
    }

    public func sessions(inWorktree worktreeID: String, hostID: String) -> [ResolvedSession] {
        guard worktreesByID[worktreeID]?.hostID == hostID else { return [] }
        return byWorktree[worktreeID]?.map { sessions[$0] } ?? []
    }

    public func sessions(inProject project: DerivedProject) -> [ResolvedSession] {
        project.worktrees.flatMap { byWorktree[$0.id] ?? [] }.sorted().map { sessions[$0] }
    }

    public func siblings(for sessionID: String) -> [ResolvedSession] {
        guard let item = sessionsByID[sessionID], let wt = item.worktree else {
            return sessionsByID[sessionID].map { [$0] } ?? []
        }
        if let project = item.project, project.isCloudProject { return sessions(inProject: project) }
        return sessions(inWorktree: wt.id, hostID: item.session.hostID)
    }

    public func resolvedSessions(hostIDs: Set<String>?, query: String = "") -> [ResolvedSession] {
        let tokens = Self.searchTokens(query)
        if tokens.isEmpty, hostIDs == nil { return sessions }
        if let hostIDs, hostIDs.count == 1, let id = hostIDs.first, tokens.isEmpty {
            return hostsByID[id] == nil ? [] : sessions(for: id)
        }
        return sessions.filter { item in
            if let hostIDs, item.host.map({ hostIDs.contains($0.id) }) != true { return false }
            guard !tokens.isEmpty else { return true }
            return Self.matches(tokens, fields: [
                item.session.name,
                item.session.title,
                item.host?.name ?? "主机待确认",
                item.hostNumber,
                item.project?.name,
                item.session.cloudRepo,
                item.session.cloudProvider,
                item.session.cloudProject,
                item.worktree?.name,
                item.worktree?.branch,
                item.originalDirectory,
                item.worktree?.path,
                item.summaryText,
                item.task?.title,
                item.worktree == nil ? "未关联工作区" : nil
            ])
        }
    }

    public func waitingCount(hostIDs: Set<String>?) -> Int {
        guard let hostIDs else { return sessions.count { $0.column == .waiting } }
        return hostIDs.reduce(0) { $0 + waitingCount(for: $1) }
    }

    public func waitingCount(for hostID: String) -> Int {
        byHost[hostID]?.count { sessions[$0].column == .waiting } ?? 0
    }

    public func activeCount(for hostID: String) -> Int {
        byHost[hostID]?.count { sessions[$0].isCurrent } ?? 0
    }

    public func primarySummary(for hostID: String) -> String {
        guard let host = hostsByID[hostID] else { return "主机待确认" }
        guard host.online else { return "离线 · 等待重新连接" }
        let hostSessions = (byHost[hostID] ?? []).lazy.map { sessions[$0] }
        if let featured = hostSessions.first(where: { $0.column == .waiting })
            ?? hostSessions.first(where: { $0.column == .running })
            ?? hostSessions.first(where: { $0.isCurrent }) {
            return "在线 · \(featured.session.displayTitle)"
        }
        if let done = hostSessions.first(where: { $0.column == .done }) {
            return "在线 · \(done.session.displayTitle)已完成"
        }
        return "在线"
    }

    public func resumeCandidate(hostIDs: Set<String>?, lastSessionID: String?) -> ResolvedSession? {
        guard let lastSessionID, let item = sessionsByID[lastSessionID], item.isOpenable else { return nil }
        if let hostIDs, let host = item.host, !hostIDs.contains(host.id) { return nil }
        return item
    }

    public func unlinkedSessions() -> [ResolvedSession] {
        sessions.filter { $0.linkIssue != nil }
    }

    public static func matches(_ query: String, fields: [String?]) -> Bool {
        matches(searchTokens(query), fields: fields)
    }

    private static func searchTokens(_ query: String) -> [Substring] {
        query.lowercased().split(whereSeparator: \.isWhitespace)
    }

    private static func matches(_ tokens: [Substring], fields: [String?]) -> Bool {
        guard !tokens.isEmpty else { return true }
        let haystack = fields.compactMap { $0 }.joined(separator: " ").lowercased()
        return tokens.allSatisfy { haystack.contains($0) }
    }

    public static func makeProjectID(hostID: String, projectName: String) -> String {
        "\(hostID)::project::\(projectName.lowercased())"
    }

    public static func makeWorktreeID(hostID: String, projectName: String, worktreeName: String, path: String) -> String {
        let normalizedPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = normalizedPath.isEmpty ? "\(projectName)/\(worktreeName)" : normalizedPath
        return "\(hostID)::wt::\(key)"
    }

    private struct ParsedDirectory {
        let project: String
        let worktree: String
        let branch: String
    }

    /// Parses common worktree & repo directory layouts into `(project, worktree, branch)`.
    /// Unmatched scratch/tmp/empty directories return `nil` so they surface cleanly as unlinked.
    private static func parseDirectory(_ rawDirectory: String, taskRepo: String?) -> ParsedDirectory? {
        let dir = rawDirectory.trimmingCharacters(in: .whitespacesAndNewlines)
        let repoHint = taskRepo?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if dir.isEmpty || dir == "~" || dir == "/" { return nil }

        let parts = dir.split(separator: "/").map(String.init)
        if parts.contains(where: { ["tmp", "scratch", "var"].contains($0.lowercased()) }) && repoHint.isEmpty {
            return nil
        }

        // Pattern 1: .../worktrees/<project>/<worktree> OR .../.moshi/worktrees/<project>-<hash>
        if let wtIdx = parts.firstIndex(where: { $0.lowercased() == "worktrees" }), wtIdx + 1 < parts.count {
            let after = parts[(wtIdx + 1)...]
            if after.count >= 2 {
                let project = parts[wtIdx + 1]
                let wt = parts[wtIdx + 2]
                return ParsedDirectory(project: project, worktree: wt, branch: wt == "main" ? "main" : "feat/\(wt)")
            } else if let single = after.first {
                // e.g. moshi-ios-44b41a26 -> project: moshi-ios, worktree: 44b41a26
                if let lastDash = single.lastIndex(of: "-"),
                   single[single.index(after: lastDash)...].count >= 6 {
                    let project = String(single[..<lastDash])
                    let wt = String(single[single.index(after: lastDash)...])
                    return ParsedDirectory(project: project, worktree: wt, branch: "moshi/\(wt)")
                }
                return ParsedDirectory(project: single, worktree: single, branch: single)
            }
        }

        // Pattern 2: /work/<project>/<worktree>
        if let workIdx = parts.firstIndex(where: { $0.lowercased() == "work" }), workIdx + 2 < parts.count {
            let project = parts[workIdx + 1]
            let wt = parts[workIdx + 2]
            let displayWT = wt == "main" ? "主工作区" : wt
            return ParsedDirectory(project: project, worktree: displayWT, branch: wt == "main" ? "main" : "feat/\(wt)")
        }

        // Pattern 3: standard repo directory (e.g. ~/code/moshi-ios or task.repo)
        let candidate = !repoHint.isEmpty ? repoHint : dir
        let last = (candidate as NSString).lastPathComponent
        guard !last.isEmpty, last != "~", last != "/" else { return nil }
        return ParsedDirectory(project: last, worktree: "主工作区", branch: "main")
    }
}
