import Foundation
import MoshiCore
import XCTest
@testable import Moshi

final class DiffReviewBridgeTests: XCTestCase {
    @MainActor func testBindsSessionAndAddsRemovesAndClearsAnnotations() throws {
        let bridge = DiffReviewBridge()
        bridge.bindSession(id: "session-1", hostID: "mac", directory: "/work/moshi")
        XCTAssertEqual(bridge.activeSessionID, "session-1")
        XCTAssertEqual(bridge.activeHostID, "mac")
        XCTAssertEqual(bridge.activeRepository, "/work/moshi")

        bridge.addAnnotation(filePath: "main.swift", startLine: 4, endLine: 4, snippetLines: ["+new()"], comment: "  Add a test. \n")
        bridge.addAnnotation(filePath: "Tests.swift", startLine: 8, endLine: 10, snippetLines: [], comment: "Cover the error case.")
        bridge.addAnnotation(filePath: "Tests.swift", startLine: 12, endLine: 12, snippetLines: [], comment: " \n")

        XCTAssertEqual(bridge.annotations.count, 2)
        let first = try XCTUnwrap(bridge.annotations.first)
        XCTAssertEqual(first.filePath, "main.swift")
        XCTAssertEqual(first.startLine, 4)
        XCTAssertEqual(first.endLine, 4)
        XCTAssertEqual(first.snippetLines, ["+new()"])
        XCTAssertEqual(first.comment, "Add a test.")

        bridge.removeAnnotation(id: first.id)
        XCTAssertEqual(bridge.annotations.map(\.filePath), ["Tests.swift"])
        bridge.clear()
        XCTAssertTrue(bridge.annotations.isEmpty)
        XCTAssertEqual(bridge.formattedPrompt(), "")
    }

    @MainActor func testBindSessionIsolatesAnnotationsAcrossRepositories() {
        let bridge = DiffReviewBridge()
        bridge.bindSession(id: "s1", hostID: "mac", directory: "/work/repo-a")
        bridge.addAnnotation(filePath: "A.swift", startLine: 1, endLine: 1, snippetLines: [], comment: "Fix A")
        XCTAssertEqual(bridge.annotations.map(\.filePath), ["A.swift"])

        bridge.bindSession(id: "s2", hostID: "linux", directory: "/work/repo-b")
        XCTAssertTrue(bridge.annotations.isEmpty)
        bridge.addAnnotation(filePath: "B.swift", startLine: 2, endLine: 2, snippetLines: [], comment: "Fix B")
        XCTAssertEqual(bridge.annotations.map(\.filePath), ["B.swift"])

        bridge.bindSession(id: "s1", hostID: "mac", directory: "/work/repo-a")
        XCTAssertEqual(bridge.annotations.map(\.filePath), ["A.swift"])
    }

    @MainActor func testFormatsRepositoryLocationsCommentsAndSnippetsInOrder() {
        let bridge = DiffReviewBridge()
        bridge.bindSession(id: "session-1", hostID: "mac", directory: "/work/moshi")
        bridge.addAnnotation(filePath: "Sources/main.swift", startLine: 4, endLine: 6,
                             snippetLines: ["-old()", "+new()"], comment: "Preserve the timeout.\nCover retrying, too.")
        bridge.addAnnotation(filePath: "Tests.swift", startLine: 10, endLine: 10, snippetLines: [], comment: "Add a test.")

        XCTAssertEqual(bridge.formattedPrompt(), """
        Please address the following diff review comments.

        Repository: /work/moshi

        ### Sources/main.swift:4-6

        Preserve the timeout.
        Cover retrying, too.

            -old()
            +new()

        ### Tests.swift:10

        Add a test.
        """)
        XCTAssertTrue(bridge.formattedPrompt(repository: "/other/repo").contains("Repository: /other/repo"))
    }

    @MainActor func testUnboundSendCopiesPromptToFallbackDraft() async throws {
        let bridge = DiffReviewBridge()
        bridge.bindSession(id: nil, hostID: "mac", directory: "/work/moshi")
        bridge.addAnnotation(filePath: "main.swift", startLine: 2, endLine: 2, snippetLines: [], comment: "Check the return value.")

        let prompt = try await bridge.sendToActiveSession(store: WorkspaceStore())

        XCTAssertEqual(prompt, bridge.formattedPrompt())
        XCTAssertEqual(bridge.fallbackDraft, prompt)
        XCTAssertEqual(bridge.annotations.count, 1)
        bridge.bindSession(id: nil, hostID: "mac", directory: "/work/other")
        XCTAssertNil(bridge.fallbackDraft)
        XCTAssertTrue(bridge.annotations.isEmpty)
        bridge.bindSession(id: nil, hostID: "mac", directory: "/work/moshi")
        XCTAssertEqual(bridge.fallbackDraft, prompt)
        XCTAssertEqual(bridge.annotations.count, 1)
        bridge.clear()
        XCTAssertNil(bridge.fallbackDraft)
    }

    func testDecodesCurrentAndRemoteBranches() throws {
        let data = Data(#"""
        {
          "current": "main",
          "branches": [
            { "name": "main", "isRemote": false, "isCurrent": true },
            { "name": "origin/feature", "isRemote": true, "isCurrent": false }
          ]
        }
        """#.utf8)
        let result = try JSONDecoder().decode(RemoteGitBranchesResult.self, from: data)
        XCTAssertEqual(result.current, "main")
        XCTAssertEqual(result.branches.map(\.id), ["main", "origin/feature"])
        XCTAssertEqual(result.branches.map(\.isCurrent), [true, false])
        XCTAssertEqual(result.branches.map(\.isRemote), [false, true])
    }

    func testDecodesPullRequestWithEitherAuthorShape() throws {
        let stringAuthor = try pullRequest(authorJSON: #""octocat""#)
        let objectAuthor = try pullRequest(authorJSON: #"{"login":"octocat","name":"Octo Cat"}"#)
        XCTAssertEqual(stringAuthor, objectAuthor)
        XCTAssertEqual(objectAuthor.author, "octocat")
        XCTAssertEqual(objectAuthor.id, 42)
        XCTAssertEqual(objectAuthor.title, "Fix timeout")
        XCTAssertEqual(objectAuthor.state, "OPEN")
        XCTAssertTrue(objectAuthor.isDraft)
        XCTAssertEqual(objectAuthor.url?.absoluteString, "https://github.com/example/repo/pull/42")
        XCTAssertEqual(objectAuthor.headRefName, "fix/timeout")
        XCTAssertEqual(objectAuthor.baseRefName, "main")
        XCTAssertEqual(objectAuthor.updatedAt, "2026-12-10T03:00:00Z")
        XCTAssertEqual(objectAuthor.additions, 8)
        XCTAssertEqual(objectAuthor.deletions, 3)
    }

    func testDecodesPullRequestWithUnavailableAuthorAndURL() throws {
        let ghost = try pullRequest(authorJSON: "null", urlJSON: "null")
        XCTAssertEqual(ghost.author, "")
        XCTAssertNil(ghost.url)
        let missingLogin = try pullRequest(authorJSON: #"{"login":42}"#, urlJSON: "false")
        XCTAssertEqual(missingLogin.author, "")
        XCTAssertNil(missingLogin.url)
    }

    func testDecodesFileSearchHitWithAbsolutePathIdentity() throws {
        let data = Data(#"{"path":"/work/moshi/Sources/main.swift","relativePath":"Sources/main.swift","name":"main.swift"}"#.utf8)
        let hit = try JSONDecoder().decode(RemoteFileSearchHit.self, from: data)
        XCTAssertEqual(hit.id, "/work/moshi/Sources/main.swift")
        XCTAssertEqual(hit.path, hit.id)
        XCTAssertEqual(hit.relativePath, "Sources/main.swift")
        XCTAssertEqual(hit.name, "main.swift")
    }

    private func pullRequest(
        authorJSON: String, urlJSON: String = #""https://github.com/example/repo/pull/42""#
    ) throws -> RemotePullRequestSummary {
        let data = Data("""
        {
          "number": 42,
          "title": "Fix timeout",
          "state": "OPEN",
          "isDraft": true,
          "url": \(urlJSON),
          "headRefName": "fix/timeout",
          "baseRefName": "main",
          "author": \(authorJSON),
          "updatedAt": "2026-12-10T03:00:00Z",
          "additions": 8,
          "deletions": 3
        }
        """.utf8)
        return try JSONDecoder().decode(RemotePullRequestSummary.self, from: data)
    }
}
