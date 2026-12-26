import Foundation
import Synchronization
import XCTest
@testable import Moshi
@testable import MoshiCore

/// Drive the real MacClient with the test target's in-memory HTTP connection.
final class W09AppBridge: Sendable {
    private let requests = Mutex<[(path: String, body: JSONValue)]>([])
    private let workspace = Mutex(PreviewData.workspace())
    let configured = Mutex(true)
    var commands: [JSONValue] { bodies(for: "/v1/command") }

    func bodies(for path: String) -> [JSONValue] {
        requests.withLock { $0.filter { $0.path == path }.map(\.body) }
    }

    @MainActor func connectedStore(state: String = "idle") async throws -> WorkspaceStore {
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let mac = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "test")
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection(reply: self.reply)
        }
        let store = WorkspaceStore()
        try await store.connect(to: MacClient(credentials: mac, requestTimeout: 1, transport: transport), persistence: MemoryStore())
        await refresh(store, state: state)
        return store
    }

    @MainActor func refresh(_ store: WorkspaceStore, state: String) async {
        let snapshot = workspace.withLock { value in
            value.sessions = [TerminalSession(id: "mac-core", hostID: "mac", name: "Agent", kind: .tmux,
                                              directory: "/src/repo", state: state, agentType: "codex")]
            return value
        }
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: snapshot, name: "Fixture", version: "test", protocol: 1,
                                capabilities: ["mobile:session-approval", "mobile:session-chat"])
        })
    }

    private func reply(_ request: Data) -> Data {
        guard let separator = request.range(of: Data("\r\n\r\n".utf8)),
              let path = String(decoding: request.prefix(upTo: separator.lowerBound), as: UTF8.self).split(separator: " ").dropFirst().first else {
            return Data()
        }
        let input = (try? JSONDecoder().decode(JSONValue.self, from: request[separator.upperBound...])) ?? .null
        requests.withLock { $0.append((String(path), input)) }
        let body: JSONValue
        switch path {
        case "/v1/guest/links": body = []
        case "/v1/notifications/status": body = ["configured": .bool(configured.withLock { $0 })]
        case "/v1/command":
            let result: JSONValue = switch input["command"].string {
            case "mobile:session-approval":
                ["open": true, "canAnswer": true, "permissionSeq": 3, "tool": "Bash", "input": #"{"command":"ls"}"#]
            case "mobile:session-chat":
                ["available": true, "identity": "a", "cursor": "c", "state": "idle", "agent": "codex", "sequence": 2,
                 "events": [["id": "a", "kind": "assistant", "text": "Ready"], ["id": "u", "kind": "user", "text": "Next"]]]
            default: ["ok": true]
            }
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .secondsSince1970
            guard let value = try? JSONDecoder().decode(JSONValue.self, from: encoder.encode(workspace.withLock { $0 })) else { return Data() }
            body = ["workspace": value, "result": result]
        default: body = ["ok": true]
        }
        guard let bytes = try? JSONEncoder().encode(body) else { return Data() }
        return Data("HTTP/1.1 200 OK\r\nContent-Length: \(bytes.count)\r\n\r\n".utf8) + bytes
    }

    @MainActor private final class MemoryStore: WorkspacePersistence {
        func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
        func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
    }
}

@MainActor final class W09GuestMacTests: XCTestCase {
    func testReconfiguringGuestClientUsesPairedTransportAndSkipsUnchangedConfiguration() async throws {
        let bridge = W09AppBridge()
        let workspace = try await bridge.connectedStore()
        let client = try XCTUnwrap(workspace.macClient)
        let store = GuestLinksStore(threadId: "a")
        store.configure(threadId: "b", macClient: client)
        store.configure(threadId: "b", macClient: client)
        await store.refresh()
        XCTAssertTrue(store.activeLinks.isEmpty)
        XCTAssertEqual(store.threadId, "b")
        XCTAssertNil(store.lastError)
        XCTAssertEqual(bridge.bodies(for: "/v1/guest/links").count, 1)
    }
}
