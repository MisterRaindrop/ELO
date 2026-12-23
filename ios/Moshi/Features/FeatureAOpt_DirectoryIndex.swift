import Foundation
import MoshiCore

struct DirectoryIndex: Sendable {
    struct Source: Equatable, Sendable {
        let connection: UUID
        let hostID: String?
        let snapshot: WorkspaceSnapshot
        let preferences: Preferences
    }

    struct Filter: Equatable {
        let revision: UUID?
        let query: String
    }

    struct Project: Identifiable, Sendable {
        let id: String
        let name: String
        let worktreeCount: Int
        let activeCount: Int
        let fields: String
    }

    struct HostSection: Identifiable, Sendable {
        var id: String { host.id }
        let host: Host
        let number: String
        let fields: String
        var projects: [Project]
    }

    let revision = UUID()
    let sections: [HostSection]

    @concurrent static func prepare(_ source: Source) async throws -> Self {
        let topology = WorkspaceTopology(snapshot: source.snapshot, preferences: source.preferences)
        var counts: [String: Int] = [:]
        for session in topology.sessions where session.isCurrent {
            if let id = session.project?.id { counts[id, default: 0] += 1 }
        }
        var sections: [HostSection] = []
        for host in topology.hosts where source.hostID == nil || source.hostID == host.id {
            let number = topology.hostNumber(for: host.id)
            let fields = "\(host.name) #\(number) \(host.address)".lowercased()
            var projects: [Project] = []
            for project in topology.projects(for: host.id) {
                try Task.checkCancellation()
                var text = project.name
                for tree in project.worktrees {
                    text += " \(tree.name) \(tree.branch) \(tree.path)"
                }
                projects.append(.init(id: project.id, name: project.name, worktreeCount: project.worktrees.count,
                                      activeCount: counts[project.id, default: 0], fields: text.lowercased()))
            }
            sections.append(.init(host: host, number: number, fields: fields, projects: projects))
        }
        return Self(sections: sections)
    }

    // A token may match either the host or any worktree of the project.
    // Only search tokens not already satisfied by the host.
    @concurrent func matching(_ query: String) async throws -> [HostSection] {
        let tokens = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard !tokens.isEmpty else { return sections }
        var matches: [HostSection] = []
        for var section in sections {
            let remaining = tokens.filter { !section.fields.contains($0) }
            if !remaining.isEmpty {
                section.projects = try section.projects.filter { project in
                    try Task.checkCancellation()
                    return remaining.allSatisfy { project.fields.contains($0) }
                }
                if section.projects.isEmpty { continue }
            }
            matches.append(section)
        }
        return matches
    }
}

struct DirectoryWorktreeCounts: Sendable {
    var active = 0
    var waiting = 0

    @concurrent static func prepare(_ sessions: [ResolvedSession], host: String) async -> [String: Self] {
        var counts: [String: Self] = [:]
        for session in sessions where session.session.hostID == host {
            guard let id = session.worktree?.id else { continue }
            if session.isCurrent { counts[id, default: .init()].active += 1 }
            if session.column == .waiting { counts[id, default: .init()].waiting += 1 }
        }
        return counts
    }
}
