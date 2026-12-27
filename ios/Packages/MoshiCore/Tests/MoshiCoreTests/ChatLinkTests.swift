import Foundation
import Testing
@testable import MoshiCore

struct ChatLinkTests {
    @Test func parsesAddressesAndKeepsLogicalPaths() throws {
        let url = try #require(ChatLink.browserURL("3000/docs/a%2Fb?k=x%2By#install"))
        #expect(ChatLink(url: url) == .localWeb(url, port: 3000))
        #expect(url.absoluteString == "http://localhost:3000/docs/a%2Fb?k=x%2By#install")
        let loopback = try #require(URL(string: "http://127.0.0.1:59361"))
        #expect(ChatLink.replacingOrigin(of: url, with: loopback)?.absoluteString == "http://127.0.0.1:59361/docs/a%2Fb?k=x%2By#install")
        for address in ["127.0.0.1:5173", "http://[::1]:8080", "http://build.local:8080", "http://0.0.0.0:8000"] {
            let target = try #require(ChatLink.browserURL(address))
            #expect(ChatLink(url: target) == .localWeb(target, port: try #require(target.port)))
        }
        let publicURL = try #require(ChatLink.browserURL("https://example.com/docs/readme.md"))
        #expect(ChatLink(url: publicURL) == .publicWeb(publicURL))
        #expect(ChatLink.browserURL("javascript:alert(1)") == nil)
        #expect(ChatLink.browserURL("http://localhost:65536") == nil)
        #expect(ChatLink.browserURL("https://user:pass@example.com") == nil)
        #expect(ChatLink.browserURL("file:///work/readme.md") == nil)
    }

    @Test func classifiesHTTPIntranetDestinations() throws {
        for host in ["10.1.1.1", "172.16.1.1", "172.31.1.1", "192.168.1.1", "100.64.0.1", "100.127.1.1",
                     "[fc00::1]", "fdab::2", "fe80::1%en0", "febf::1", "build.local", "wiki.INTERNAL.", "docs.lan", "web"] {
            #expect(ChatLink.isPrivateOrIntranetHost(host), "\(host)")
        }
        for host in ["172.15.1.1", "172.32.1.1", "100.63.1.1", "100.128.1.1", "example.com", "fec0::1", "2001:db8::1"] {
            #expect(!ChatLink.isPrivateOrIntranetHost(host), "\(host)")
        }
        let url = try #require(ChatLink.browserURL("http://example.com:8000"))
        #expect(ChatLink(url: url)?.usesHostTunnel(selectedHost: "EXAMPLE.COM.") == true)
        #expect(ChatLink(url: url)?.usesHostTunnel(selectedHost: "other.example.com") == false)
        let httpsURL = try #require(ChatLink.browserURL("https://example.com/docs"))
        #expect(ChatLink(url: httpsURL)?.usesHostTunnel(selectedHost: "example.com") == false)
    }

    @Test func longMarkdownKeepsExplicitLinksAndFileAnchors() throws {
        let links = "[总结](file:///Users/dev/My%20Files/每日 总结.MD#L10-L20) [notes](file:///tmp/notes.md:42) [site](https://example.com/docs)"
        let long = String(repeating: "Paragraph text. ", count: 650) + links
        let text = ChatLink.markdownText(long)
        let urls = text.runs.compactMap(\.link)
        #expect(urls.count == 3)
        let file = try #require(urls.first)
        #expect(ChatLink(url: file) == .file("/Users/dev/My Files/每日 总结.MD"))
        #expect(ChatLink.fileLine(in: file) == 10)
        let citations = FileCitationParser.extract(from: links)
        #expect(citations.map(\.path) == ["/Users/dev/My Files/每日 总结.MD", "/tmp/notes.md"])
        #expect(citations.map(\.startLine) == [10, 42])
        #expect(citations.first?.endLine == 20)
        let standalone = ChatLink.markdownText("report.HTM ./PLAN.MD")
        #expect(standalone.runs.compactMap(\.link).count == 2)
        let direct = try #require(URL(string: "file:///tmp/notes.md#L10-L20"))
        #expect(ChatLink(url: direct) == .file("/tmp/notes.md"))
        let fragment = try #require(URL(string: "file:///tmp/manual.html#intro"))
        #expect(ChatLink(url: fragment) == .file("/tmp/manual.html"))
        let query = try #require(URL(string: "file:///tmp/manual.html?v=1"))
        #expect(ChatLink(url: query) == .file("/tmp/manual.html"))
        let escapedParen = ChatLink.markdownText("[note](file:///tmp/report%29.md) [Manual](file:///tmp/manual.html#intro)")
        let parenLinks = escapedParen.runs.compactMap(\.link).compactMap(ChatLink.init(url:))
        #expect(parenLinks == [.file("/tmp/report).md"), .file("/tmp/manual.html")])
    }

    @Test func linkifiesMarkdownAndBareTargetsWithoutChangingCodeEmphasis() {
        let text = ChatLink.markdownText("""
        [plan](docs/plan.md) [absolute](/work/readme.md) [file](file:///tmp/a%20b.md).
        **Guide**: https://example.com/guide_(v2), http://[::1]:3000/docs.
        Open `src/component.ts:42`, ./README.md and `SELECT 1`.
        """)
        let links = text.runs.compactMap { run -> (String, ChatLink)? in
            guard let url = run.link, let link = ChatLink(url: url) else { return nil }
            return (String(text[run.range].characters), link)
        }
        #expect(links.map { $0.0 } == ["plan", "absolute", "file", "https://example.com/guide_(v2)", "http://[::1]:3000/docs", "src/component.ts:42", "./README.md"])
        #expect(links.compactMap { if case .file(let path) = $0.1 { path } else { nil } }
                == ["docs/plan.md", "/work/readme.md", "/tmp/a b.md", "src/component.ts:42", "./README.md"])
        #expect(text.runs.contains { run in
            run.inlinePresentationIntent?.contains(.code) == true && String(text[run.range].characters) == "SELECT 1" && run.link == nil
        })
    }

    @Test func rendersCJKBoldAdjacentToPunctuationAndInlineCodeWithoutRawAsterisks() {
        let rendered = ChatLink.markdownText("· **iOS 端会话聊天（`SessionChatView`）**目前只走 `mobile:session-approval`")
        let plain = String(rendered.characters)
        #expect(!plain.contains("**"))
        #expect(plain == "· iOS 端会话聊天（SessionChatView）目前只走 mobile:session-approval")
        #expect(rendered.runs.contains { run in
            run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true
                && String(rendered[run.range].characters).contains("iOS 端会话聊天")
        })
        #expect(rendered.runs.contains { run in
            run.inlinePresentationIntent?.contains(.code) == true
                && run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true
                && String(rendered[run.range].characters) == "SessionChatView"
        })
        #expect(rendered.runs.contains { run in
            run.inlinePresentationIntent?.contains(.stronglyEmphasized) != true
                && String(rendered[run.range].characters).contains("目前只走")
        })

        // Escaped asterisks and code spans must remain untouched.
        let codeAndEscaped = ChatLink.markdownText(#"Literal `**（code）**文` and \*\*（escaped）\*\*文"#)
        #expect(String(codeAndEscaped.characters).contains("**（code）**"))
        #expect(String(codeAndEscaped.characters).contains("**（escaped）**文"))
    }
}
