import Foundation
import Synchronization
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class WaveBClientsTests: XCTestCase {
    func testCapabilitiesRequireTheirExactCommandNames() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let fixture = try await WaveBCommandFixture.connect(capabilities: [], directory: directory)
        let store = fixture.store
        let search = "mobile:global-search"
        let summary = "mobile:thread-summary"
        let handoff = "mobile:session-handoff"
        let issueLaunch = "mobile:issue-thread-launch"
        let scripts = "mobile:project-scripts"
        let commands = [search, summary, handoff, issueLaunch, scripts]
        let lookalikes = commands.map { "\($0)-v2" }

        for capabilities in [lookalikes] + commands.map({ [$0] }) {
            await store.refreshRemote(using: {
                MacSnapshotResponse(workspace: store.snapshot, name: "Fixture", version: "test", protocol: 1,
                                    capabilities: capabilities)
            })
            XCTAssertEqual(GlobalSearchClient.isSupported(store), capabilities.contains(search))
            XCTAssertEqual(SessionHandoffClient.supportsSummary(store), capabilities.contains(summary))
            XCTAssertEqual(SessionHandoffClient.supportsHandoff(store), capabilities.contains(handoff))
            XCTAssertEqual(SessionHandoffClient.supportsIssueLaunch(store), capabilities.contains(issueLaunch))
            XCTAssertEqual(ProjectScriptsClient.isSupported(store), capabilities.contains(scripts))
        }
        XCTAssertTrue(fixture.server.commands.isEmpty)
    }

    func testGlobalSearchSendsDefaultAndExplicitLimitsAndDecodesHits() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "mobile:global-search"
        let query = "  搜索 notes  "
        let hit: JSONValue = [
            "id": "message:m-1", "kind": "message", "title": "Notes", "subtitle": "Mac · /repo",
            "snippet": "匹配的消息", "sessionId": "s-1", "messageId": "m-1", "hostId": "mac",
            "directory": "/repo", "agentType": "codex", "updatedAt": "2026-12-12T08:00:00Z", "score": .number(81.5),
        ]
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: [["query": "搜索 notes", "hits": [hit]], ["query": "missing", "hits": []]]],
            directory: directory
        )

        let found = try await GlobalSearchClient.search(store: fixture.store, query: query)
        let empty = try await GlobalSearchClient.search(store: fixture.store, query: "missing", limit: 7)

        XCTAssertEqual(found.query, "搜索 notes")
        XCTAssertEqual(found.hits, [GlobalSearchHit(
            id: "message:m-1", kind: "message", title: "Notes", subtitle: "Mac · /repo", snippet: "匹配的消息",
            sessionId: "s-1", messageId: "m-1", hostId: "mac", directory: "/repo", agentType: "codex",
            updatedAt: "2026-12-12T08:00:00Z", score: 81.5
        )])
        XCTAssertEqual(empty.query, "missing")
        XCTAssertTrue(empty.hits.isEmpty)
        XCTAssertEqual(fixture.server.commands, [
            .init(name: command, input: ["query": .string(query), "limit": 25]),
            .init(name: command, input: ["query": "missing", "limit": 7]),
        ])
    }

    func testThreadSummarySendsSessionIDAndDecodesSummary() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "mobile:thread-summary"
        let response: JSONValue = [
            "sessionId": "source-1", "sessionName": "修复测试", "directory": "/repo 路径", "branch": "fix/tests",
            "summary": "Added a regression test.", "changedFiles": ["Tests.swift", "Sources.swift"],
            "latestConclusion": "Ready for review.",
        ]
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: [response]], directory: directory
        )

        let summary = try await SessionHandoffClient.summarizeThread(store: fixture.store, sessionID: "source-1")

        XCTAssertEqual(summary.sessionId, "source-1")
        XCTAssertEqual(summary.sessionName, "修复测试")
        XCTAssertEqual(summary.directory, "/repo 路径")
        XCTAssertEqual(summary.branch, "fix/tests")
        XCTAssertEqual(summary.summary, "Added a regression test.")
        XCTAssertEqual(summary.changedFiles, ["Tests.swift", "Sources.swift"])
        XCTAssertEqual(summary.latestConclusion, "Ready for review.")
        XCTAssertEqual(fixture.server.commands, [.init(name: command, input: ["sessionId": "source-1"])])
    }

    func testSessionHandoffIncludesOnlyNonEmptyOptionsAndDecodesResult() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "mobile:session-handoff"
        let instruction = "  继续验证\n保留上下文\n"
        let response: JSONValue = [
            "sessionId": "target-1", "sourceSessionId": "source-1", "summary": "Tests added.", "prompt": "Review the tests.\n",
        ]
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: Array(repeating: response, count: 5)], directory: directory
        )
        let store = fixture.store

        let result = try await SessionHandoffClient.handoff(
            store: store, sessionID: "source-1", targetAgentType: "codex", extraInstruction: instruction
        )
        _ = try await SessionHandoffClient.handoff(store: store, sessionID: "source-1", targetAgentType: "codex", extraInstruction: "")
        _ = try await SessionHandoffClient.handoff(store: store, sessionID: "source-1", targetAgentType: "", extraInstruction: instruction)
        _ = try await SessionHandoffClient.handoff(store: store, sessionID: "source-1", targetAgentType: "", extraInstruction: "")
        _ = try await SessionHandoffClient.handoff(store: store, sessionID: "source-1")

        XCTAssertEqual(result.sessionId, "target-1")
        XCTAssertEqual(result.sourceSessionId, "source-1")
        XCTAssertEqual(result.summary, "Tests added.")
        XCTAssertEqual(result.prompt, "Review the tests.\n")
        XCTAssertEqual(fixture.server.commands, [
            .init(name: command, input: ["sessionId": "source-1", "targetAgentType": "codex", "extraInstruction": .string(instruction)]),
            .init(name: command, input: ["sessionId": "source-1", "targetAgentType": "codex"]),
            .init(name: command, input: ["sessionId": "source-1", "extraInstruction": .string(instruction)]),
            .init(name: command, input: ["sessionId": "source-1"]),
            .init(name: command, input: ["sessionId": "source-1"]),
        ])
    }

    func testIssueThreadLaunchSendsExactKeysAndCommentObjects() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "mobile:issue-thread-launch"
        let body = "复现步骤\n1. Run the tests.\n"
        let comments = [["author": "alice", "body": "已复现\n"], ["author": "bot", "body": "", "createdAt": "2026-12-12"]]
        let result: JSONValue = ["sessionId": "new-1", "directory": "/repo 路径/.worktrees/fix", "branch": "fix/42",
                                 "prompt": "Review PR #42.", "launchError": "The agent did not start."]
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: [result]], directory: directory
        )

        let launched = try await SessionHandoffClient.launchIssueThread(
            store: fixture.store, hostID: "remote", directory: "/repo 路径", kind: "pr", number: 42, title: "修复回归",
            body: body, comments: comments, branch: "fix/42", createWorktree: true, agentType: "codex"
        )

        XCTAssertEqual(launched.sessionId, "new-1")
        XCTAssertEqual(launched.directory, "/repo 路径/.worktrees/fix")
        XCTAssertEqual(launched.branch, "fix/42")
        XCTAssertEqual(launched.prompt, "Review PR #42.")
        XCTAssertEqual(launched.launchError, "The agent did not start.")
        let expectedComments: JSONValue = [
            ["author": "alice", "body": "已复现\n"],
            ["author": "bot", "body": "", "createdAt": "2026-12-12"],
        ]
        XCTAssertEqual(fixture.server.commands, [.init(name: command, input: [
            "hostId": "remote", "directory": "/repo 路径", "kind": "pr", "number": 42, "title": "修复回归",
            "body": .string(body), "comments": expectedComments, "branch": "fix/42", "createWorktree": true, "agentType": "codex",
        ])])
    }

    func testIssueThreadLaunchOmitsNilAndEmptyOptionsAndDefaultsToNoWorktree() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "mobile:issue-thread-launch"
        let response: JSONValue = ["sessionId": "new-2", "directory": "/repo", "prompt": "Investigate issue #11."]
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: [response, response]], directory: directory
        )

        let defaults = try await SessionHandoffClient.launchIssueThread(
            store: fixture.store, hostID: "remote", directory: "/repo", kind: "issue", number: 11, title: "Regression"
        )
        let empty = try await SessionHandoffClient.launchIssueThread(
            store: fixture.store, hostID: "remote", directory: "/repo", kind: "issue", number: 11, title: "Regression",
            body: "", comments: [], branch: "", agentType: ""
        )

        XCTAssertNil(defaults.branch)
        XCTAssertEqual(empty, defaults)
        XCTAssertEqual(fixture.server.commands, Array(repeating: .init(name: command, input: [
            "hostId": "remote", "directory": "/repo", "kind": "issue", "number": 11, "title": "Regression", "createWorktree": false,
        ]), count: 2))
    }

    func testProjectScriptsSendsHostAndDirectoryAndDecodesOptionalFields() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "mobile:project-scripts"
        let scripts: JSONValue = [
            ["id": "package:test", "name": "test", "command": "pnpm test", "source": "package.json", "description": "Run tests"],
            ["id": "make:lint", "name": "lint", "command": "make lint", "source": "Makefile"],
        ]
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: [
                ["directory": "/repo 路径", "packageManager": "pnpm", "scripts": scripts],
                ["directory": "/empty", "scripts": []],
            ]], directory: directory
        )

        let listed = try await ProjectScriptsClient.list(store: fixture.store, hostID: "host-1", directory: "/repo 路径")
        let empty = try await ProjectScriptsClient.list(store: fixture.store, hostID: "host-2", directory: "/empty")

        XCTAssertEqual(listed.directory, "/repo 路径")
        XCTAssertEqual(listed.packageManager, "pnpm")
        XCTAssertEqual(listed.scripts.map(\.id), ["package:test", "make:lint"])
        XCTAssertEqual(listed.scripts.map(\.name), ["test", "lint"])
        XCTAssertEqual(listed.scripts.map(\.command), ["pnpm test", "make lint"])
        XCTAssertEqual(listed.scripts.map(\.source), ["package.json", "Makefile"])
        XCTAssertEqual(listed.scripts.map(\.description), ["Run tests", nil])
        XCTAssertEqual(empty.directory, "/empty")
        XCTAssertNil(empty.packageManager)
        XCTAssertTrue(empty.scripts.isEmpty)
        XCTAssertEqual(fixture.server.commands, [
            .init(name: command, input: ["hostId": "host-1", "directory": "/repo 路径"]),
            .init(name: command, input: ["hostId": "host-2", "directory": "/empty"]),
        ])
    }

    func testSessionHandoffPropagatesCommandError() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "mobile:session-handoff"
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: [["error": "Session missing", "code": "session_missing"]]],
            directory: directory, statusCodes: [command: 404]
        )

        do {
            _ = try await SessionHandoffClient.handoff(store: fixture.store, sessionID: "missing")
            XCTFail("Expected the command error")
        } catch {
            XCTAssertEqual(error as? MacError, .http(statusCode: 404, code: "session_missing", message: "Session missing"))
        }
        XCTAssertEqual(fixture.server.commands, [.init(name: command, input: ["sessionId": "missing"])])
    }

    func testProjectScriptsLoadsGitContextAndQuotesTerminalArguments() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "remote-git:inspect"
        let path = "/repo/O'Brien"
        let fixture = try await WaveBCommandFixture.connect(
            capabilities: [command], results: [command: [["branch": "fix/test", "changes": [["path": "src/test.ts"]]]]],
            directory: directory
        )
        let context = try await ProjectScriptsClient.gitContext(store: fixture.store, hostID: "host", directory: path)
        XCTAssertEqual(context.branch, "fix/test")
        XCTAssertEqual(context.changes.map(\.path), ["src/test.ts"])
        XCTAssertEqual(fixture.server.commands, [.init(name: command, input: ["hostId": "host", "directory": .string(path)])])
        XCTAssertEqual(ProjectScriptsClient.terminalCommand("echo 'test'", directory: path),
                       #"sh -c 'cd -- "$1" && exec sh -c "$2"' moshi-project '/repo/O'\''Brien' 'echo '\''test'\'''"#)
    }

    private func temporaryDirectory() -> URL {
        FileManager.default.temporaryDirectory.appending(path: "WaveBClientsTests-\(UUID().uuidString)")
    }
}

private final class WaveBCommandFixture: Sendable {
    struct Command: Equatable, Sendable {
        let name: String
        let input: JSONValue
    }

    private let requests = Mutex<[Command]>([])
    private let replies: [String: [Data]]

    var commands: [Command] { requests.withLock { $0 } }

    private init(results: [String: [JSONValue]], workspace: WorkspaceSnapshot, statusCodes: [String: Int]) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let workspaceJSON = String(decoding: try encoder.encode(workspace), as: UTF8.self)
        replies = try Dictionary(uniqueKeysWithValues: results.map { name, values in
            let status = statusCodes[name] ?? 200
            return (name, try values.map { result in
                let resultJSON = String(decoding: try encoder.encode(result), as: UTF8.self)
                let body = Data((status == 200 ? #"{"result":\#(resultJSON),"workspace":\#(workspaceJSON)}"# : resultJSON).utf8)
                return Data("HTTP/1.1 \(status) Response\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
            })
        })
    }

    @MainActor static func connect(capabilities: [String], results: [String: [JSONValue]] = [:], directory: URL,
                                   statusCodes: [String: Int] = [:]) async throws
        -> (store: WorkspaceStore, server: WaveBCommandFixture) {
        let store = WorkspaceStore()
        let workspace = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
        let fixture = try WaveBCommandFixture(results: results, workspace: workspace, statusCodes: statusCodes)
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "phone")
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection(reply: fixture.reply)
        }
        let persistence = FileWorkspacePersistence(url: directory.appending(path: "workspace.json"))
        try await store.connect(to: MacClient(credentials: credentials, requestTimeout: 1, transport: transport), persistence: persistence)
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Fixture", version: "test", protocol: 1, capabilities: capabilities)
        })
        return (store, fixture)
    }

    private func reply(_ request: Data) -> Data {
        let unexpected = Data("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n".utf8)
        guard request.starts(with: "POST /v1/command ".utf8),
              let headerEnd = request.range(of: Data("\r\n\r\n".utf8)),
              let body = try? JSONDecoder().decode(JSONValue.self, from: request[headerEnd.upperBound...]),
              let name = body["command"].string else { return unexpected }
        return requests.withLock { requests in
            let index = requests.filter { $0.name == name }.count
            requests.append(Command(name: name, input: body["input"]))
            guard let responses = replies[name], responses.indices.contains(index) else { return unexpected }
            return responses[index]
        }
    }
}
