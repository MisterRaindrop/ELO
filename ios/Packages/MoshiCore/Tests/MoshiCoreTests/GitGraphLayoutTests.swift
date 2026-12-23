import Testing
@testable import MoshiCore

struct GitGraphLayoutTests {
    @Test func linearHistoryAndRefFallback() throws {
        let commits = [commit("c", ["b"], refs: ["HEAD -> main", "tag: v1"]), commit("b", ["a"]), commit("a")]
        #expect(GitGraphLayout.resolveHeadHash(nil, commits: commits) == "c")
        #expect(GitGraphLayout.resolveHeadHash("b", commits: commits) == "b")
        #expect(GitGraphLayout.resolveHeadHash(nil, commits: [commit("a", refs: ["origin/main"])]) == nil)

        let rows = GitGraphLayout.buildGraphRows(commits)
        #expect(rows.map(\.lane) == [0, 0, 0])
        #expect(rows.map(\.colorIndex) == [0, 0, 0])
        #expect(rows[0].incomingLanes.isEmpty)
        #expect(rows[1].segments.map(\.position) == [.incoming, .outgoing])
        #expect(rows[2].after.isEmpty)
    }

    @Test func mergeConsumesBothEdgesAtTheirCommonParent() {
        let commits = [commit("merge", ["left", "right"]), commit("right", ["base"]),
                       commit("left", ["base"]), commit("base")]
        let rows = GitGraphLayout.buildGraphRows(commits)
        #expect(rows[0].outgoingEdges.map(\.lane) == [0, 1])
        #expect(rows[0].outgoingEdges.map(\.colorIndex) == [0, 1])
        #expect(rows[1].lane == 1)
        #expect(rows[2].after.map(\.hash) == ["base", "base"])
        #expect(rows[3].incomingLanes == [0, 1])
        #expect(rows[3].after.isEmpty)
        #expect(rows[3].segments.map(\.to) == [0, 0])
    }

    @Test func reusesALiveMergeParentAndKeepsOffPageParentsOnlyForUnfilteredGraph() {
        let commits = [commit("topic", ["base"]), commit("merge", ["main", "base"]), commit("main", ["older"])]
        let full = GitGraphLayout.buildGraphRows(commits)
        #expect(full[1].outgoingEdges.map(\.lane) == [1, 0])
        #expect(full.last?.after.map(\.hash) == ["base", "older"])
        let filtered = GitGraphLayout.buildGraphRows(commits, filtered: true)
        #expect(filtered[0].outgoingEdges.isEmpty)
        #expect(filtered[1].outgoingEdges.count == 1)
        #expect(filtered.last?.after.isEmpty == true)
    }

    @Test func syntheticWorkingEdgeFollowsHeadThroughAnUnrelatedBranch() {
        let commits = [commit("topic", ["base"]), commit("head", ["base"]), commit("base")]
        let rows = GitGraphLayout.buildGraphRows(commits, headHash: "head", showUncommittedRow: true)
        #expect(rows[0].commit == nil)
        #expect(rows[0].segments.first?.dashed == true)
        #expect(rows[1].segments.contains { $0.position == .through && $0.dashed })
        #expect(rows[2].segments.contains { $0.position == .incoming && $0.dashed })
        #expect(rows[2].segments.contains { $0.position == .outgoing && !$0.dashed })

        let unborn = GitGraphLayout.buildGraphRows([], showUncommittedRow: true)
        #expect(unborn.count == 1)
        #expect(unborn[0].segments.isEmpty)
    }

    private func commit(_ id: String, _ parents: [String] = [], refs: [String] = []) -> GitGraphCommit {
        .init(hash: id, shortHash: id, parentHashes: parents, authorName: "Fixture",
              authoredAt: "2026-10-01T10:00:00Z", refs: refs, subject: id)
    }
}
