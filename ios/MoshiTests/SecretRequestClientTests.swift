import Foundation
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class SecretRequestClientTests: XCTestCase {
    func testWorkspaceAdapterDecodesTheDesktopListResult() async throws {
        let workspace = WorkspaceStore()
        let snapshotJSON = try JSONEncoder().encode(workspace.snapshot)
        let body = Data(#"{"result":"#.utf8) + Self.listJSON + Data(#","workspace":"#.utf8)
            + snapshotJSON + Data("}".utf8)
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let fingerprint = String(repeating: "a", count: 64)
        let transport = PinnedHTTPTransport(origin: url, fingerprint: fingerprint, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection { request in
                guard request.starts(with: "POST /v1/command ".utf8),
                      let header = request.range(of: Data("\r\n\r\n".utf8)),
                      let payload = try? JSONDecoder().decode(JSONValue.self, from: request[header.upperBound...]),
                      payload["command"] == "mobile:secret-requests", payload["input"] == .object([:]) else {
                    return Data("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n".utf8)
                }
                return Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
            }
        }
        let credentials = PairedMac(baseURL: url, fingerprint: fingerprint, token: "fixture", name: "Mac", deviceID: "phone")
        try await workspace.connect(to: MacClient(credentials: credentials, requestTimeout: 1, transport: transport),
                              persistence: SecretRequestTestPersistence())
        let store = SecretRequestStore(workspace: workspace)

        await store.refresh()

        XCTAssertNil(store.lastError)
        XCTAssertEqual(store.pendingRequests, [
            SecretRequestItem(id: "first", callerLabel: "Codex", name: "deploy-token", label: "Deploy token",
                              reason: "Deploy the release", envVar: "DEPLOY_TOKEN", delivery: .file, ttlSeconds: 300,
                              createdAt: "2026-12-12T10:20:30.123Z", expiresAt: "2026-12-12T10:25:30.123Z",
                              savedKeychainAvailable: false),
            SecretRequestItem(id: "second", callerLabel: "Agent", name: "registry-token", label: "Registry token",
                              reason: nil, envVar: nil, delivery: .file, ttlSeconds: 15,
                              createdAt: "2026-12-12T10:20:31.000Z", expiresAt: "2026-12-12T10:25:31.000Z",
                              savedKeychainAvailable: true),
        ])
        XCTAssertEqual(store.activeRequest?.id, "first")
    }

    func testListResultAcceptsAnEmptyArrayAndDeliveryStringsRoundTrip() throws {
        let empty = try JSONDecoder().decode(SecretRequestListResponse.self, from: Data("[]".utf8))
        XCTAssertTrue(empty.isEmpty)
        XCTAssertThrowsError(try JSONDecoder().decode(SecretRequestListResponse.self, from: Data(#"{"requests":[]}"#.utf8)))

        let deliveries: [(String, SecretRequestDelivery)] = [
            ("file", .file), ("keychain", .keychain), ("handle", .handle), ("future-method", .unknown("future-method")),
        ]
        for (rawValue, delivery) in deliveries {
            let wire = Data("\"\(rawValue)\"".utf8)
            XCTAssertEqual(try JSONDecoder().decode(SecretRequestDelivery.self, from: wire), delivery)
            XCTAssertEqual(try JSONEncoder().encode(delivery), wire)
        }
    }

    func testDirectSubmitPreservesTheValueAndAdvancesTheQueue() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        await store.refresh()
        let value = "  fixture-token\n"

        let submitted = await store.submit(id: "first", value: value, saveToKeychain: true, useSavedKeychain: false)

        XCTAssertTrue(submitted)
        XCTAssertEqual(transport.calls, [
            .init(command: "mobile:secret-requests", input: [:]),
            .init(command: "mobile:secret-submit", input: ["id": "first", "value": .string(value), "saveToKeychain": true]),
        ])
        XCTAssertEqual(store.pendingRequests.map(\.id), ["second"])
        XCTAssertEqual(store.activeRequest?.id, "second")
        XCTAssertNil(store.lastError)
        XCTAssertFalse(store.isSubmitting)
    }

    func testSavedKeychainSubmitOmitsBothTheValueAndSaveFlag() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        await store.refresh()

        let submitted = await store.submit(id: "second", value: "unsent fixture", saveToKeychain: true, useSavedKeychain: true)

        XCTAssertTrue(submitted)
        XCTAssertEqual(transport.calls.last, .init(command: "mobile:secret-submit", input: ["id": "second", "useSavedKeychain": true]))
        XCTAssertEqual(store.pendingRequests.map(\.id), ["first"])
    }

    func testEmptyAndMissingValuesDoNotInvokeTheBridge() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        await store.refresh()

        for value in [nil, ""] as [String?] {
            let submitted = await store.submit(id: "first", value: value, saveToKeychain: false, useSavedKeychain: false)
            XCTAssertFalse(submitted)
            XCTAssertNotNil(store.lastError)
            XCTAssertFalse(store.isSubmitting)
        }
        XCTAssertEqual(transport.calls.map(\.command), ["mobile:secret-requests"])
        XCTAssertEqual(store.pendingRequests.map(\.id), ["first", "second"])
    }

    func testCancelSendsAnOptionalReasonAndDrainsTheQueue() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        await store.refresh()

        let cancelledFirst = await store.cancel(id: "first", reason: "Declined")
        XCTAssertTrue(cancelledFirst)
        XCTAssertEqual(store.activeRequest?.id, "second")

        let cancelledSecond = await store.cancel(id: "second")
        XCTAssertTrue(cancelledSecond)
        XCTAssertNil(store.activeRequest)
        XCTAssertEqual(Array(transport.calls.dropFirst()), [
            .init(command: "mobile:secret-cancel", input: ["id": "first", "reason": "Declined"]),
            .init(command: "mobile:secret-cancel", input: ["id": "second"]),
        ])
    }

    func testUnresolvedAndFailedActionsKeepTheCardAndRedactBridgeErrors() async throws {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        await store.refresh()
        let value = "fixture-token-reflected-by-bridge"
        transport.reply = { command, _ in
            switch command {
            case "mobile:secret-submit": throw MacError.server(value)
            case "mobile:secret-cancel": return Data(#"{"resolved":false}"#.utf8)
            default: return Self.listJSON
            }
        }

        let submitted = await store.submit(id: "first", value: value, saveToKeychain: false, useSavedKeychain: false)
        XCTAssertFalse(submitted)
        XCTAssertEqual(transport.calls.last?.input, ["id": "first", "value": .string(value)])
        let submitError = try XCTUnwrap(store.lastError)
        XCTAssertFalse(submitError.contains(value))
        XCTAssertFalse(store.isSubmitting)

        await store.refresh()
        XCTAssertEqual(store.lastError, submitError)
        let cancelled = await store.cancel(id: "first")
        XCTAssertFalse(cancelled)
        XCTAssertNotNil(store.lastError)
        XCTAssertEqual(store.pendingRequests.map(\.id), ["first", "second"])
        XCTAssertFalse(store.isSubmitting)
    }

    func testRefreshFailureKeepsTheQueueAndClearsAfterRecovery() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        await store.refresh()
        transport.reply = { _, _ in throw MacError.disconnected }

        await store.refresh()
        XCTAssertNotNil(store.lastError)
        XCTAssertEqual(store.pendingRequests.map(\.id), ["first", "second"])

        transport.reply = { _, _ in Data("[]".utf8) }
        await store.refresh()
        XCTAssertNil(store.lastError)
        XCTAssertTrue(store.pendingRequests.isEmpty)
    }

    func testLateRefreshCannotReinsertAResolvedCard() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        await store.refresh()
        let started = expectation(description: "List RPC started")
        var release: CheckedContinuation<Void, Never>?
        transport.reply = { command, _ in
            guard command == "mobile:secret-requests" else { return Self.resolvedJSON }
            await withCheckedContinuation { continuation in
                release = continuation
                started.fulfill()
            }
            return Self.listJSON
        }

        let refresh = Task { await store.refresh() }
        await fulfillment(of: [started], timeout: 2)
        let cancelled = await store.cancel(id: "first")
        release?.resume()
        await refresh.value

        XCTAssertTrue(cancelled)
        XCTAssertEqual(store.pendingRequests.map(\.id), ["second"])
    }

    func testResolutionIsSingleFlightWhileSubmitting() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        let started = expectation(description: "Submit RPC started")
        var release: CheckedContinuation<Void, Never>?
        transport.reply = { _, _ in
            await withCheckedContinuation { continuation in
                release = continuation
                started.fulfill()
            }
            return Self.resolvedJSON
        }

        let submit = Task { await store.submit(id: "first", value: nil, saveToKeychain: false, useSavedKeychain: true) }
        await fulfillment(of: [started], timeout: 2)
        XCTAssertTrue(store.isSubmitting)
        let duplicate = await store.cancel(id: "first")
        XCTAssertFalse(duplicate)
        XCTAssertEqual(transport.calls.count, 1)
        release?.resume()

        let submitted = await submit.value
        XCTAssertTrue(submitted)
        XCTAssertFalse(store.isSubmitting)
    }

    func testPollingCoalescesStartsAndIgnoresAReplyAfterStop() async {
        let transport = fixture()
        let store = SecretRequestStore(transport: transport)
        let started = expectation(description: "Polling RPC started")
        let replied = expectation(description: "Cancelled polling RPC returned")
        var release: CheckedContinuation<Void, Never>?
        transport.reply = { _, _ in
            await withCheckedContinuation { continuation in
                release = continuation
                started.fulfill()
            }
            XCTAssertTrue(Task.isCancelled)
            replied.fulfill()
            return Self.listJSON
        }

        store.startPolling()
        store.startPolling()
        await fulfillment(of: [started], timeout: 2)
        await store.refresh()
        XCTAssertEqual(transport.calls.count, 1)
        store.stopPolling()
        release?.resume()
        await fulfillment(of: [replied], timeout: 2)
        XCTAssertTrue(store.pendingRequests.isEmpty)
        XCTAssertNil(store.lastError)

        let restarted = expectation(description: "Polling restarted and repeated")
        restarted.expectedFulfillmentCount = 2
        var ticks = 0
        transport.reply = { _, _ in
            ticks += 1
            if ticks <= 2 { restarted.fulfill() }
            return Self.listJSON
        }
        store.startPolling(intervalSeconds: 0.01)
        await fulfillment(of: [restarted], timeout: 2)
        store.stopPolling()
        XCTAssertEqual(store.activeRequest?.id, "first")
    }

    func testPollingCancelsOnDeinitEvenDuringAnRPC() async {
        let transport = fixture()
        var store: SecretRequestStore? = SecretRequestStore(transport: transport)
        weak let weakStore = store
        let started = expectation(description: "Polling RPC started")
        let replied = expectation(description: "Polling RPC completed after deinit")
        var release: CheckedContinuation<Void, Never>?
        transport.reply = { _, _ in
            await withCheckedContinuation { continuation in
                release = continuation
                started.fulfill()
            }
            XCTAssertTrue(Task.isCancelled)
            replied.fulfill()
            return Self.listJSON
        }

        store?.startPolling()
        await fulfillment(of: [started], timeout: 2)
        store = nil
        XCTAssertNil(weakStore)
        release?.resume()
        await fulfillment(of: [replied], timeout: 2)
    }

    private func fixture() -> SecretRequestTransportFixture {
        SecretRequestTransportFixture { command, _ in
            command == "mobile:secret-requests" ? Self.listJSON : Self.resolvedJSON
        }
    }

    private static let resolvedJSON = Data(#"{"resolved":true}"#.utf8)
    private static let listJSON = Data(#"""
        [
          {"id":"first","callerLabel":"Codex","name":"deploy-token","label":"Deploy token",
           "reason":"Deploy the release","envVar":"DEPLOY_TOKEN","delivery":"file","ttlSeconds":300,
           "createdAt":"2026-12-12T10:20:30.123Z","expiresAt":"2026-12-12T10:25:30.123Z","savedKeychainAvailable":false},
          {"id":"second","callerLabel":"Agent","name":"registry-token","label":"Registry token",
           "delivery":"file","ttlSeconds":15,"createdAt":"2026-12-12T10:20:31.000Z",
           "expiresAt":"2026-12-12T10:25:31.000Z","savedKeychainAvailable":true}
        ]
        """#.utf8)
}

@MainActor private final class SecretRequestTransportFixture: SecretRequestTransport {
    struct Call: Equatable {
        let command: String
        let input: JSONValue
    }

    private(set) var calls: [Call] = []
    var reply: (String, JSONValue) async throws -> Data

    init(reply: @escaping (String, JSONValue) async throws -> Data) {
        self.reply = reply
    }

    func invoke<Response: Decodable & Sendable>(
        _ command: String, input: JSONValue, as type: Response.Type
    ) async throws -> Response {
        calls.append(Call(command: command, input: input))
        let data = try await reply(command, input)
        return try JSONDecoder().decode(type, from: data)
    }
}

@MainActor private final class SecretRequestTestPersistence: WorkspacePersistence {
    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
}
