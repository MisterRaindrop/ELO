import XCTest
import Observation
import Synchronization
@testable import MoshiCore
@testable import Moshi

/// What a Bot task's lock-screen card says, read from the Mac's execution record.
@MainActor final class BotActivityTests: XCTestCase {
    func testCardTextDropsMarkdownButKeepsCode() {
        XCTAssertEqual(BotActivity.plainLine("## 结论\n`df_core` 是 **Rust** 写的\n- 第一步"), "结论 df_core 是 Rust 写的 第一步")
        XCTAssertEqual(BotActivity.plainLine("a * b 和 __init__"), "a * b 和 init")
        XCTAssertNil(BotActivity.plainLine("  \n "))
        XCTAssertEqual(BotActivity.plainLine(String(repeating: "长", count: 300))?.count, 160)
    }

    func testRunningTaskShowsLastWordsAndSteps() {
        let item: (String) -> JSONValue = { ["id": .string(UUID().uuidString), "title": "一步", "state": .string($0)] }
        let execution: JSONValue = ["id": "e", "state": "running", "goal": "整理架构说明", "lastReply": "df_core 是执行核心",
                                    "startedAt": "2026-11-01T13:00:00.000Z", "workItems": .array([item("done"), item("done"), item("running"), item("queued")])]
        let state = BotActivity.content(execution, [:])
        XCTAssertEqual(state.state, "working")
        XCTAssertEqual(state.headline, "df_core 是执行核心")
        XCTAssertEqual(state.context, "整理架构说明")
        XCTAssertEqual(state.step, 2); XCTAssertEqual(state.steps, 4)
        XCTAssertNotNil(state.startedAt)
    }

    func testWaitingTaskShowsTheCommandAndPausedTaskShowsNoCard() {
        let execution: JSONValue = ["id": "e", "state": "waiting_approval", "goal": "打包"]
        let snapshot: JSONValue = ["pendingApprovals": [["executionId": "e", "command": "npm run package:mac"]]]
        let state = BotActivity.content(execution, snapshot)
        XCTAssertEqual(state.state, "waiting")
        XCTAssertEqual(state.status, "等你批准")
        XCTAssertEqual(state.headline, "npm run package:mac")
        XCTAssertNil(state.steps, "A task without a step list shows a clock, not steps")
        XCTAssertEqual(BotActivity.phase(["state": "waiting_user", "waitingFor": "paused"]), .other)
    }
}

@MainActor final class BotMonitorTests: XCTestCase {
    func testConditionalPollingKeepsSnapshotOnUnchangedAndResetsVersionOnReconnect() async throws {
        let store = WorkspaceStore()
        let initial: JSONValue = ["snapshotVersion": "v1", "conversations": [["id": "one"]]]
        let updated: JSONValue = ["snapshotVersion": "v2", "conversations": [["id": "two"]]]
        let legacy: JSONValue = ["conversations": [["id": "legacy"]]]
        let replies = try [
            snapshotReply(initial, workspace: store.snapshot),
            httpReply("503 Service Unavailable", body: Data(#"{"error":"try again"}"#.utf8)),
            snapshotReply(["unchanged": true, "snapshotVersion": "v1"], workspace: store.snapshot),
            snapshotReply(updated, workspace: store.snapshot),
            snapshotReply(legacy, workspace: store.snapshot),
            snapshotReply(updated, workspace: store.snapshot),
            snapshotReply(initial, workspace: store.snapshot)
        ]
        let inputs = Mutex<[JSONValue]>([])
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "phone")
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool(), makeConnection: { _, _, _ in
            FixtureConnection { request in
                guard let headerEnd = request.range(of: Data("\r\n\r\n".utf8)),
                      let command = try? JSONDecoder().decode(JSONValue.self, from: request[headerEnd.upperBound...]),
                      command["command"].string == "mobile:bot-snapshot" else { return Data() }
                return inputs.withLock { inputs in
                    inputs.append(command["input"])
                    return inputs.count <= replies.count ? replies[inputs.count - 1] : Data()
                }
            }
        })
        let client = MacClient(credentials: credentials, requestTimeout: 1, transport: transport)
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let persistence = FileWorkspacePersistence(url: directory.appending(path: "workspace.json"))
        let workspace = MacSnapshotResponse(workspace: store.snapshot, name: "Fixture", version: "test",
                                            protocol: 1, capabilities: ["mobile:bot-snapshot"])
        try await store.connect(to: client, persistence: persistence)
        await store.refreshRemote(using: { workspace })

        let monitor = BotMonitor()
        await monitor.poll(store)
        XCTAssertEqual(monitor.snapshot, initial)
        let firstSync = try XCTUnwrap(monitor.lastSyncedAt)

        await monitor.poll(store)
        XCTAssertEqual(monitor.consecutiveFailures, 1)
        XCTAssertNotNil(monitor.error)
        XCTAssertNotNil(monitor.diagnosticError)

        let snapshotChanged = Mutex(false)
        withObservationTracking { _ = monitor.snapshot } onChange: { snapshotChanged.withLock { $0 = true } }
        await monitor.poll(store)
        XCTAssertEqual(monitor.snapshot, initial)
        XCTAssertFalse(snapshotChanged.withLock { $0 })
        XCTAssertNil(monitor.error)
        XCTAssertNil(monitor.diagnosticError)
        XCTAssertEqual(monitor.consecutiveFailures, 0)
        XCTAssertNotEqual(monitor.lastSyncedAt, firstSync)

        await monitor.poll(store)
        XCTAssertEqual(monitor.snapshot, updated)
        await monitor.poll(store)
        XCTAssertEqual(monitor.snapshot, legacy)
        await monitor.poll(store)
        XCTAssertEqual(monitor.snapshot, updated)

        try await store.connect(to: client, persistence: persistence)
        await store.refreshRemote(using: { workspace })
        await monitor.poll(store)
        XCTAssertEqual(monitor.snapshot, initial)
        XCTAssertEqual(inputs.withLock { $0 }, [
            [:], ["sinceVersion": "v1"], ["sinceVersion": "v1"], ["sinceVersion": "v1"],
            ["sinceVersion": "v2"], [:], [:]
        ])
    }

    private func snapshotReply(_ result: JSONValue, workspace: WorkspaceSnapshot) throws -> Data {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let resultJSON = String(decoding: try encoder.encode(result), as: UTF8.self)
        let workspaceJSON = String(decoding: try encoder.encode(workspace), as: UTF8.self)
        return httpReply("200 OK", body: Data(#"{"result":\#(resultJSON),"workspace":\#(workspaceJSON)}"#.utf8))
    }

    private func httpReply(_ status: String, body: Data) -> Data {
        Data("HTTP/1.1 \(status)\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
    }
}
