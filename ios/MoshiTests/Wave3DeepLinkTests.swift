import Foundation
import XCTest
@testable import Moshi

final class Wave3DeepLinkTests: XCTestCase {
    func testPageRoutesRoundTripAcrossAppSchemes() {
        let routes: [(MoshiDeepLink, String)] = [
            (.triage, "triage"), (.diagnostics, "diagnostics"), (.archived, "archived")
        ]
        for scheme in ["moshi", "moshi-dev", "moshi-dev2", "moshi-dev3"] {
            for (link, host) in routes {
                let url = link.url(scheme: scheme)
                XCTAssertEqual(url.absoluteString, "\(scheme)://\(host)")
                XCTAssertEqual(MoshiDeepLink.parse(url), link)
            }
        }
    }

    func testFileCitationRoundTripsWithOptionalFields() {
        let path = "/我的项目/My File + # & ? = %2F.swift"
        let routes: [MoshiDeepLink] = [
            .fileCitation(hostID: "mac+desk", path: path, line: 42),
            .fileCitation(hostID: "mac+desk", path: path, line: nil),
            .fileCitation(hostID: nil, path: path, line: 1),
            .fileCitation(hostID: nil, path: path, line: nil)
        ]
        for link in routes {
            let url = link.url(scheme: "moshi-dev3")
            XCTAssertEqual(url.host, "file")
            XCTAssertTrue(url.absoluteString.contains("%2B"))
            XCTAssertNil(url.fragment)
            XCTAssertEqual(MoshiDeepLink.parse(url), link, url.absoluteString)
        }
        let minimal = MoshiDeepLink.fileCitation(hostID: nil, path: "File.swift", line: nil)
        XCTAssertEqual(minimal.url(scheme: "moshi").absoluteString, "moshi://file?path=File.swift")
    }

    func testRejectsInvalidRoutes() throws {
        let invalid = [
            "moshi://file", "moshi://file?host=mac", "moshi://file?path=", "moshi://file?path",
            "moshi://file?path=a&line=-1", "moshi://file?path=a&line=0", "moshi://file?path=a&line=",
            "moshi://file?path=a&line=1.5", "moshi://file?path=a&line=9223372036854775808",
            "moshi://file?path=a&line=1&line=2", "moshi://file?path=a&path=b",
            "moshi://file?path=a&extra=1", "moshi://file/a?path=b",
            "moshi://triage?extra=1", "moshi://diagnostics/extra", "moshi://archived?extra=1"
        ]
        for string in invalid {
            XCTAssertNil(MoshiDeepLink.parse(try XCTUnwrap(URL(string: string))), string)
        }
    }
}
