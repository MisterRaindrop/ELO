import Foundation
import MoshiCore

struct TrackerSearchIndex: Sendable {
    struct Filter: Equatable {
        let index: UUID?
        let query: String
    }

    let id = UUID()
    let sourceLabel: String?
    let items: [TrackerItem]
    private let serverQuery: String
    private let fields: [[String]]

    @concurrent static func prepare(_ response: TrackerItemsResponse, serverQuery: String) async -> Self {
        var fields: [[String]] = []
        var items: [TrackerItem] = []
        var seen = Set<String>()
        for item in response.items where seen.insert(item.id).inserted {
            var values = [item.title.lowercased(), item.identifier.lowercased()]
            if let author = item.author { values.append(author.lowercased()) }
            if let branch = item.branch { values.append(branch.lowercased()) }
            for label in item.labels { values.append(label.lowercased()) }
            items.append(item)
            fields.append(values)
        }
        return Self(sourceLabel: response.sourceLabel, items: items, serverQuery: serverQuery, fields: fields)
    }

    func needsFilter(_ query: String) -> Bool {
        !query.isEmpty && query != serverQuery
    }

    @concurrent func matching(_ query: String) async -> [TrackerItem] {
        guard needsFilter(query) else { return items }
        let needle = query.lowercased()
        var matches: [TrackerItem] = []
        for index in items.indices {
            if Task.isCancelled { return [] }
            if fields[index].contains(where: { $0.contains(needle) }) { matches.append(items[index]) }
        }
        return matches
    }
}

struct TrackerRepoOption: Identifiable, Hashable, Sendable {
    struct Source: Equatable {
        let host: String
        let projects: [DerivedProject]
    }

    let id: String
    let title: String
    let subtitle: String
    let path: String

    @concurrent static func prepare(_ projects: [DerivedProject]) async -> [Self] {
        var seenPaths: Set<String> = []
        var options: [TrackerRepoOption] = []
        for project in projects {
            for worktree in project.worktrees {
                let cleanPath = worktree.path.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !cleanPath.isEmpty, seenPaths.insert(cleanPath).inserted else { continue }
                let title = project.name == worktree.name ? project.name : "\(project.name) / \(worktree.name)"
                let branchText = worktree.branch.isEmpty ? cleanPath : "\(worktree.branch) · \((cleanPath as NSString).lastPathComponent)"
                options.append(TrackerRepoOption(id: worktree.id, title: title, subtitle: branchText, path: cleanPath))
            }
        }
        return options
    }
}
