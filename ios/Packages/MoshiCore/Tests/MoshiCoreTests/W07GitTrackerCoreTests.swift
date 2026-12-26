import Foundation
import Testing
@testable import MoshiCore

struct W07GitTrackerCoreTests {
    @Test func plainUnifiedPatchesRespectBoundariesAndExhaustedRanges() throws {
        let patch = [
            "--- old", "+++ new", "@@ -1 +2 @@", "--- deletion", "+++ addition",
            "", "--- not a boundary", "extra", "--- next", "+++ next",
            "@@ -0,0 +3,1 @@ title", " ignored", "+汉字", "+extra", "--- trailing",
        ].joined(separator: "\r\n") + "\r\n"
        let parsed = GitDiffParser.parse(patch)
        try #require(parsed.files.count == 2)
        #expect(parsed.files[0].headers == ["--- old", "+++ new"])
        #expect(parsed.files[1].headers == ["--- next", "+++ next"])
        let first = try #require(parsed.files[0].hunks.first)
        #expect(first.lines.map(\.kind) == [.deletion, .addition, .annotation, .annotation, .annotation])
        #expect(first.lines[2].text == "")
        let second = try #require(parsed.files[1].hunks.first)
        #expect(second.lines.map(\.newNumber) == [nil, 3, nil, nil])
        #expect(second.lines[1].text == "+汉字")
        #expect(parsed.deletions == 1 && parsed.additions == 2)
        #expect(GitDiffParser.parse("\n\r\nlast\r").files.first?.headers == ["", "", "last\r"])
    }

    @Test func invalidHeadersStayVerbatimAndLineNumbersSaturate() throws {
        let overflow = "\(Int.max)0"
        let invalid = ["@unrelated", "@@ - +2 @@", "@@ -2,x +0 @@", "@@ -1 +2, @@",
                       "@@ -1 -2 @@", "@@ -1 +1@", "@@ -1 +\(overflow) @@",
                       "@@ -1,\(overflow) +0 @@", "@@ -\(overflow) +2 @@", "@@ -1 +2,\(overflow) @@"]
        let patch = invalid + ["@@ -\(Int.max),3 +\(Int.max),3 @@", " both", "-a", "+b", " end", "@@ malformed"]
        let file = try #require(GitDiffParser.parse(patch.joined(separator: "\n")).files.first)
        #expect(file.headers == invalid)
        let hunk = try #require(file.hunks.first)
        #expect(hunk.lines.map(\.oldNumber) == [Int.max, Int.max, nil, Int.max, nil])
        #expect(hunk.lines.map(\.newNumber) == [Int.max, nil, Int.max, Int.max, nil])
        #expect(hunk.lines.last?.kind == .annotation)
    }

    private func commit(_ hash: String, _ parents: [String] = [], refs: [String] = []) -> GitGraphCommit {
        GitGraphCommit(hash: hash, shortHash: hash, parentHashes: parents, authorName: "", authoredAt: "", refs: refs, subject: hash)
    }

    @Test func workingLaneAndLiveLaneConvergeAtHead() throws {
        let history = [commit("topic", ["head"]), commit("head", ["root"], refs: ["HEAD"]), commit("root")]
        #expect(GitGraphLayout.resolveHeadHash(nil, commits: history) == "head")
        let rows = GitGraphLayout.buildGraphRows(history, headHash: "head", showUncommittedRow: true)
        #expect(rows.map(\.id) == ["working-tree", "topic", "head", "root"])
        #expect(rows.map(\.laneCount) == [1, 2, 2, 1])
        #expect(rows[2].incomingLanes == [0, 1])
        #expect(rows[2].segments.map(\.dashed) == [true, false, false])
        #expect(rows[2].colorIndex == rows[1].colorIndex)
        #expect(rows[2].commit?.id == history[1].id)
        #expect(GitGraphLayout.buildGraphRows(history, headHash: "absent", showUncommittedRow: true).first?.segments.isEmpty == true)
    }

    @Test func multipleParentsKeepOrderingWhenLanesAreInsertedAndRemoved() {
        let commits = [commit("tip", ["a", "b", "c"]), commit("b", ["d", "e", "a", "e"]),
                       commit("a", ["root"]), commit("d", ["root"]), commit("root", ["base"])]
        let rows = GitGraphLayout.buildGraphRows(commits)
        #expect(rows[1].after.map(\.hash) == ["a", "d", "e", "c"])
        #expect(rows[1].outgoingEdges.map(\.lane) == [1, 2, 0, 2])
        #expect(rows[1].segments.filter { $0.position == .through }.map(\.to) == [0, 3])
        #expect(rows[4].incomingLanes == [0, 1])
        #expect(rows[4].segments.map(\.to) == [0, 0, 1, 2, 0])
        #expect(GitGraphLayout.buildGraphRows(commits, filtered: true)[1].after.map(\.hash) == ["a", "d"])
    }

    private func review(_ lines: [String]) -> DiffLineAnnotation {
        .init(filePath: "a\nb", startLine: 1, endLine: 2, snippetLines: lines, comment: "完整意见")
    }

    @Test func promptKeepsEmptyLinesAndChoosesShorterFenceAfterSanitizing() {
        let prompt = DiffReviewPromptBuilder.buildPrompt(repository: " a\u{2028}b ", annotations: [
            review(["\t`````", "  ~~~~", "a\nb"]), review([""]), review(["", "end"]),
        ])
        #expect(prompt.contains("仓库：a b\n\n### a b:L1-L2"))
        #expect(prompt.contains("~~~~~diff\n\t`````\n  ~~~~\na b\n~~~~~"))
        #expect(prompt.contains("```diff\n\n```"))
        #expect(prompt.contains("```diff\n\nend\n```"))
        #expect(!prompt.contains("已截断"))
    }

    @Test func promptHonorsExactBudgetAndPartialScalarAcrossReviews() {
        let exact = String(repeating: "中", count: 800)
        let last = String(repeating: "a", count: 2_399)
        let prompt = DiffReviewPromptBuilder.buildPrompt(annotations:
            Array(repeating: review([exact]), count: 4) + [review([last, "b"]), review(["🙂"]), review(["Z"])])
        #expect(prompt.contains("\n\(last)\n```\n\n（diff 片段已截断）"))
        #expect(prompt.contains("（diff 片段已省略）"))
        #expect(!prompt.contains("�"))
        #expect(prompt.contains("\nZ\n```"))
        #expect(prompt.components(separatedBy: "完整意见").count == 8)
    }

    @MainActor @Test func pendingLaunchRetriesExactlyOnceWithTheSameRequest() async throws {
        let workspace: JSONValue = ["hosts": [], "stages": [], "tasks": [], "sessions": [], "bots": [], "messages": []]
        let initial: JSONValue = ["workspace": workspace, "name": "Mac", "version": "test", "protocol": 1,
                                  "capabilities": ["mobile:tracker-items", "mobile:issue-thread-launch"]]
        let receipt: JSONValue = ["workspace": workspace, "result": [
            "hostId": "h", "sessionId": "s", "directory": "/", "worktreeCreated": false, "prompt": "review",
        ]]
        let encoder = JSONEncoder()
        let pending = scriptedHTTPResponse(status: 409, body: Data(#"{"code":"operation_pending"}"#.utf8))
        let connection = try TestPinnedConnection(.scripted([
            scriptedHTTPResponse(body: encoder.encode(initial)), pending, scriptedHTTPResponse(body: encoder.encode(receipt)),
        ]))
        let store = WorkspaceStore()
        try await store.connect(to: scriptedMacClient(using: connection), persistence: MemoryPersistence())
        await store.refreshRemote()
        let item = TrackerItem(id: "1", provider: .jira, kind: .issue, identifier: "A-1", title: "T", branch: "",
                               comments: [.init(body: "first"), .init(author: "B", body: "second")])
        let result = try await store.launchTrackerThread(hostID: "h", repoPath: "/", item: item, agent: "")
        #expect(result.sessionId == "s")
        let requests = try connection.sent.dropFirst().map { data in
            let end = try #require(data.range(of: Data("\r\n\r\n".utf8)))
            return try JSONDecoder().decode(JSONValue.self, from: data[end.upperBound...])
        }
        try #require(requests.count == 2)
        #expect(requests.first == requests.last)
        #expect(requests[0]["requestId"].string?.isEmpty == false)
        #expect(requests[0]["input"]["branch"] == .null)
        #expect(requests[0]["input"]["agentType"] == .null)
        #expect(requests[0]["input"]["comments"] == [["body": "first"], ["author": "B", "body": "second"]])
    }

    @MainActor @Test func trackerSourceInitializersAndInvalidPayload() throws {
        let status = TrackerSourceStatus(provider: .gitlab, label: "GL", configured: false, detail: "dev", reason: "offline")
        let sources = TrackerSourcesResponse(detectedProvider: .gitlab, sources: [status])
        let data = try JSONEncoder().encode(sources)
        #expect(try JSONDecoder().decode(TrackerSourcesResponse.self, from: data) == sources)
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(TrackerItem.self, from: Data(#"{"id":"x","provider":"unknown"}"#.utf8))
        }
    }

    @MainActor private final class MemoryPersistence: WorkspacePersistence {
        func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
        func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
    }
}
