import Foundation
import MoshiCore
import XCTest
@testable import Moshi

@MainActor final class W07FeatureAOptTests: XCTestCase {
    private func commit(_ hash: String, parents: [String] = [], head: Bool = false) -> GitGraphCommit {
        GitGraphCommit(hash: hash, shortHash: hash, parentHashes: parents, authorName: "A",
                       authoredAt: "", refs: head ? ["HEAD -> main"] : [], subject: hash)
    }

    private func page(_ commits: [GitGraphCommit], changes: [JSONValue] = []) -> GitInspectPayload {
        GitInspectPayload(repositoryPath: "/repo", directory: "/repo", branch: "main", detached: false, headHash: nil,
                          hasMoreCommits: false, branches: ["refs/heads/main", "refs/remotes/origin/main"],
                          changes: changes, commits: commits)
    }

    func testInspectionDeduplicatesPagesWithoutLosingWireOffset() async throws {
        let tip = commit("tip", parents: ["left", "right"], head: true)
        let left = commit("left", parents: ["base"])
        let right = commit("right", parents: ["base"])
        let first = try await GitInspection.prepare(page([tip, left, left]), appending: nil, filtered: true)
        XCTAssertEqual(first.rows.map(\.id), ["tip", "left"])
        XCTAssertEqual(first.laneCount, 1)
        let next = try await GitInspection.prepare(page([left, right, commit("base")]), appending: first, filtered: true)
        XCTAssertEqual(next.offset, 6)
        XCTAssertEqual(next.head, "tip")
        XCTAssertEqual(next.laneCount, 2)
        XCTAssertEqual(next.remoteRefs, ["origin/main"])
        XCTAssertEqual(next.rows.map(\.id), ["tip", "left", "right", "base"])
        let expected = GitGraphLayout.buildGraphRows(next.commits, filtered: true, headHash: "tip")
        XCTAssertEqual(next.rows.map(\.segments), expected.map(\.segments))
        XCTAssertEqual(first.offset, 3)
    }

    func testInspectionClassifiesBothSidesAndDoesNotCountIgnoredFiles() async throws {
        let mixed: JSONValue = ["indexStatus": "A", "worktreeStatus": "M"]
        let untracked: JSONValue = ["indexStatus": "?", "worktreeStatus": "?"]
        let changes: [JSONValue] = [mixed, untracked, ["indexStatus": "!", "worktreeStatus": "!"], [:]]
        let value = try await GitInspection.prepare(page([commit("a", head: true)], changes: changes),
                                                    appending: nil, filtered: false)
        XCTAssertEqual(value.staged, [mixed])
        XCTAssertEqual(value.unstaged, [mixed])
        XCTAssertEqual(value.untracked, [untracked])
        XCTAssertEqual(value.rows.first?.id, "working-tree")
        XCTAssertEqual(value.rows.first?.segments.first?.dashed, true)
        let empty = try JSONDecoder().decode(GitInspectPayload.self, from: Data(#"{"directory":"/tmp"}"#.utf8))
        let outside = try await GitInspection.prepare(empty, appending: nil, filtered: false)
        XCTAssertTrue(outside.rows.isEmpty)
        XCTAssertNil(outside.payload?.repositoryPath)
    }

    func testCommitMessagePreservesBlankLinesAndExtraIndentation() async {
        let parsed = await GitInspection.message(from: "meta\n\n    Title\n\n      code\nend\n")
        XCTAssertEqual(parsed, "Title\n\n  code\nend")
        let empty = await GitInspection.message(from: "meta only")
        XCTAssertEqual(empty, "")
    }

    func testKnowledgeSearchRejectsStaleSuccessAndFailureAfterScopeChange() throws {
        var state = KnowledgeSearchState()
        state.schedule(query: "abc", drafts: false, scope: "A", immediate: false)
        let delayed = try XCTUnwrap(state.request)
        state.schedule(query: "abc", drafts: false, scope: "A", immediate: true)
        let submitted = try XCTUnwrap(state.request)
        XCTAssertNotEqual(submitted, delayed)
        state.schedule(query: "abc", drafts: false, scope: "A", immediate: false)
        XCTAssertEqual(state.request, submitted)
        state.schedule(query: "abc", drafts: true, scope: "B", immediate: true)
        let current = try XCTUnwrap(state.request)
        state.complete(delayed, entries: [])
        state.fail(submitted, error: MacError.disconnected)
        XCTAssertNil(state.error)
        XCTAssertTrue(state.isSearching)
        let entry = MobileKnowledgeEntry(id: "draft:1", title: "T", summary: "summary")
        state.complete(current, entries: [entry])
        XCTAssertTrue(state.hasSearched)
        XCTAssertEqual(state.results, [entry])
        state.removeDraft("1")
        XCTAssertTrue(state.results.isEmpty)
        state.schedule(query: "", drafts: true, scope: "B", immediate: false)
        XCTAssertFalse(state.hasSearched)
        XCTAssertFalse(state.isSearching)
    }

    func testKnowledgeEntrySummaryFallbackAndBody() async {
        let summary = await KnowledgeEntryContent.prepare(.init(id: "s", title: "", summary: " hello ", body: " \n"))
        XCTAssertEqual(summary.markdownBody, "hello")
        XCTAssertFalse(summary.showsSeparateSummary)
        let body = await KnowledgeEntryContent.prepare(.init(id: "b", title: "", summary: "hello", body: " body \n"))
        XCTAssertTrue(body.showsSeparateSummary)
        XCTAssertEqual(body.markdownBody, "body")
    }

    func testPRWatchMembershipSortingAndIncrementalChanges() async {
        func watch(_ id: String, _ host: String, _ number: Int, _ enabled: Bool = true) -> MobilePrWatchRecord {
            MobilePrWatchRecord(id: id, hostId: host, repositoryPath: " /work/repo/// ", prNumber: number, branch: "", enabled: enabled)
        }
        let values = [watch("other", "mac2", 3), watch("mine", "mac", 1), watch("legacy", "", 2), watch("off", "mac", 4, false)]
        var list = await PRWatchList.prepare(values, host: " mac ", path: "/work/repo")
        XCTAssertEqual(list.current.map(\.id), ["legacy", "mine", "off"])
        XCTAssertEqual(list.others.map(\.id), ["other"])
        XCTAssertEqual(list.activeCount, 2)
        list.upsert(watch("off", "mac", 4), host: "mac", path: "/work/repo")
        list.upsert(watch("mine", "mac2", 1), host: "mac", path: "/work/repo")
        list.remove(id: "legacy")
        XCTAssertEqual(list.current.map(\.id), ["off"])
        XCTAssertEqual(list.activeCount, 1)
        XCTAssertEqual(list.others.map(\.id), ["other", "mine"])
        XCTAssertEqual(PRWatchList.normalizePath(" /// "), "/")
        XCTAssertEqual(PRWatchList.normalizePath(" "), "")
        XCTAssertEqual(PrBabysitAndDistillSheet.parsePositiveInt(" #42 "), 42)
        XCTAssertNil(PrBabysitAndDistillSheet.parsePositiveInt("0"))
    }

    func testTrackerSearchPreservesServerMatchesAndDeduplicatesRows() async {
        let item = TrackerItem(id: "a", provider: .gitlab, kind: .mr, identifier: "!3", title: "Fix", author: "Alice",
                               labels: ["DataBase"], branch: "main/DEV")
        let second = TrackerItem(id: "b", provider: .gitlab, kind: .issue, identifier: "#4", title: "标签")
        let index = await TrackerSearchIndex.prepare(.init(provider: .gitlab, items: [item, item, second]), serverQuery: "server")
        for query in ["fix", "!3", "ALICE", "database", "dev"] {
            let matches = await index.matching(query)
            XCTAssertEqual(matches, [item])
        }
        let all = await index.matching("server")
        let none = await index.matching("absent")
        XCTAssertEqual(all, [item, second])
        XCTAssertTrue(none.isEmpty)
        XCTAssertTrue(TrackerPresentation.isOpenState(" In_Progress "))
        XCTAssertFalse(TrackerPresentation.isOpenState("closed"))
        XCTAssertEqual(TrackerPresentation.formattedAuthor("@A"), "@A")
        XCTAssertNil(TrackerPresentation.formattedAuthor(" "))
    }

    func testTrackerRepoOptionsDeduplicateTrimmedPathsAndSkipEmptyPaths() async {
        func tree(_ path: String) -> DerivedWorktree {
            .init(id: path, hostID: "mac", projectID: "a", projectName: "test", name: "tree", branch: "main", path: path)
        }
        let project = DerivedProject(id: "a", hostID: "mac", name: "test", worktrees: [tree(" /a "), tree("/a"), tree("")])
        let options = await TrackerRepoOption.prepare([project])
        XCTAssertEqual(options.map(\.path), ["/a"])
        XCTAssertEqual(options.first?.title, "test / tree")
        XCTAssertEqual(options.first?.subtitle, "main · a")
    }

    func testPluginCatalogCountsSortingAndConcurrentUpdates() async {
        func plugin(_ id: String, _ state: String, worker: Bool = true, enabled: Bool = true) -> MobilePluginStatus {
            .init(id: id, name: id, enabled: enabled, hasWorker: worker, workerState: state)
        }
        var catalog = await PluginCatalog.prepare([plugin("z", "RUNNING"), plugin("a", "failed"), plugin("x", "restarting"),
                                                   plugin("d", "unknown", enabled: false), plugin("s", "running", worker: false)])
        XCTAssertEqual(catalog.workers.map(\.id), ["a", "x", "z", "d"])
        XCTAssertEqual(catalog.standalone.map(\.id), ["s"])
        XCTAssertEqual(catalog.runningWorkerCount, 1)
        XCTAssertEqual(catalog.enabledCount, 4)
        XCTAssertEqual(catalog.erroredWorkerCount, 1)
        XCTAssertEqual(catalog.startingWorkerCount, 1)
        XCTAssertEqual(catalog.stoppedWorkerCount, 1)
        catalog.replace(.init(plugin("a", "running")))
        catalog.replace(.init(plugin("z", "failed", worker: false)))
        XCTAssertEqual(catalog.count, 5)
        XCTAssertEqual(catalog.runningWorkerCount, 1)
        XCTAssertEqual(catalog.erroredWorkerCount, 0)
        XCTAssertEqual(catalog.standalone.map(\.id), ["s", "z"])
    }

    func testWorkerErrorRedactionAndBoundedPreview() {
        let raw = "\u{1b}[31mError:\u{1b}[0m  /Users/test/repo\n at node\nnode:err\n/home/u/example\nignored"
        XCTAssertEqual(PluginCatalog.sanitizeWorkerError(raw), "Error: ~/repo · ~/example")
        XCTAssertEqual(PluginCatalog.sanitizeWorkerError("at line\nat next"), "at line")
        XCTAssertNil(PluginCatalog.sanitizeWorkerError(" \u{0}\r\n"))
        XCTAssertEqual(PluginCatalog.sanitizeWorkerError(String(repeating: "字", count: 221))?.count, 220)
    }

    private func cleanup(_ rows: [[String: Any]]) async throws -> CleanupInventory {
        let values = rows.enumerated().map { index, fields -> [String: Any] in
            let defaults: [String: Any] = [
                "id": "id\(index)", "hostId": "h", "hostName": "Host", "repoName": "", "repoPath": "/root/project",
                "path": "/repo/\(index)", "branch": "branch", "safeToDelete": true, "isMain": false, "isOrphan": false,
                "activeSessionCount": 0, "dirtyCount": 0, "unpushedCount": 0, "sizeBytes": 10,
            ]
            return defaults.merging(fields) { _, supplied in supplied }
        }
        let data = try JSONSerialization.data(withJSONObject: ["scannedAt": "now", "worktrees": values])
        return try await CleanupInventory.prepare(JSONDecoder().decode(MobileWorktreeCleanupScan.self, from: data))
    }

    func testCleanupExcludesLockedWorktreesAndRetainsForceRequirement() async throws {
        let model = try await cleanup([[:], ["isMain": true], ["activeSessionCount": 1], ["blocked": true, "isOrphan": true],
                                       ["isOrphan": true, "safeToDelete": false], ["dirtyCount": 1], ["unpushedCount": 2]])
        XCTAssertEqual(model.all.count, 7)
        XCTAssertEqual(model.all.reclaimableBytes, 40)
        XCTAssertEqual(model.all.groups.first?.totalBytes, 70)
        XCTAssertEqual(model.safeIDs, ["id0"])
        XCTAssertEqual(model.orphan.count, 2)
        XCTAssertEqual(model.orphan.reclaimableBytes, 10)
        XCTAssertEqual(model.safe.groups.first?.items.first?.repo, "project")
        let selected = model.selection(["id4", "id3", "id1", "id0", "id5", "id2", "id6", "missing"])
        XCTAssertEqual(selected.items.map(\.id), ["id0", "id4", "id5", "id6"])
        XCTAssertEqual(selected.risky.map(\.id), ["id4", "id5", "id6"])
        XCTAssertEqual(selected.bytes, 40)
    }

    func testCleanupBatchAndRescanPreserveOnlySelectableItems() async throws {
        let many = try await cleanup(Array(repeating: [:], count: 70))
        let selection = many.addingSafe(to: ["id66"])
        XCTAssertEqual(selection.ids.count, 50)
        XCTAssertTrue(selection.ids.contains("id66"))
        XCTAssertTrue(selection.allSafeSelected)
        let rescanned = try await cleanup([["blocked": true], [:]])
        XCTAssertEqual(rescanned.selection(selection.ids).ids, ["id1"])
    }

    func testDirectorySearchCombinesHostTokensAndWorktreeFields() async throws {
        let snapshot = PreviewData.workspace()
        var preferences = Preferences()
        preferences.customWorktrees = [.init(hostID: "mac", projectName: "Demo", worktreeName: "Build", branch: "Fix-AB", path: "/src/demo")]
        let index = try await DirectoryIndex.prepare(.init(connection: UUID(), hostID: nil, snapshot: snapshot, preferences: preferences))
        let result = try await index.matching("MacBook  #01  FIX-ab  /src")
        XCTAssertEqual(result.map(\.id), ["mac"])
        XCTAssertEqual(result.first?.projects.map(\.name), ["Demo"])
        let full = try await index.matching("  ")
        XCTAssertEqual(full.count, snapshot.hosts.count)
        let missing = try await index.matching("no-such-host")
        XCTAssertTrue(missing.isEmpty)
        let scoped = try await DirectoryIndex.prepare(.init(connection: UUID(), hostID: "aurora", snapshot: snapshot, preferences: preferences))
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: preferences)
        let counts = await DirectoryWorktreeCounts.prepare(topology.sessions, host: "aurora")
        XCTAssertEqual(scoped.sections.map(\.id), ["aurora"])
        XCTAssertEqual(scoped.sections.first?.projects.reduce(0) { $0 + $1.activeCount }, counts.values.reduce(0) { $0 + $1.active })
    }

    func testBadgeLayoutWrapsAccordingToProposalAndRowHeight() {
        let layout = FeatureBadgeLayout(horizontalSpacing: 2, verticalSpacing: 3)
        var frames: [CGRect] = []
        let size = layout.layout([CGSize(width: 5, height: 4), CGSize(width: 4, height: 6), CGSize(width: 6, height: 1)], width: 11) {
            _, frame in frames.append(frame)
        }
        XCTAssertEqual(size, CGSize(width: 11, height: 10))
        XCTAssertEqual(frames.last?.origin, CGPoint(x: 0, y: 9))
        XCTAssertEqual(layout.layout([], width: 100) { _, _ in }, .zero)
    }

    func testPRContextUsesLastFiveCommentsAndOptionalLocation() {
        let comments = (1...6).map { n in
            RemotePRComment(id: String(n), author: "A", body: "body\(n)", path: n == 6 ? nil : "a", line: n, createdAt: "", kind: "review")
        }
        let context = RemotePRComment.threadContext(comments)
        XCTAssertEqual(context.count, 5)
        XCTAssertEqual(context.first?["body"], "a:2\nbody2")
        XCTAssertEqual(context.last?["body"], "body6")
    }

    func testReviewCancellationPreservesQueueAndDoesNotCreateDraft() async {
        let bridge = DiffReviewBridge()
        bridge.addAnnotation(filePath: "a", startLine: 3, endLine: 4, snippetLines: ["one", "two"], comment: "test")
        let task = Task { try await bridge.sendToActiveSession(store: WorkspaceStore()) }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Cancelled review should not be sent")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertNil(bridge.fallbackDraft)
        XCTAssertEqual(bridge.annotations.count, 1)
    }
}
