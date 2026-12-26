import SwiftUI
import MoshiCore
import XCTest
@testable import Moshi

@MainActor final class W09ParsingTests: XCTestCase {
    func testRouteRecognitionAndMalformedLinks() throws {
        for value in ["elo://anything", "https://example.org/new/", "http://example.org/threads/dev/t/"] {
            XCTAssertTrue(PromptLinkParser.canClaim(try XCTUnwrap(URL(string: value))))
        }
        for value in ["relative", "mailto:test@example.org", "https://example.org/other", "https://example.org/threads/t"] {
            XCTAssertFalse(PromptLinkParser.canClaim(try XCTUnwrap(URL(string: value))))
        }
        let bad: [(String, PromptLinkError)] = [
            ("new", .invalidURL), ("elo:new", .invalidURL), ("elo://new:80?prompt=x", .invalidURL),
            ("https:///new?prompt=x", .invalidURL), ("http://me@site/new?prompt=x", .invalidURL),
            ("file:///new", .unsupportedScheme("file")), ("elo:///new", .invalidRoute),
            ("elo://threads/./t?prompt=x", .invalidRoute), ("elo://threads/e/%0A?prompt=x", .invalidRoute),
            ("elo://threads/%00/t?prompt=x", .invalidRoute), ("elo://new", .missingPromptAndPR),
            ("elo://new?prompt=++&repo=org/project", .missingPromptAndPR),
            ("elo://new?pr=org/repo/000", .untrustedPRReference),
            ("elo://new?repo=owner/..&prompt=hi", .untrustedRepoReference),
            ("elo://new?prompt=" + String(repeating: "x", count: 8001), .promptTooLong(count: 8001, limit: 8000)),
        ]
        for (raw, error) in bad {
            XCTAssertEqual(PromptLinkParser.parse(raw), .failure(error), String(raw.prefix(80)))
            XCTAssertFalse(try XCTUnwrap(error.errorDescription).isEmpty)
        }
    }

    func testForgeMarkersPortsAndNestedProjects() throws {
        for pr in ["org/project/001", "https://github.com:443/org/project/pull/1/",
                   "http://codeberg.org:80/org/project/pulls/2", "https://bitbucket.org/org/project/pull-requests/3",
                   "https://gitlab.com/org/sub/project/-/merge_requests/4", "https://forge.test:8443/org/sub/project/pulls/5"] {
            let result = try PromptLinkParser.parse("elo://new?pr=\(pr)", extraAllowedHosts: [" ", " FORGE.TEST:8443\n"]).get()
            XCTAssertEqual(result.prefillPromptText, "PR: \(pr)")
            XCTAssertNil(result.prompt)
        }
        for pr in ["https://github.com/o/sub/p/pull/1", "https://github.com/o/p/issues/1",
                   "https://github.com/o/p/pull/0", "https://gitlab.com/group/merge_requests/2",
                   "https://github.com:444/o/p/pull/1", "https://user@github.com/o/p/pull/1"] {
            XCTAssertEqual(PromptLinkParser.parse("elo://new?pr=\(pr)"), .failure(.untrustedPRReference))
        }
        for repo in ["https://github.com/", "https://gitlab.com/group", "https://github.com/group/sub/project", "org//project"] {
            XCTAssertEqual(PromptLinkParser.parse("elo://new?prompt=test&repo=\(repo)"), .failure(.untrustedRepoReference))
        }
    }

    func testDecodedQueryPreservesPlusEqualsFirstValuesAndUnicode() throws {
        let raw = "elo://threads/dev%20team/thread%2B1/?prompt=a%2Bb+c=d%20%F0%9F%8D%8E&prompt=ignore&model=m&model=x" +
            "&provider=codex&repo=org/pr%25E2%2580%258Boject&pr=org/project/2&flag&=value&YoLO=1&AutoSend=1"
        let result = try PromptLinkParser.parse(raw).get()
        XCTAssertEqual(result.environmentId, "dev team")
        XCTAssertEqual(result.threadId, "thread+1")
        XCTAssertEqual(result.model, "m")
        XCTAssertEqual(result.provider, "codex")
        XCTAssertEqual(result.strippedCharCount, 1)
        XCTAssertEqual(result.warnings.count, 2)
        XCTAssertEqual(result.prefillPromptText, "Repo: org/project\nPR: org/project/2\n\na+b c=d 🍎")
        let limit = String(repeating: "汉", count: PromptLinkParser.maxPromptChars)
        XCTAssertEqual(try PromptLinkParser.parse("elo://new?prompt=" + limit).get().prompt, limit)
    }

    func testBannerShowsReviewWarningsThenRejectionAndClearsOnDismiss() throws {
        let inbox = PromptLinkInbox()
        func height() throws -> CGFloat {
            let banner = PendingPromptLinkBanner(inbox: inbox).environment(WorkspaceStore()).frame(width: 360)
            return try XCTUnwrap(ImageRenderer(content: banner).uiImage).size.height
        }
        XCTAssertTrue(inbox.handle(try XCTUnwrap(URL(string: "elo://new?prompt=ok"))))
        let simple = try height()
        XCTAssertGreaterThan(simple, 0)
        XCTAssertTrue(inbox.handle(try XCTUnwrap(URL(string: "elo://threads/e/t?prompt=ok%E2%80%8B&yolo=true"))))
        XCTAssertGreaterThan(try height(), simple)
        XCTAssertFalse(inbox.handle(try XCTUnwrap(URL(string: "https://example.org/docs"))))
        XCTAssertEqual(inbox.pendingDraft?.prefillPromptText, "ok")
        XCTAssertTrue(inbox.handle(try XCTUnwrap(URL(string: "elo://new"))))
        XCTAssertNil(inbox.pendingDraft)
        XCTAssertEqual(inbox.lastRejectionMessage, PromptLinkError.missingPromptAndPR.localizedDescription)
        XCTAssertGreaterThan(try height(), 0)
        inbox.dismiss()
        XCTAssertNil(inbox.lastRejectionMessage)
        XCTAssertNil(inbox.pendingDraft)
    }

    func testAttachmentsPreservePunctuationAfterClosingQuotesAndRejectNamelessUploads() {
        let prefix = "~/.moshi/uploads/"
        let name = "file 1.png"
        let empty = prefix + UUID().uuidString + "-"
        let result = SessionAttachmentParser.parse("图 '\(prefix)\(name)', 看 \"\(prefix)\(name)\"! \(empty)")
        XCTAssertEqual(result.cleanText, "图, 看! \(empty)")
        XCTAssertEqual(result.attachments, [.init(rawPath: prefix + name, fileName: name, isImage: true)])
        let quoted = "'\(prefix)\(name)'"
        let first = SessionPendingAttachment(fileName: name, quotedPath: quoted, isImage: true)
        let second = SessionPendingAttachment(fileName: name, quotedPath: quoted, isImage: true)
        XCTAssertNotEqual(first.id, second.id)
        XCTAssertNil(first.thumbnail)
        let composed = SessionAttachmentParser.compose(draft: "\n check  ", quotedPaths: [first.quotedPath, second.quotedPath])
        XCTAssertEqual(SessionAttachmentParser.parse(composed), .init(cleanText: "check", attachments: result.attachments))
    }
}
