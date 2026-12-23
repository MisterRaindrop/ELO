import Foundation
import Testing
@testable import MoshiCore

@Test func detectsMarkdownAndCodePathsFromTerminalOutput() {
    let sample = """
    ➜ moshi-ios (feat/ui-v3) claude
    ⏺ Edit(Moshi/Features/LiveTerminalView.swift:42) +64 -22
    ⏺ Write(docs/DESIGN.md)
    ⏺ Read(文档/设计说明.md)
    See https://github.com/o/r/blob/main/README.md and http://localhost:3000/index.html and v1.2.3
    """
    let paths = TerminalFilePathDetector.extractPaths(from: sample)
    #expect(paths.contains("docs/DESIGN.md"))
    #expect(paths.contains("Moshi/Features/LiveTerminalView.swift"))
    #expect(paths.contains("文档/设计说明.md"))
    #expect(!paths.contains("/github.com/o/r/blob/main/README.md"))
    #expect(!paths.contains("3000/index.html"))
    #expect(!paths.contains("README.md"))
    #expect(TerminalFilePathDetector.isMarkdown("docs/DESIGN.md"))
    #expect(TerminalFilePathDetector.isMarkdown("文档/设计说明.md"))
    #expect(!TerminalFilePathDetector.isMarkdown("Moshi/Features/LiveTerminalView.swift"))
    #expect(TerminalFilePathDetector.isSupportedFile("Release Notes.md"))
}

@Test func resolvesRelativeAbsoluteAndHomePathsWithoutSandboxExpansion() {
    #expect(
        TerminalFilePathDetector.resolvePath("docs/DESIGN.md:12", workingDirectory: "/Users/dev/moshi-ios")
        == "/Users/dev/moshi-ios/docs/DESIGN.md"
    )
    #expect(
        TerminalFilePathDetector.resolvePath("../README.md", workingDirectory: "/Users/dev/moshi-ios/docs")
        == "/Users/dev/moshi-ios/README.md"
    )
    #expect(
        TerminalFilePathDetector.resolvePath("a/./b/../c.md", workingDirectory: "/work")
        == "/work/a/c.md"
    )
    #expect(
        TerminalFilePathDetector.resolvePath("~/a.md", workingDirectory: "/Users/dev/moshi-ios")
        == "~/a.md"
    )
    #expect(
        TerminalFilePathDetector.resolvePath("/var/log/app.json", workingDirectory: "/Users/dev/moshi-ios")
        == "/var/log/app.json"
    )
}

@Test func terminalLinksHonorDisplayColumnsAndSoftWraps() throws {
    let rows = ["中文 docs/pla", "n.HTML:42"]
    let link = TerminalLinkTarget.file("docs/plan.HTML", line: 42)
    #expect(TerminalFilePathDetector.detectLink(inViewportLines: rows, row: 0, column: 4, softWraps: [true, false]) == nil)
    #expect(TerminalFilePathDetector.detectLink(inViewportLines: rows, row: 0, column: 5, softWraps: [true, false]) == link)
    #expect(TerminalFilePathDetector.detectLink(inViewportLines: rows, row: 1, column: 0, softWraps: [true, false]) == link)
    #expect(TerminalFilePathDetector.extractLinks(from: rows.joined(separator: "\n"), softWraps: [true, false]) == [link])

    // Explicit newlines that fill the terminal width must not be joined with the next row.
    let explicitNewlineRows = ["https://example.com/help", "Next"]
    let expectedURL = try #require(URL(string: "https://example.com/help"))
    #expect(TerminalFilePathDetector.detectLink(inViewportLines: explicitNewlineRows, row: 0, column: 5, softWraps: [false, false]) == .url(expectedURL))
    #expect(TerminalFilePathDetector.detectLink(inViewportLines: explicitNewlineRows, row: 0, column: 5) == .url(expectedURL))
    #expect(TerminalFilePathDetector.extractLinks(from: explicitNewlineRows.joined(separator: "\n"), softWraps: [false, false]) == [.url(expectedURL)])
    #expect(TerminalFilePathDetector.extractLinks(from: explicitNewlineRows.joined(separator: "\n")) == [.url(expectedURL)])

    #expect(TerminalFilePathDetector.terminalCellWidth(of: "🙂") == 2)
    #expect(TerminalFilePathDetector.terminalCellWidth(of: "Ａ") == 2)
    #expect(TerminalFilePathDetector.terminalCellWidth(of: "e\u{301}") == 1)
}

@Test func terminalLinksDecodeFileURLsAndTrimWebPunctuation() throws {
    let web = try #require(URL(string: "https://example.com/docs_(v2)?key=a"))
    let input = "Open(file:///tmp/设计%20报告.HTM#L10-L20), https://example.com/docs_(v2)?key=a). src/foo.swift:42:2 log.pdf"
    #expect(TerminalFilePathDetector.extractLinks(from: input) == [
        .file("/tmp/设计 报告.HTM", line: 10), .url(web), .file("src/foo.swift", line: 42), .file("log.pdf", line: nil)
    ])
    #expect(TerminalFilePathDetector.extractLinks(from: "file:///tmp/file.md:7 results.CSV image.WEBP .env") == [
        .file("/tmp/file.md", line: 7), .file("results.CSV", line: nil), .file("image.WEBP", line: nil), .file(".env", line: nil)
    ])
    #expect(TerminalFilePathDetector.isHTML("/tmp/设计 报告.HTM"))
}
