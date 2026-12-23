import Foundation
import MoshiCore
import XCTest
@testable import Moshi

final class RemoteWorkspaceToolsTests: XCTestCase {
    func testWorktreesDecodeMainDetachedAndBareEntries() throws {
        let worktrees = try RemoteWorkspaceToolsClient.parseWorktrees([
            "worktrees": [
                ["path": "/work/repo", "branch": "main", "head": "abc123", "isBare": false, "isMain": true],
                ["path": "/work/detached", "branch": nil, "head": "def456", "isBare": false, "isMain": false],
                ["path": "/work/bare.git", "head": "", "isBare": true, "isMain": false]
            ]
        ])

        XCTAssertEqual(worktrees, [
            RemoteWorktreeItem(path: "/work/repo", branch: "main", head: "abc123", isBare: false, isMain: true),
            RemoteWorktreeItem(path: "/work/detached", branch: nil, head: "def456", isBare: false, isMain: false),
            RemoteWorktreeItem(path: "/work/bare.git", branch: nil, head: "", isBare: true, isMain: false)
        ])
        XCTAssertEqual(worktrees.map(\.id), ["/work/repo", "/work/detached", "/work/bare.git"])
    }

    func testIssuesDecodeNormalizedGitHubMetadata() throws {
        let issues = try RemoteWorkspaceToolsClient.parseIssues([
            "issues": [[
                "number": 42, "title": "Fix connection retries", "body": "Steps\n1. Open the project.", "state": "OPEN",
                "url": "https://github.com/example/repo/issues/42", "author": "octocat",
                "labels": ["bug", "iOS"], "updatedAt": "2026-12-10T03:00:00Z"
            ], [
                "number": 41, "title": "Add tests", "body": "", "state": "CLOSED",
                "url": "https://github.com/example/repo/issues/41", "author": "reviewer",
                "labels": ["tests"], "updatedAt": "2026-12-09T03:00:00Z"
            ], [
                "number": 40, "title": "Old report", "body": "", "state": "CLOSED",
                "url": "https://github.com/example/repo/issues/40", "author": "",
                "labels": [], "updatedAt": "2026-12-08T03:00:00Z"
            ]]
        ])

        XCTAssertEqual(issues.map(\.id), [42, 41, 40])
        XCTAssertEqual(issues[0], RemoteGitHubIssue(
            number: 42, title: "Fix connection retries", body: "Steps\n1. Open the project.", state: "OPEN",
            url: "https://github.com/example/repo/issues/42", author: "octocat", labels: ["bug", "iOS"],
            updatedAt: "2026-12-10T03:00:00Z"
        ))
        XCTAssertEqual(issues[1].author, "reviewer")
        XCTAssertEqual(issues[1].labels, ["tests"])
        XCTAssertEqual(issues[2].author, "")
        XCTAssertEqual(issues[2].labels, [])
    }

    func testPRCommentsDecodeInlineAndConversationComments() throws {
        let comments = try RemoteWorkspaceToolsClient.parsePRComments([
            "number": 8, "title": "Reconnect sooner", "url": "https://github.com/example/repo/pull/8",
            "comments": [[
                "id": "PRR_123", "author": "reviewer", "body": "Keep the retry.", "path": "Sources/Client.swift",
                "line": 17, "createdAt": "2026-12-10T03:00:00Z", "kind": "review"
            ], [
                "id": "IC_2", "author": "octocat", "body": "Please add a test.",
                "path": nil, "line": nil, "createdAt": "2026-12-10T03:01:00Z", "kind": "comment"
            ], [
                "id": "IC_3", "author": "", "body": "Earlier comment.",
                "createdAt": "2026-12-10T03:02:00Z", "kind": "comment"
            ]]
        ])

        XCTAssertEqual(comments[0], RemotePRComment(
            id: "PRR_123", author: "reviewer", body: "Keep the retry.", path: "Sources/Client.swift", line: 17,
            createdAt: "2026-12-10T03:00:00Z", kind: "review"
        ))
        XCTAssertEqual(comments[1], RemotePRComment(
            id: "IC_2", author: "octocat", body: "Please add a test.", path: nil, line: nil,
            createdAt: "2026-12-10T03:01:00Z", kind: "comment"
        ))
        XCTAssertEqual(comments[2], RemotePRComment(
            id: "IC_3", author: "", body: "Earlier comment.", path: nil, line: nil,
            createdAt: "2026-12-10T03:02:00Z", kind: "comment"
        ))
    }

    func testMCPServersDecodeCommandAndURLTransports() throws {
        let servers = try RemoteWorkspaceToolsClient.parseMCPServers([
            "servers": [[
                "id": "code", "name": "code", "source": "project", "transport": "stdio",
                "commandOrUrl": "node server.js", "enabled": true
            ], [
                "id": "docs", "name": "docs", "source": "codex", "transport": "http",
                "commandOrUrl": "https://example.com/mcp", "enabled": false
            ]]
        ])

        XCTAssertEqual(servers, [
            RemoteMCPServer(id: "code", name: "code", source: "project", transport: "stdio",
                            commandOrUrl: "node server.js", enabled: true),
            RemoteMCPServer(id: "docs", name: "docs", source: "codex", transport: "http",
                            commandOrUrl: "https://example.com/mcp", enabled: false)
        ])
    }

    func testPreviewPortsDecodeAllFieldsAndUsePortIdentity() throws {
        let ports = try RemoteWorkspaceToolsClient.parsePreviewPorts([
            "ports": [["port": 5173, "process": "node", "pid": 314, "url": "http://localhost:5173", "label": "Vite"]]
        ])

        XCTAssertEqual(ports, [RemotePreviewPort(port: 5173, process: "node", pid: 314, url: "http://localhost:5173", label: "Vite")])
        XCTAssertEqual(ports.map(\.id), [5173])
    }

    func testHubDiagnosticsDecodeVersionsUptimeCapabilitiesAndFractionalTimestamp() throws {
        let diagnostics = try RemoteWorkspaceToolsClient.parseHubDiagnostics([
            "hubVersion": "0.15.0", "uptimeSeconds": 120, "nodeVersion": "v22.14.0", "platform": "darwin",
            "capabilities": ["mobile:diagnostics", "remote-git:worktrees"], "timestamp": .number(1_797_000_000_000.25)
        ])

        XCTAssertEqual(diagnostics, RemoteHubDiagnostics(
            hubVersion: "0.15.0", uptimeSeconds: 120, nodeVersion: "v22.14.0", platform: "darwin",
            capabilities: ["mobile:diagnostics", "remote-git:worktrees"], timestamp: 1_797_000_000_000.25
        ))
    }

    func testListParsersAcceptEmptyListsAndRejectMissingOrWrongContainers() throws {
        XCTAssertEqual(try RemoteWorkspaceToolsClient.parseWorktrees(["worktrees": []]), [])
        XCTAssertEqual(try RemoteWorkspaceToolsClient.parseIssues(["issues": []]), [])
        XCTAssertEqual(try RemoteWorkspaceToolsClient.parsePRComments(["comments": []]), [])
        XCTAssertEqual(try RemoteWorkspaceToolsClient.parseMCPServers(["servers": []]), [])
        XCTAssertEqual(try RemoteWorkspaceToolsClient.parsePreviewPorts(["ports": []]), [])

        assertInvalid(try RemoteWorkspaceToolsClient.parseWorktrees([:]))
        assertInvalid(try RemoteWorkspaceToolsClient.parseIssues(["issues": nil]))
        assertInvalid(try RemoteWorkspaceToolsClient.parsePRComments(["comments": true]))
        assertInvalid(try RemoteWorkspaceToolsClient.parseMCPServers(["servers": [:]]))
        assertInvalid(try RemoteWorkspaceToolsClient.parsePreviewPorts(["ports": "[]"]))
        assertInvalid(try RemoteWorkspaceToolsClient.parseHubDiagnostics([]))
    }

    func testParsersRejectMalformedFieldsWithInvalidResponse() {
        assertInvalid(try RemoteWorkspaceToolsClient.parseWorktrees(["worktrees": [[
            "path": "/work/repo", "branch": "main", "head": 42, "isBare": false, "isMain": true
        ]]]))
        assertInvalid(try RemoteWorkspaceToolsClient.parseIssues(["issues": [[
            "number": "42", "title": "Wrong number type", "body": "", "state": "OPEN", "url": "",
            "author": "octocat", "labels": [], "updatedAt": ""
        ]]]))
        assertInvalid(try RemoteWorkspaceToolsClient.parsePRComments(["comments": [[
            "id": "IC_2", "author": "reviewer", "body": "", "path": "foo.swift", "line": .number(0.5),
            "createdAt": "", "kind": "review"
        ]]]))
        assertInvalid(try RemoteWorkspaceToolsClient.parseMCPServers(["servers": [[
            "id": "project:docs", "name": "docs", "source": "project", "transport": "stdio",
            "commandOrUrl": "node server.js", "enabled": "false"
        ]]]))
        assertInvalid(try RemoteWorkspaceToolsClient.parsePreviewPorts(["ports": [[
            "port": 65536, "process": "node", "pid": 314, "url": "", "label": "Vite"
        ]]]))
        assertInvalid(try RemoteWorkspaceToolsClient.parseHubDiagnostics([
            "hubVersion": "0.15.0", "uptimeSeconds": -1, "nodeVersion": "v22.14.0", "platform": "darwin",
            "capabilities": [], "timestamp": 100
        ]))
    }

    func testPreviewURLMapsThePairedHostAndDropsOtherURLComponents() throws {
        let endpoint = try XCTUnwrap(URL(string: "https://name:password@mac.example.ts.net:8443/pair?token=secret#fragment"))
        let url = try XCTUnwrap(RemoteWorkspaceToolsClient.buildPreviewURL(port: 5173, baseURL: endpoint))
        XCTAssertEqual(url.absoluteString, "http://mac.example.ts.net:5173")

        let ipv4 = URL(string: "https://100.64.1.2:8443")
        XCTAssertEqual(RemoteWorkspaceToolsClient.buildPreviewURL(port: 3000, baseURL: ipv4)?.absoluteString,
                       "http://100.64.1.2:3000")

        let ipv6 = URL(string: "https://[fd7a:115c:a1e0::1]:8443")
        XCTAssertEqual(RemoteWorkspaceToolsClient.buildPreviewURL(port: 3000, baseURL: ipv6)?.absoluteString,
                       "http://[fd7a:115c:a1e0::1]:3000")
    }

    func testPreviewURLFallsBackForMissingOrLoopbackHostAndRejectsInvalidPorts() {
        let localEndpoints = [nil, "/relative", "https://LOCALHOST./", "https://test.localhost/", "https://127.6.7.8/",
                              "https://127.1/", "https://[::1]/", "https://[::ffff:127.0.0.1]/"]
        for endpoint in localEndpoints {
            let baseURL = endpoint.flatMap { URL(string: $0) }
            XCTAssertEqual(RemoteWorkspaceToolsClient.buildPreviewURL(port: 65535, baseURL: baseURL)?.absoluteString,
                           "http://127.0.0.1:65535", "Endpoint: \(endpoint ?? "nil")")
        }
        for port in [Int.min, -1, 0, 65536, Int.max] {
            XCTAssertNil(RemoteWorkspaceToolsClient.buildPreviewURL(port: port, baseURL: nil))
        }
    }

    func testIssueDispatchPromptIncludesNumberTitleLinkAuthorAndMultilineBody() {
        let issue = RemoteGitHubIssue(number: 42, title: "Fix reconnection", body: "Reproduce:\n- Disconnect\n- Reconnect",
                                      state: "OPEN", url: "https://github.com/example/repo/issues/42", author: "octocat",
                                      labels: ["bug"], updatedAt: "")

        XCTAssertEqual(RemoteWorkspaceToolsClient.buildIssueDispatchPrompt(issue: issue), """
        Please investigate and address GitHub issue #42: Fix reconnection
        https://github.com/example/repo/issues/42

        Issue description by @octocat:
        Reproduce:
        - Disconnect
        - Reconnect
        """)
    }

    func testPRCommentDispatchPromptSupportsLineFileAndConversationLocations() {
        let comment = RemotePRComment(id: "IC_2", author: "reviewer", body: "Please add a retry.\nCover the timeout, too.",
                                      path: "Sources/Client.swift", line: 17, createdAt: "", kind: "review")
        XCTAssertEqual(RemoteWorkspaceToolsClient.buildPRCommentDispatchPrompt(prNumber: 8, comment: comment), """
        Please address this comment on pull request #8.
        Location: Sources/Client.swift:17

        Comment by @reviewer:
        Please add a retry.
        Cover the timeout, too.
        """)

        let fileComment = RemotePRComment(id: "IC_3", author: "reviewer", body: "Cover both functions.",
                                          path: "Sources/Client.swift", line: nil, createdAt: "", kind: "review")
        XCTAssertTrue(RemoteWorkspaceToolsClient.buildPRCommentDispatchPrompt(prNumber: 8, comment: fileComment)
            .contains("Location: Sources/Client.swift\n"))

        let conversation = RemotePRComment(id: "IC_4", author: "reviewer", body: "Please add tests.",
                                           path: nil, line: nil, createdAt: "", kind: "issue")
        XCTAssertEqual(RemoteWorkspaceToolsClient.buildPRCommentDispatchPrompt(prNumber: 8, comment: conversation), """
        Please address this comment on pull request #8.

        Comment by @reviewer:
        Please add tests.
        """)
    }

    @MainActor func testDiagnosticsRunnerFinishesAnUnpairedRunWithoutNetwork() async {
        let runner = ConnectionDiagnosticsRunner()
        XCTAssertEqual(runner.checks.map(\.status), [.pending, .pending, .pending, .pending])
        XCTAssertNil(runner.lastRunAt)

        await runner.run(store: WorkspaceStore())

        XCTAssertEqual(runner.checks.map(\.status), [.failed, .warning, .warning, .warning])
        XCTAssertEqual(runner.checks.map(\.id), ["connection", "snapshot", "hub", "capabilities"])
        XCTAssertTrue(runner.checks.allSatisfy { $0.latencyMs == nil })
        XCTAssertFalse(runner.isRunning)
        XCTAssertNil(runner.hubDiagnostics)
        XCTAssertNotNil(runner.lastRunAt)
    }

    @MainActor func testRedactedReportKeepsAppEventsAndSuppressesUntrustedLogText() async {
        let runner = ConnectionDiagnosticsRunner()
        await runner.run(store: WorkspaceStore())
        var log = ConnectionLog()
        log.record("失败：\(ConnectionDiagnosis.explain(URLError(.timedOut)).cause)", at: Date(timeIntervalSince1970: 5))
        log.record("已恢复连接", at: Date(timeIntervalSince1970: 7))
        let report = runner.formattedRedactedReport(connectionLogLines: log.lines + [
            "00:00:08 Authorization: Bearer pairing-secret",
            "00:00:09 https://user:private-password@mac.private.ts.net/v1/command?token=query-secret",
            "00:00:10 {\"apiKey\":\"json-secret\",\"relayAccessToken\":\"relay-secret\"}",
            "00:00:11 已恢复连接\n-----BEGIN " + "PRIVATE KEY-----\nkey-material",
            "opaque-secret 已恢复连接",
            "unlabelled-secret"
        ])

        XCTAssertTrue(report.hasPrefix("Moshi 连接诊断（已脱敏）\n检查时间："))
        XCTAssertTrue(report.contains("本地连接状态：失败"))
        XCTAssertTrue(report.contains("链路延迟与快照刷新：注意"))
        XCTAssertTrue(report.contains("Hub 诊断接口：注意"))
        XCTAssertTrue(report.contains("Wave 1–3 扩展能力矩阵：注意"))
        XCTAssertTrue(report.contains("近期连接事件\n" + log.lines.joined(separator: "\n")))
        XCTAssertTrue(report.contains("已隐藏 6 条事件。"))
        for sensitive in ["pairing-secret", "private-password", "mac.private.ts.net", "query-secret", "json-secret",
                          "relay-secret", "PRIVATE KEY", "key-material", "opaque-secret", "unlabelled-secret"] {
            XCTAssertFalse(report.contains(sensitive))
        }
        XCTAssertFalse(runner.formattedRedactedReport(connectionLogLines: []).contains("近期连接事件"))
    }

    private func assertInvalid<T>(
        _ value: @autoclosure () throws -> T, file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertThrowsError(try value(), file: file, line: line) { error in
            XCTAssertEqual(error as? MacError, .invalidResponse, file: file, line: line)
        }
    }
}
