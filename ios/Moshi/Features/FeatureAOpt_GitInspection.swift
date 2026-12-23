import Foundation
import MoshiCore

// Decode commits once. The inspect response can contain large additional
// fields which the Git screen does not need to keep as a second JSON tree.
struct GitInspectPayload: Decodable, Sendable {
    let repositoryPath: String?
    let directory: String?
    let branch: String?
    let detached: Bool?
    let headHash: String?
    let hasMoreCommits: Bool?
    let branches: [String]?
    let changes: [JSONValue]?
    let commits: [GitGraphCommit]?
}

struct GitInspection: Sendable {
    struct GraphRow: Identifiable, Sendable {
        var id: String { commit?.hash ?? "working-tree" }
        let commit: GitGraphCommit?
        let lane: Int
        let colorIndex: Int
        let segments: [GitGraphLayout.Segment]
    }

    private(set) var payload: GitInspectPayload?
    private(set) var commits: [GitGraphCommit] = []
    private(set) var offset = 0
    private(set) var head: String?
    private(set) var rows: [GraphRow] = []
    private(set) var laneCount = 1
    private(set) var remoteRefs: Set<String> = []
    private(set) var staged: [JSONValue] = []
    private(set) var unstaged: [JSONValue] = []
    private(set) var untracked: [JSONValue] = []

    @concurrent static func prepare(_ page: GitInspectPayload, appending previous: Self?, filtered: Bool) async throws -> Self {
        var result = Self()
        result.payload = page
        let next = page.commits ?? []
        // The server's cursor counts records, including overlapping pages.
        result.offset = (previous?.offset ?? 0) + next.count
        result.commits = previous?.commits ?? []
        var seen = Set(result.commits.lazy.map(\.hash))
        for commit in next where seen.insert(commit.hash).inserted { result.commits.append(commit) }

        let prefix = "refs/remotes/"
        for ref in page.branches ?? [] where ref.hasPrefix(prefix) {
            result.remoteRefs.insert(String(ref.dropFirst(prefix.count)))
        }
        for file in page.changes ?? [] {
            let index = file["indexStatus"].string ?? " "
            let working = file["worktreeStatus"].string ?? " "
            if index == "?" { result.untracked.append(file) }
            if index != " " && index != "?" && index != "!" { result.staged.append(file) }
            if working != " " && working != "?" && working != "!" { result.unstaged.append(file) }
        }
        try Task.checkCancellation()
        result.head = GitGraphLayout.resolveHeadHash(page.headHash, commits: result.commits)
        let graph = GitGraphLayout.buildGraphRows(result.commits, filtered: filtered, headHash: result.head,
                                                   showUncommittedRow: page.changes?.isEmpty == false)
        result.rows.reserveCapacity(graph.count)
        for row in graph {
            try Task.checkCancellation()
            result.laneCount = max(result.laneCount, row.laneCount)
            result.rows.append(GraphRow(commit: row.commit, lane: row.lane, colorIndex: row.colorIndex, segments: row.segments))
        }
        return result
    }

    @concurrent static func message(from content: String?) async -> String {
        guard let content, let boundary = content.range(of: "\n\n") else { return "" }
        var result = ""
        for line in content[boundary.upperBound...].split(separator: "\n", omittingEmptySubsequences: false) {
            if !result.isEmpty { result += "\n" }
            result += line.hasPrefix("    ") ? line.dropFirst(4) : line
        }
        return result.trimmingCharacters(in: .newlines)
    }
}
