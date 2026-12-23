import Foundation
import XCTest
@testable import Moshi

final class MoshiDeepLinkTests: XCTestCase {
    func testEveryRouteRoundTripsAcrossAllAppSchemes() {
        let routes: [MoshiDeepLink] = [
            .session(id: "session-1"), .pendingBoard,
            .dailyChat(id: nil, prompt: nil), .dailyChat(id: "chat-1", prompt: "继续"),
            .newTask(hostID: nil, worktreePath: nil, prompt: nil),
            .newTask(hostID: "host-1", worktreePath: "/Users/me/repo", prompt: "测试"),
            .usage, .incomingShare(id: nil), .incomingShare(id: "share-1"), .voicePrompt
        ]
        for scheme in ["moshi", "moshi-dev", "moshi-dev2", "moshi-dev3"] {
            for route in routes {
                let url = route.url(scheme: scheme)
                XCTAssertEqual(url.scheme, scheme)
                XCTAssertEqual(MoshiDeepLink.parse(url), route, url.absoluteString)
            }
        }
    }

    func testParsesCanonicalURLs() throws {
        let urls: [(String, MoshiDeepLink)] = [
            ("moshi-dev://session/my-session", .session(id: "my-session")),
            ("moshi-dev://board/waiting", .pendingBoard),
            ("moshi-dev://chat", .dailyChat(id: nil, prompt: nil)),
            ("moshi-dev://chat/chat-1?prompt=more%20please", .dailyChat(id: "chat-1", prompt: "more please")),
            ("moshi-dev://new?host=mac&path=/repo&prompt=", .newTask(hostID: "mac", worktreePath: "/repo", prompt: "")),
            ("moshi-dev://usage", .usage),
            ("moshi-dev://share", .incomingShare(id: nil)),
            ("moshi-dev://share/a-share", .incomingShare(id: "a-share")),
            ("moshi-dev://voice", .voicePrompt)
        ]
        for (string, expected) in urls {
            XCTAssertEqual(MoshiDeepLink.parse(try XCTUnwrap(URL(string: string))), expected, string)
        }
    }

    func testEscapesOnePathSegmentAndPreservesQueryText() {
        let id = "中文 /?#%+ %2F"
        let text = "第一行\n空格 + & = ? # % 🚀"
        let link = MoshiDeepLink.dailyChat(id: id, prompt: text)
        let url = link.url(scheme: "moshi-dev3")
        XCTAssertTrue(url.absoluteString.contains("%2F"))
        XCTAssertTrue(url.absoluteString.contains("%2B"))
        XCTAssertNil(url.fragment)
        XCTAssertEqual(MoshiDeepLink.parse(url), link)

        let task = MoshiDeepLink.newTask(hostID: "a&=b", worktreePath: "/我的项目/#a+b", prompt: text)
        XCTAssertEqual(MoshiDeepLink.parse(task.url()), task)
        let parentDots = MoshiDeepLink.incomingShare(id: "..")
        XCTAssertTrue(parentDots.url().absoluteString.hasSuffix("/%2E%2E"))
        XCTAssertEqual(MoshiDeepLink.parse(parentDots.url()), parentDots)
    }

    func testRejectsUnsupportedAndAmbiguousURLs() throws {
        let invalid = [
            "https://session/id", "moshi-dev4://voice", "moshi-dev:voice", "moshi-dev://unknown",
            "moshi-dev://session/", "moshi-dev://session/a/b", "moshi-dev://session//a",
            "moshi-dev://session?id=old&mac=paired-mac", "moshi-dev://session/a?mac=paired-mac",
            "moshi-dev://board/running", "moshi-dev://new/extra", "moshi-dev://usage/extra",
            "moshi-dev://share/a/b", "moshi-dev://voice/extra", "moshi-dev://user@voice",
            "moshi-dev://voice:123", "moshi-dev://voice#fragment", "moshi-dev://chat?prompt",
            "moshi-dev://chat?prompt=one&prompt=two", "moshi-dev://new?host=one&host=two"
        ]
        for string in invalid {
            XCTAssertNil(MoshiDeepLink.parse(try XCTUnwrap(URL(string: string))), string)
        }
    }

    func testSelectsRegisteredAppSchemeAndFallsBackToMoshiDev() {
        XCTAssertEqual(MoshiDeepLink.appURLScheme(from: [
            ["CFBundleURLSchemes": ["unrelated"]], ["CFBundleURLSchemes": ["MOSHI-DEV2", "moshi"]]
        ]), "moshi-dev2")
        XCTAssertEqual(MoshiDeepLink.appURLScheme(from: nil), "moshi-dev")
        XCTAssertEqual(MoshiDeepLink.appURLScheme(from: [["CFBundleURLSchemes": ["other"]]]), "moshi-dev")
        XCTAssertEqual(MoshiDeepLink.usage.url(scheme: "invalid scheme").scheme, MoshiDeepLink.currentAppURLScheme())
    }
}
