import Foundation
import MoshiCore
import Synchronization
import XCTest
@testable import Moshi

@MainActor final class W09GuestLinkTests: XCTestCase {
    private let base = URL(string: "https://mac.example:8443/path?old=true#hash")!
    private let created = CreatedGuestLink(id: "link", token: "fixture", sharePath: "guest/share", expiresAt: 1000)

    private func message(_ id: String, time: Int64 = 1, status: GuestMessageStatus = .pending,
                         thread: String = "t") -> PendingGuestMessage {
        .init(id: id, linkId: "link", threadId: thread, authorName: nil, text: "test",
              attachments: [], receivedAt: time, status: status)
    }

    private func link(_ messages: [PendingGuestMessage], id: String = "link", thread: String = "t", revoked: Bool = false) -> ActiveGuestLink {
        .init(id: id, threadId: thread, createdAt: 1, expiresAt: 1000, revoked: revoked, viewerConnected: false, pendingMessages: messages)
    }

    func testReviewRemovesOnlyCurrentPendingMessageAndKeepsOtherLinks() async throws {
        let a = message("a"), b = message("b", time: 2)
        let other = link([message("other")], id: "remote", thread: "remote")
        let links = [other, link([b, a, message("old", status: .dismissed)]), link([message("revoked")], id: "old", revoked: true)]
        let transport = try GuestScript([
            .json(links), .json(message("a", status: .approved, thread: "different")),
            .json(message("a", status: .approved)), .json(message("b", status: .dismissed)), .http(204),
        ])
        let store = GuestLinksStore(threadId: "t", client: .init(baseURL: base, bearerToken: "", transport: transport))
        await store.refresh()
        XCTAssertEqual(store.pendingMessagesForThread, [a, b])
        let wrong = await store.approveMessage(id: "a")
        XCTAssertNil(wrong)
        XCTAssertEqual(store.pendingMessagesForThread, [a, b])
        let approved = await store.approveMessage(id: "a")
        XCTAssertEqual(approved?.status, .approved)
        XCTAssertEqual(store.pendingMessagesForThread, [b])
        let dismissed = await store.dismissMessage(id: "b")
        XCTAssertTrue(dismissed)
        XCTAssertEqual(store.activeLinkForThread?.pendingMessages.map(\.id), ["old"])
        XCTAssertTrue(store.pendingMessagesForThread.isEmpty)
        let revoked = await store.revokeActiveLink()
        XCTAssertTrue(revoked)
        XCTAssertNil(store.activeLinkForThread)
        XCTAssertEqual(store.activeLinks.first, other)
        XCTAssertFalse(store.isMutating)
        XCTAssertNil(store.lastError)
    }

    func testStoreDiscardsStaleRefreshAfterCreationThenClearsRevokedShareURL() async throws {
        let (started, didStart) = AsyncStream<Void>.makeStream()
        let (gate, release) = AsyncStream<Void>.makeStream()
        let transport = try GuestScript([.wait(didStart, gate), .json(created), .json([link([], revoked: true)])])
        let store = GuestLinksStore(threadId: "t", client: .init(baseURL: base, bearerToken: "", transport: transport))
        let refresh = Task { await store.refresh() }
        for await _ in started { break }
        XCTAssertTrue(store.isLoading)
        await store.refresh()
        let value = await store.createLink()
        XCTAssertEqual(value, created)
        release.finish()
        await refresh.value
        XCTAssertEqual(store.shareURLForCreatedLink?.absoluteString, "https://mac.example:8443/guest/share")
        XCTAssertEqual(store.activeLinkForThread?.id, "link")
        await store.refresh()
        XCTAssertNil(store.createdLink)
        XCTAssertNil(store.shareURLForCreatedLink)
        XCTAssertFalse(store.isLoading)
    }

    func testReconfigurationDuringCreateCannotPublishPreviousThread() async throws {
        let (started, didStart) = AsyncStream<Void>.makeStream()
        let (gate, release) = AsyncStream<Void>.makeStream()
        let transport = GuestScript([.wait(didStart, gate, try JSONEncoder().encode(created))])
        let store = GuestLinksStore(threadId: "t", client: .init(baseURL: base, bearerToken: "a", transport: transport))
        let create = Task { await store.createLink() }
        for await _ in started { break }
        XCTAssertTrue(store.isMutating)
        let duplicate = await store.createLink()
        XCTAssertNil(duplicate)
        store.configure(threadId: "next", macClient: nil)
        release.finish()
        let result = await create.value
        XCTAssertNil(result)
        XCTAssertFalse(store.isMutating)
        XCTAssertNil(store.createdLink)
        XCTAssertNil(store.lastError)
        XCTAssertEqual(store.threadId, "next")
    }

    func testFailuresKeepReviewableStateAndCancellationIsSilent() async throws {
        let transport = try GuestScript([
            .json([link([message("a")])]), .http(409), .http(503), .http(403), .http(410),
            .http(401), .http(404), .cancel, .cancel, .cancel, .cancel, .cancel,
        ])
        let store = GuestLinksStore(threadId: "t", client: .init(baseURL: base, bearerToken: "a", transport: transport))
        await store.refresh()
        _ = await store.approveMessage(id: "a")
        XCTAssertEqual(store.lastError, GuestLinksError.alreadyReviewed.errorDescription)
        _ = await store.dismissMessage(id: "a")
        XCTAssertEqual(store.lastError, GuestLinksError.unavailable.errorDescription)
        _ = await store.revokeActiveLink()
        XCTAssertEqual(store.lastError, GuestLinksError.forbidden.errorDescription)
        _ = await store.createLink()
        XCTAssertEqual(store.lastError, GuestLinksError.expired.errorDescription)
        await store.refresh(silent: true)
        XCTAssertEqual(store.lastError, GuestLinksError.expired.errorDescription)
        await store.refresh()
        XCTAssertEqual(store.lastError, GuestLinksError.notFound.errorDescription)
        await store.refresh()
        _ = await store.createLink()
        _ = await store.revokeActiveLink()
        _ = await store.approveMessage(id: "a")
        _ = await store.dismissMessage(id: "a")
        XCTAssertNil(store.lastError)
        XCTAssertFalse(store.isLoading || store.isMutating)
        XCTAssertEqual(store.pendingMessagesForThread, [message("a")])
    }

    func testTransportValidationMapsHTTPAndMalformedReplies() async throws {
        let transport = GuestScript([.http(400, #"{"error":"  Bad request "}"#), .http(401), .http(429, "oops"), .http(200, "{}")])
        let client = GuestLinksClient(baseURL: base, bearerToken: "", transport: transport, requestTimeout: 3)
        let expected: [GuestLinksError] = [.invalidRequest("Bad request"), .unauthorized,
                                          .http(statusCode: 429, message: "Request failed with HTTP 429."), .invalidResponse]
        for error in expected {
            do {
                _ = try await client.listLinks()
                XCTFail("Expected \(error)")
            } catch let actual as GuestLinksError {
                XCTAssertEqual(actual, error)
                XCTAssertFalse(try XCTUnwrap(actual.errorDescription).isEmpty)
            }
        }
        for id in ["", ".", "..", "x/y", "x\\y", " id"] {
            do {
                try await client.revokeLink(id: id)
                XCTFail("Invalid ID accepted")
            } catch let error as GuestLinksError {
                XCTAssertEqual(error, .invalidIdentifier)
            }
        }
        do {
            _ = try await client.createLink(threadId: " ")
            XCTFail("Empty thread accepted")
        } catch let error as GuestLinksError {
            XCTAssertEqual(error, .invalidRequest("Invalid guest thread ID"))
        }
        let sent = await transport.requests
        XCTAssertEqual(sent.count, 4)
        XCTAssertTrue(sent.allSatisfy { $0.url?.absoluteString == "https://mac.example:8443/v1/guest/links" &&
            $0.timeoutInterval == 3 && $0.value(forHTTPHeaderField: "Authorization") == nil })
        XCTAssertEqual(GuestLinksError.invalidRequest("").errorDescription, "Invalid guest link request.")
        XCTAssertTrue(GuestLinksError.http(statusCode: 502, message: "").localizedDescription.contains("502"))
        XCTAssertNotNil(GuestLinksError.invalidBaseURL.errorDescription)
        XCTAssertNotNil(GuestLinksError.invalidIdentifier.errorDescription)
    }

    func testSharePathsAndFormattingBoundaries() throws {
        let client = GuestLinksClient(baseURL: base, bearerToken: "")
        func share(_ path: String) -> String? {
            client.shareURL(for: .init(id: "1", token: "", sharePath: path, expiresAt: 0))?.absoluteString
        }
        XCTAssertNil(share(" \n"))
        XCTAssertEqual(share(" https://guest.example/join?q=x "), "https://guest.example/join?q=x")
        XCTAssertEqual(share("/link"), "https://mac.example:8443/link")
        XCTAssertEqual(GuestLinkFormatting.remainingSeconds(expiresAtMs: 1001, now: Date(timeIntervalSince1970: 1)), 1)
        XCTAssertEqual(GuestLinkFormatting.formatCountdown(-5), "0:00")
        XCTAssertEqual(GuestLinkFormatting.formatCountdown(3661), "1h 01m 01s")
        let file = GuestAttachmentMeta(name: "report", sizeBytes: 1, mimeType: "text/plain")
        XCTAssertEqual(file.id, "report:1:text/plain")
        let max = GuestAttachmentMeta(name: "large", sizeBytes: .max)
        let expected = ByteCountFormatter.string(fromByteCount: .max, countStyle: .file)
        XCTAssertEqual(GuestLinkFormatting.formatAttachmentSummary([max, file]), "2 files (\(expected))")
        let summary = try XCTUnwrap(GuestLinkFormatting.formatAttachmentSummary([file]))
        let message = PendingGuestMessage(id: "a", linkId: "l", threadId: "t", authorName: " ", text: " ",
                                          attachments: [file], receivedAt: 1, status: .approved)
        XCTAssertEqual(GuestLinkFormatting.formatApprovedPrompt(for: message), "[Guest] Attached: \(summary)")
        XCTAssertEqual(GuestLinkFormatting.formatApprovedPrompt(for: self.message("b")), "[Guest] test")
    }
}

private actor GuestScript: GuestLinksHTTPTransport {
    enum Step: Sendable {
        case http(Int, String = "")
        case cancel
        case wait(AsyncStream<Void>.Continuation, AsyncStream<Void>, Data = Data("[]".utf8))

        static func json(_ value: some Encodable) throws -> Self {
            .http(200, String(decoding: try JSONEncoder().encode(value), as: UTF8.self))
        }
    }

    private var steps: [Step]
    private(set) var requests: [URLRequest] = []
    init(_ steps: [Step]) { self.steps = steps }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard !steps.isEmpty else { throw URLError(.badServerResponse) }
        let status: Int
        let data: Data
        switch steps.removeFirst() {
        case .http(let code, let body):
            status = code
            data = Data(body.utf8)
        case .cancel: throw CancellationError()
        case .wait(let started, let gate, let body):
            started.yield()
            started.finish()
            for await _ in gate {}
            status = 200
            data = body
        }
        return (data, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

extension W09GuestLinkTests {
    func testApprovedGuestSurvivesPairingChangeDuringReviewAndDoesNotAutoReplay() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appending(path: "receipts.json")
        let journal = GuestApprovalJournal(url: url)
        let scope = ConversationScope(pairingKey: "pair", hostID: "mac", sessionID: "t", transcriptIdentity: "live")
        let pending = message("a")
        var approved = message("a", status: .approved)
        approved.transcriptIdentity = "remote-log"
        let (started, begin) = AsyncStream<Void>.makeStream()
        let (gate, release) = AsyncStream<Void>.makeStream()
        let transport = try GuestScript([.json([link([pending])]), .wait(begin, gate, JSONEncoder().encode(approved))])
        let links = GuestLinksStore(threadId: "t", client: .init(baseURL: base, bearerToken: "", transport: transport))
        await links.refresh()
        let task = Task {
            await journal.approve(pending, in: scope, links: links, isCurrent: { links.threadId == "t" }) { _ in
                XCTFail("Old review delivered to another conversation")
                return true
            }
        }
        for await _ in started { break }
        XCTAssertEqual(journal.records.first?.message, pending)
        links.configure(threadId: "new", macClient: nil)
        release.finish()
        let sent = await task.value
        XCTAssertFalse(sent)
        let reopened = GuestApprovalJournal(url: url)
        await reopened.refresh()
        let record = try XCTUnwrap(reopened.records.first)
        XCTAssertEqual(record.message, approved)
        XCTAssertEqual(record.scope, scope)
        XCTAssertFalse(record.permitsDelivery(to: scope))
        await reopened.remove(record)
        XCTAssertTrue(reopened.records.isEmpty)
    }

    func testApprovedReceiptIsDurableBeforeEnqueueAndRetainedOnQueueFailure() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appending(path: "receipts.json")
        let journal = GuestApprovalJournal(url: url)
        let scope = ConversationScope(pairingKey: "pair", hostID: "mac", sessionID: "t", transcriptIdentity: "live")
        let pending = message("a")
        var approved = message("a", status: .approved)
        approved.transcriptIdentity = "live"
        let transport = try GuestScript([.json([link([pending])]), .json(approved)])
        let links = GuestLinksStore(threadId: "t", client: .init(baseURL: base, bearerToken: "", transport: transport))
        await links.refresh()
        var enqueues = 0
        let result = await journal.approve(pending, in: scope, links: links, isCurrent: { true }) { text in
            let restarted = GuestApprovalJournal(url: url)
            await restarted.refresh()
            XCTAssertEqual(restarted.records.first?.message, approved)
            XCTAssertEqual(text, "[Guest] test")
            enqueues += 1
            return false
        }
        XCTAssertFalse(result)
        XCTAssertEqual(enqueues, 1)
        XCTAssertEqual(journal.records.first?.message, approved)
    }
}

extension W09GuestLinkTests {
    func testLostApprovalResponseCannotBeOverwrittenBySecondAttemptOrMissingIdentity() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let journal = GuestApprovalJournal(url: root.appending(path: "guest.json"))
        let scope = ConversationScope(pairingKey: "pair", hostID: "mac", sessionID: "t", transcriptIdentity: "live")
        let other = ConversationScope(pairingKey: "pair", hostID: "mac", sessionID: "t", transcriptIdentity: "changed")
        let pending = message("a")
        let approved = message("a", status: .approved)
        XCTAssertFalse(GuestApprovalJournal.Record(scope: scope, message: approved).permitsDelivery(to: scope))
        let transport = try GuestScript([.json([link([pending])]), .cancel])
        let links = GuestLinksStore(threadId: "t", client: .init(baseURL: base, bearerToken: "", transport: transport))
        await links.refresh()
        for target in [scope, other] {
            let sent = await journal.approve(pending, in: target, links: links, isCurrent: { true }) { _ in
                XCTFail("An unconfirmed review must not send")
                return true
            }
            XCTAssertFalse(sent)
        }
        await journal.refresh()
        XCTAssertEqual(journal.records, [.init(scope: scope, message: pending)])
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 2)
    }
}
