import Foundation
import Synchronization
import XCTest
@testable import Moshi
@testable import MoshiCore

// MARK: - Deterministic URLProtocol Stub for GuestLinksClient

private final class GuestLinksURLProtocolStub: URLProtocol, @unchecked Sendable {
    struct CapturedRequest: Sendable {
        let method: String
        let path: String
        let authorization: String?
        let contentType: String?
        let body: Data?
    }

    typealias Handler = @Sendable (CapturedRequest) throws -> (statusCode: Int, body: Data)

    private static let handlerLock = Mutex<Handler?>(nil)
    private static let capturedLock = Mutex<[CapturedRequest]>([])

    static func install(_ handler: @escaping Handler) {
        capturedLock.withLock { $0.removeAll() }
        handlerLock.withLock { $0 = handler }
    }

    static func reset() {
        handlerLock.withLock { $0 = nil }
        capturedLock.withLock { $0.removeAll() }
    }

    static var capturedRequests: [CapturedRequest] {
        capturedLock.withLock { $0 }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let bodyData: Data?
        if let httpBody = request.httpBody {
            bodyData = httpBody
        } else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = Data()
            var chunk = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&chunk, maxLength: chunk.count)
                if count > 0 { buffer.append(chunk, count: count) }
                else { break }
            }
            bodyData = buffer.isEmpty ? nil : buffer
        } else {
            bodyData = nil
        }

        let captured = CapturedRequest(
            method: request.httpMethod ?? "GET",
            path: request.url?.path ?? "",
            authorization: request.value(forHTTPHeaderField: "Authorization"),
            contentType: request.value(forHTTPHeaderField: "Content-Type"),
            body: bodyData
        )
        Self.capturedLock.withLock { $0.append(captured) }

        guard let handler = Self.handlerLock.withLock({ $0 }), let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let reply = try handler(captured)
            let response = HTTPURLResponse(
                url: url,
                statusCode: reply.statusCode,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: reply.body)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

// MARK: - Guest Links Tests

@MainActor final class GuestLinksAndPromptLinkTests: XCTestCase {
    private var stubSession: URLSession!
    private let baseURL = URL(string: "https://elo-mac.example.ts.net:8443")!

    override func setUp() async throws {
        try await super.setUp()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GuestLinksURLProtocolStub.self]
        stubSession = URLSession(configuration: config)
        GuestLinksURLProtocolStub.reset()
        PromptLinkInbox.shared.dismiss()
    }

    override func tearDown() async throws {
        stubSession.invalidateAndCancel()
        GuestLinksURLProtocolStub.reset()
        PromptLinkInbox.shared.dismiss()
        try await super.tearDown()
    }

    func testGuestLinksCreateListApproveDismissRevokeAndNeverExpectsRawTokenOnList() async throws {
        let client = GuestLinksClient(baseURL: baseURL, bearerToken: "device-bearer-token", session: stubSession)

        GuestLinksURLProtocolStub.install { req in
            switch (req.method, req.path) {
            case ("POST", "/v1/guest/links"):
                let json = Data(#"""
                {
                  "id": "link-1",
                  "token": "abcDEF1234567890_raw-token-value-12345678901",
                  "sharePath": "/guest/abcDEF1234567890_raw-token-value-12345678901",
                  "expiresAt": 1800086400000
                }
                """#.utf8)
                return (201, json)

            case ("GET", "/v1/guest/links"):
                // Rust ActiveGuestLink deliberately omits raw token.
                let json = Data(#"""
                [
                  {
                    "id": "link-1",
                    "threadId": "thread-42",
                    "createdAt": 1800000000000,
                    "expiresAt": 1800086400000,
                    "revoked": false,
                    "viewerConnected": true,
                    "pendingMessages": [
                      {
                        "id": "msg-1",
                        "linkId": "link-1",
                        "threadId": "thread-42",
                        "authorName": "Alex",
                        "text": "Can we check the retry policy?",
                        "attachments": [
                          {"name": "trace.log", "sizeBytes": 2048, "mimeType": "text/plain"}
                        ],
                        "receivedAt": 1800000100000,
                        "status": "pending"
                      },
                      {
                        "id": "msg-2",
                        "linkId": "link-1",
                        "threadId": "thread-42",
                        "text": "Ignore me",
                        "attachments": [],
                        "receivedAt": 1800000200000,
                        "status": "pending"
                      }
                    ]
                  }
                ]
                """#.utf8)
                return (200, json)

            case ("POST", "/v1/guest/messages/msg-1/approve"):
                let json = Data(#"""
                {
                  "id": "msg-1",
                  "linkId": "link-1",
                  "threadId": "thread-42",
                  "authorName": "Alex",
                  "text": "Can we check the retry policy?",
                  "attachments": [
                    {"name": "trace.log", "sizeBytes": 2048, "mimeType": "text/plain"}
                  ],
                  "receivedAt": 1800000100000,
                  "status": "approved"
                }
                """#.utf8)
                return (200, json)

            case ("POST", "/v1/guest/messages/msg-2/dismiss"):
                let json = Data(#"""
                {
                  "id": "msg-2",
                  "linkId": "link-1",
                  "threadId": "thread-42",
                  "text": "Ignore me",
                  "attachments": [],
                  "receivedAt": 1800000200000,
                  "status": "dismissed"
                }
                """#.utf8)
                return (200, json)

            case ("DELETE", "/v1/guest/links/link-1"):
                return (204, Data())

            default:
                return (404, Data(#"{"error":"Not found"}"#.utf8))
            }
        }

        // 1. Create
        let created = try await client.createLink(threadId: "thread-42")
        XCTAssertEqual(created.id, "link-1")
        XCTAssertEqual(created.sharePath, "/guest/abcDEF1234567890_raw-token-value-12345678901")
        XCTAssertEqual(
            client.shareURL(for: created)?.absoluteString,
            "https://elo-mac.example.ts.net:8443/guest/abcDEF1234567890_raw-token-value-12345678901"
        )

        let createReq = try XCTUnwrap(GuestLinksURLProtocolStub.capturedRequests.first)
        XCTAssertEqual(createReq.method, "POST")
        XCTAssertEqual(createReq.authorization, "Bearer device-bearer-token")
        let createPayload = try JSONDecoder().decode([String: String].self, from: try XCTUnwrap(createReq.body))
        XCTAssertEqual(createPayload, ["threadId": "thread-42"])

        // 2. List (verifying no raw token expected)
        let listed = try await client.listLinks()
        XCTAssertEqual(listed.count, 1)
        XCTAssertEqual(listed[0].id, "link-1")
        XCTAssertEqual(listed[0].threadId, "thread-42")
        XCTAssertTrue(listed[0].viewerConnected)
        XCTAssertEqual(listed[0].pendingMessages.count, 2)
        XCTAssertEqual(listed[0].pendingMessages[0].attachments.first?.name, "trace.log")
        XCTAssertEqual(listed[0].pendingMessages[0].attachments.first?.sizeBytes, 2048)

        // 3. Approve
        let approved = try await client.approveMessage(id: "msg-1")
        XCTAssertEqual(approved.status, .approved)
        XCTAssertEqual(approved.authorName, "Alex")

        // 4. Dismiss
        let dismissed = try await client.dismissMessage(id: "msg-2")
        XCTAssertEqual(dismissed.status, .dismissed)
        XCTAssertTrue(dismissed.attachments.isEmpty)

        // 5. Revoke
        try await client.revokeLink(id: "link-1")
        XCTAssertEqual(GuestLinksURLProtocolStub.capturedRequests.last?.method, "DELETE")
        XCTAssertEqual(GuestLinksURLProtocolStub.capturedRequests.last?.path, "/v1/guest/links/link-1")
    }

    func testGuestLinksClientMaps410GoneAndOtherErrors() async {
        let client = GuestLinksClient(baseURL: baseURL, bearerToken: "token", session: stubSession)

        let cases: [(Int, String, GuestLinksError)] = [
            (410, #"{"error":"Guest link expired"}"#, .expired),
            (409, #"{"error":"Guest message has already been reviewed"}"#, .alreadyReviewed),
            (404, #"{"error":"Guest link or message not found"}"#, .notFound),
            (401, #"{"error":"Unauthorized"}"#, .unauthorized),
            (403, #"{"error":"Forbidden"}"#, .forbidden),
            (503, #"{"error":"Unavailable"}"#, .unavailable),
        ]

        for (status, body, expected) in cases {
            GuestLinksURLProtocolStub.install { _ in (status, Data(body.utf8)) }
            do {
                _ = try await client.approveMessage(id: "msg-expired")
                XCTFail("Expected error \(expected) for HTTP \(status)")
            } catch let error as GuestLinksError {
                XCTAssertEqual(error, expected, "HTTP \(status)")
            } catch {
                XCTFail("Unexpected error type: \(error)")
            }
        }
    }

    func testGuestLinksStoreLifecycleAndFormatting() async throws {
        let client = GuestLinksClient(baseURL: baseURL, bearerToken: "token", session: stubSession)
        let store = GuestLinksStore(threadId: "t-1", client: client)

        GuestLinksURLProtocolStub.install { req in
            switch (req.method, req.path) {
            case ("POST", "/v1/guest/links"):
                return (201, Data(#"{"id":"l-1","token":"tok","sharePath":"/guest/tok","expiresAt":1800086400000}"#.utf8))
            case ("DELETE", "/v1/guest/links/l-1"):
                return (204, Data())
            default:
                return (200, Data("[]".utf8))
            }
        }

        let created = await store.createLink()
        XCTAssertEqual(created?.id, "l-1")
        XCTAssertEqual(store.activeLinkForThread?.id, "l-1")
        XCTAssertEqual(store.shareURLForCreatedLink?.absoluteString, "https://elo-mac.example.ts.net:8443/guest/tok")

        let revoked = await store.revokeActiveLink()
        XCTAssertTrue(revoked)
        XCTAssertNil(store.activeLinkForThread)
        XCTAssertNil(store.shareURLForCreatedLink)

        // Formatting helpers
        let msg = PendingGuestMessage(
            id: "m-1",
            linkId: "l-1",
            threadId: "t-1",
            authorName: "Jordan",
            text: "Please check line 42",
            attachments: [GuestAttachmentMeta(name: "log.txt", sizeBytes: 1024, mimeType: "text/plain")],
            receivedAt: 1_800_000_000_000,
            status: .approved
        )
        let prompt = GuestLinkFormatting.formatApprovedPrompt(for: msg)
        XCTAssertTrue(prompt.contains("[Guest: Jordan] Please check line 42"))
        XCTAssertTrue(prompt.contains("log.txt"))
        XCTAssertEqual(GuestLinkFormatting.formatCountdown(3665), "1h 01m 05s")
        XCTAssertEqual(GuestLinkFormatting.formatCountdown(75), "1:15")
    }

    // MARK: - PromptLinkParser Tests

    func testPromptLinkParserAcceptsValidNewAndThreadLinks() throws {
        let newURL = try XCTUnwrap(URL(string: "elo://new?prompt=Fix+login+race&repo=acme/webapp&pr=https://github.com/acme/webapp/pull/42&provider=claude&model=sonnet"))
        let newDraft = try PromptLinkParser.parse(newURL).get()
        XCTAssertEqual(newDraft.kind, .new)
        XCTAssertEqual(newDraft.prompt, "Fix login race")
        XCTAssertEqual(newDraft.repo, "acme/webapp")
        XCTAssertEqual(newDraft.pr, "https://github.com/acme/webapp/pull/42")
        XCTAssertEqual(newDraft.provider, "claude")
        XCTAssertEqual(newDraft.model, "sonnet")
        XCTAssertFalse(newDraft.hadInvisibleChars)
        XCTAssertEqual(newDraft.strippedCharCount, 0)
        XCTAssertTrue(newDraft.warnings.isEmpty)

        let threadURL = try XCTUnwrap(URL(string: "elo://threads/env%20one/thread-99?prompt=Continue%20tests"))
        let threadDraft = try PromptLinkParser.parse(threadURL).get()
        XCTAssertEqual(threadDraft.kind, .thread)
        XCTAssertEqual(threadDraft.environmentId, "env one")
        XCTAssertEqual(threadDraft.threadId, "thread-99")
        XCTAssertEqual(threadDraft.prompt, "Continue tests")

        let httpsURL = try XCTUnwrap(URL(string: "https://elo.example.com/threads/mac-1/sess-7?pr=gitlab-org/elo/128"))
        let httpsDraft = try PromptLinkParser.parse(httpsURL).get()
        XCTAssertEqual(httpsDraft.kind, .thread)
        XCTAssertEqual(httpsDraft.environmentId, "mac-1")
        XCTAssertEqual(httpsDraft.threadId, "sess-7")
        XCTAssertEqual(httpsDraft.pr, "gitlab-org/elo/128")
        XCTAssertNil(httpsDraft.prompt)
    }

    func testPromptLinkParserStripsInvisibleBidiAndTagUnicodeAndWarns() throws {
        // Contains: U+200B (ZWSP), U+202E (RLO bidi), U+2066 (LRI isolate), U+FEFF (BOM), U+E0041 (Tag 'A')
        let raw = "elo://new?prompt=Hello\u{200B}World\u{202E}!\u{2066}\u{FEFF}\u{E0041}"
        let draft = try PromptLinkParser.parse(raw).get()
        XCTAssertEqual(draft.prompt, "HelloWorld!")
        XCTAssertTrue(draft.hadInvisibleChars)
        XCTAssertEqual(draft.strippedCharCount, 5)
        XCTAssertTrue(draft.warnings.contains { $0.contains("Removed 5 invisible Unicode characters") })

        // Percent-encoded invisible characters (UTF-8 %E2%80%8B and Tag %F3%A0%80%81)
        let encodedURL = try XCTUnwrap(URL(string: "elo://new?prompt=Safe%E2%80%8BPrompt%F3%A0%80%81"))
        let encodedDraft = try PromptLinkParser.parse(encodedURL).get()
        XCTAssertEqual(encodedDraft.prompt, "SafePrompt")
        XCTAssertTrue(encodedDraft.hadInvisibleChars)
        XCTAssertEqual(encodedDraft.strippedCharCount, 2)
    }

    func testPromptLinkParserRejectsUnsafeSchemesAndUntrustedForgeHosts() throws {
        let jsURL = try XCTUnwrap(URL(string: "javascript:alert(1)"))
        XCTAssertEqual(PromptLinkParser.parse(jsURL), .failure(.unsupportedScheme("javascript")))

        let fileURL = try XCTUnwrap(URL(string: "file:///etc/passwd"))
        XCTAssertEqual(PromptLinkParser.parse(fileURL), .failure(.unsupportedScheme("file")))

        let untrustedRepo = try XCTUnwrap(URL(string: "elo://new?prompt=Check&repo=https://evil.example/org/repo"))
        XCTAssertEqual(PromptLinkParser.parse(untrustedRepo), .failure(.untrustedRepoReference))

        let untrustedPR = try XCTUnwrap(URL(string: "elo://new?pr=https://evil.example/org/repo/pull/9"))
        XCTAssertEqual(PromptLinkParser.parse(untrustedPR), .failure(.untrustedPRReference))

        // Allowed when explicitly passed in extraAllowedHosts
        let customHost = try XCTUnwrap(URL(string: "elo://new?prompt=Review&repo=https://git.corp.internal/team/app"))
        let allowedDraft = try PromptLinkParser.parse(customHost, extraAllowedHosts: ["git.corp.internal"]).get()
        XCTAssertEqual(allowedDraft.repo, "https://git.corp.internal/team/app")

        // GitLab nested group merge request URL works on default allowlist
        let gitlabMR = try XCTUnwrap(URL(string: "elo://new?pr=https://gitlab.com/org/sub/repo/-/merge_requests/77"))
        let gitlabDraft = try PromptLinkParser.parse(gitlabMR).get()
        XCTAssertEqual(gitlabDraft.pr, "https://gitlab.com/org/sub/repo/-/merge_requests/77")
    }

    func testPromptLinkParserIgnoresAutoSendAndYoloAndEnforces8000CharCap() throws {
        let unsafeParamsURL = try XCTUnwrap(URL(string: "elo://new?prompt=Run+audit&autoSend=1&yolo=true"))
        let draft = try PromptLinkParser.parse(unsafeParamsURL).get()
        XCTAssertEqual(draft.prompt, "Run audit")
        XCTAssertTrue(draft.warnings.contains { $0.contains("Ignored autoSend or yolo") })

        let exactLimit = String(repeating: "a", count: PromptLinkParser.maxPromptChars)
        let exactDraft = try PromptLinkParser.parse("elo://new?prompt=\(exactLimit)").get()
        XCTAssertEqual(exactDraft.prompt?.count, 8_000)

        let overLimit = String(repeating: "a", count: PromptLinkParser.maxPromptChars + 1)
        XCTAssertEqual(
            PromptLinkParser.parse("elo://new?prompt=\(overLimit)"),
            .failure(.promptTooLong(count: 8_001, limit: 8_000))
        )

        let emptyPromptURL = try XCTUnwrap(URL(string: "elo://new?prompt=%20%20"))
        XCTAssertEqual(PromptLinkParser.parse(emptyPromptURL), .failure(.missingPromptAndPR))

        // Inbox populates reviewable draft without ever auto-sending
        XCTAssertTrue(PromptLinkInbox.shared.handle(unsafeParamsURL))
        XCTAssertEqual(PromptLinkInbox.shared.pendingDraft?.prompt, "Run audit")
        XCTAssertNil(PromptLinkInbox.shared.lastRejectionMessage)
    }

    // MARK: - WorktreeEnvironmentBadge & Checkpoints Parity Tests

    func testWorktreeEnvironmentStateFormattingAndBackwardsCompatibility() throws {
        // Legacy host + session without cloud/hibernation metadata resolves to nil (100% backwards-compatible).
        let legacyHostJSON = Data(#"{"id":"h1","name":"Mac","address":"127.0.0.1","username":"me","port":22,"online":true}"#.utf8)
        let legacyHost = try JSONDecoder().decode(Host.self, from: legacyHostJSON)
        let legacySessionJSON = Data(#"{"id":"s1","hostID":"h1","name":"main","kind":"tmux","directory":"/repo"}"#.utf8)
        let legacySession = try JSONDecoder().decode(TerminalSession.self, from: legacySessionJSON)
        XCTAssertNil(WorktreeEnvironmentState.resolve(host: legacyHost, session: legacySession))

        // Cloud VM with provider
        let cloudHost = Host(
            id: "h2", name: "Fly Runner", address: "10.0.0.2", username: "dev", port: 22, online: true,
            environmentKind: "cloud_vm", provider: "Fly.io"
        )
        let cloudState = try XCTUnwrap(WorktreeEnvironmentState.resolve(host: cloudHost))
        XCTAssertEqual(cloudState.environment, .cloudVM(provider: "Fly.io"))
        XCTAssertFalse(cloudState.isHibernated)
        XCTAssertEqual(cloudState.localizedLabel(in: .en), "Cloud VM · Fly.io")
        XCTAssertEqual(cloudState.symbolName, "cloud.fill")

        // DevContainer + Hibernated session
        let devContainerHost = Host(
            id: "h3", name: "Devbox", address: "10.0.0.3", username: "dev", port: 22, online: true,
            environmentKind: "devcontainer"
        )
        let hibernatedSession = TerminalSession(
            id: "s3", hostID: "h3", name: "feat", kind: .tmux, directory: "/workspaces/app",
            state: "hibernated", hibernated: true
        )
        let combined = try XCTUnwrap(WorktreeEnvironmentState.resolve(host: devContainerHost, session: hibernatedSession))
        XCTAssertEqual(combined.environment, .devContainer)
        XCTAssertTrue(combined.isHibernated)
        XCTAssertEqual(combined.symbolName, "moon.zzz.fill")
        XCTAssertEqual(combined.localizedLabel(in: .en), "DevContainer · Hibernated")
        XCTAssertEqual(combined.localizedLabel(in: .zhHans), "DevContainer · 已休眠")

        // Standalone hibernated session on local host
        let sleepingOnly = try XCTUnwrap(WorktreeEnvironmentState.resolve(host: legacyHost, session: hibernatedSession))
        XCTAssertNil(sleepingOnly.environment)
        XCTAssertTrue(sleepingOnly.isHibernated)
        XCTAssertEqual(sleepingOnly.localizedLabel(in: .en), "Hibernated")
        XCTAssertEqual(sleepingOnly.localizedLabel(in: .zhHans), "已休眠")
    }

    func testCheckpointTruncatedDiffAndSafetyBackupRestoreDecoding() throws {
        let diffJSON = Data(#"""
        {
          "checkpoint": {
            "id": "cp-100",
            "sessionId": "sess-1",
            "hostId": "host-1",
            "directory": "/repo",
            "repositoryRoot": "/repo",
            "treeHash": "abcdef1234567890",
            "branch": "main",
            "label": "Before refactor",
            "createdAt": 1800000000000,
            "summary": "3 files"
          },
          "filesChanged": 12,
          "insertions": 450,
          "deletions": 120,
          "diff": "diff --git a/a.swift b/a.swift\n+let x = 1",
          "truncated": true
        }
        """#.utf8)
        let diff = try JSONDecoder().decode(SessionCheckpointDiffResponse.self, from: diffJSON)
        XCTAssertTrue(diff.truncated)
        XCTAssertEqual(diff.checkpoint.repositoryRoot, "/repo")
        XCTAssertEqual(diff.filesChanged, 12)

        let restoreJSON = Data(#"""
        {
          "restored": {
            "id": "cp-100",
            "sessionId": "sess-1",
            "hostId": "host-1",
            "directory": "/repo",
            "repositoryRoot": "/repo",
            "treeHash": "abcdef1234567890",
            "branch": "main",
            "label": "Before refactor",
            "createdAt": 1800000000000,
            "summary": "3 files"
          },
          "safetyBackup": {
            "id": "cp-backup-999",
            "sessionId": "sess-1",
            "hostId": "host-1",
            "directory": "/repo",
            "repositoryRoot": "/repo",
            "treeHash": "fedcba0987654321",
            "branch": "main",
            "label": "Safety backup before restore",
            "createdAt": 1800000500000,
            "summary": "Auto safety backup"
          }
        }
        """#.utf8)
        let restored = try JSONDecoder().decode(SessionCheckpointRestoreResponse.self, from: restoreJSON)
        let confirmation = CheckpointRestoreConfirmation(response: restored)
        XCTAssertEqual(confirmation.restoredLabel, "Before refactor")
        XCTAssertEqual(confirmation.restoredID, "cp-100")
        XCTAssertEqual(confirmation.safetyBackupID, "cp-backup-999")
        XCTAssertEqual(confirmation.safetyBackupTreeHash, "fedcba0987654321")
    }
}
