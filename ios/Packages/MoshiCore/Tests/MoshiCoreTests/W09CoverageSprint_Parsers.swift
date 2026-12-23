import Foundation
import Testing
@testable import MoshiCore

struct W09ParserTests {
    @Test func largeToolRecordsBypassCacheWithoutLosingCounts() {
        let body = String(repeating: "+line\n", count: 16_001)
        let summary = AgentToolSummary(name: "apply_patch", input: "*** Add File: src/a.swift\ncontext\n" + body)
        #expect(summary.detail == "src/a.swift" && summary.diffTruncated)
        #expect(summary.added == 16_001 && summary.diff.count == AgentToolSummary.diffLimit)
        #expect(summary.diff[1] == AgentDiffLine(kind: .context, text: "context"))
        let raw = String(repeating: "x", count: 257)
        #expect(AgentToolSummary(name: raw, input: "fallback").detail == "fallback")
    }

    @Test func toolsAcceptAlternativePayloadShapesAndPlainText() {
        let read = AgentToolSummary(name: "Read", input: #""/src/app.swift""#)
        #expect(read.previewFilePath == "/src/app.swift")
        let notebook = AgentToolSummary(name: "NotebookEdit", input: #"{"notebook_path":"note.md","new_source":"line"}"#)
        #expect(notebook.previewFilePath == "note.md" && notebook.added == 1)
        let edit = AgentToolSummary(name: "MultiEdit", input: #"{"path":"src/a.swift","edits":[{"old_string":"old"},{"new_string":"new"}]}"#)
        #expect(edit.diff.map(\.text) == ["old", "", "", "new"])
        #expect(edit.previewFilePath == "src/a.swift")
        let question = AgentToolSummary(name: "AskUserQuestion", input: #"{"questions":[{"header":"Pick","options":["raw",{}]},{"options":["yes"]}]}"#)
        #expect(question.detail == "Pick\n1. raw\n2. \n\n1. yes")
        #expect(AgentToolSummary(name: "shell", input: "echo hi").detail == "echo hi")
        let empty = #"{"command":[]}"#
        #expect(AgentToolSummary(name: "custom", input: empty).detail == empty)
    }

    @Test func malformedMathRecoversWithoutDroppingInputOrEmittingMarkup() {
        func rendered(_ source: String) -> String {
            DiagramHTMLBuilder.mathHTML(source: source, dark: false)
        }
        #expect(rendered(#"\{\}\&\$\%"#).contains(#"<div class="math">{}&amp;$%</div>"#))
        #expect(rendered(#"x^"#).contains("<i>x</i>^"))
        #expect(rendered(#"\frac{2}"#).contains(#"\frac2"#))
        #expect(rendered(#"\unknown\!"#).contains(#"\unknown\!"#))
        let deep = String(repeating: "{", count: 34) + "<b>" + String(repeating: "}", count: 34)
        #expect(rendered(deep).contains("&lt;b&gt;"))
        #expect(!rendered(deep).contains("<b>"))
    }

    @Test func citationsRetainDistinctColumnsAndRejectInvalidRanges() {
        let overflow = String(repeating: "9", count: 30)
        let invalid = "a.swift#L0 a.swift#L4-L3 a.swift#L1-L\(overflow) a.swift:2-\(overflow)"
        #expect(FileCitationParser.extract(from: invalid).isEmpty)
        let found = FileCitationParser.extract(from: "a.swift:2:1 /repo/a.swift:2:1 a.swift:2:3 file://localhost/tmp/x%20y.swift#L1-L3")
        #expect(found.map(\.displayLabel) == ["a.swift:2", "a.swift:2", "x y.swift:1-3"])
        #expect(found.map(\.path) == ["/repo/a.swift", "a.swift", "/tmp/x y.swift"])
        #expect(Set(found.map(\.id)).count == 3)
    }

    @Test func approvalMenuRequiresMeaningfulOptionsAndNearbyCue() throws {
        let text = "Deploy\n│ ❯ 1. **Now** │\n│ 2. Later │\nEnter to confirm"
        let prompt = try #require(ApprovalChoices.numberedPrompt(text))
        #expect(prompt.title == "Deploy" && prompt.options.map(\.label) == ["Now", "Later"])
        #expect(prompt.options.first?.highlighted == true)
        #expect(ApprovalChoices.numberedPrompt("❯ 1. A\n2. B\nChoose one\nEsc to cancel")?.title == "Choose one")
        #expect(ApprovalChoices.numberedPrompt("Choose\n1. ****\n2. B") == nil)
        #expect(ApprovalChoices.numberedPrompt(text + "\nline\nline\nline") == nil)
        #expect(ApprovalChoices.numberedPrompt(String(repeating: "x", count: 16_385) + "\n" + text) == nil)
    }

    @Test func fileIconsAndMonogramsHandleUnusualNames() {
        let cases: [(String, FileTypeIconKind, FileTypeTone)] = [
            ("Makefile", .config, .neutral), ("deps.lock", .lock, .neutral), ("docs/intro.rst", .markdown, .neutral),
            ("test.zsh", .shell, .green), ("file.json", .json, .yellow), ("main.go", .go, .cyan),
            ("query.sql", .sql, .purple), ("photo.heic", .image, .pink), ("config.YML", .yaml, .red),
        ]
        for (path, kind, tone) in cases {
            #expect(FileTypeIconKind(path: path) == kind && kind.tone == tone)
        }
        #expect(ProjectIconResolver.autoMonogram(for: "  123  ").text == "1")
        #expect(FileSearchMatcher.rank(["a\\e\u{301}.md", "other.md"], query: " É.md ") == ["a\\e\u{301}.md"])
    }

    @Test func folderPackingRejectsDuplicateTargetsAndOversizedSparseFiles() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appending(path: UUID().uuidString)
        let folder = root.appending(path: "data")
        let file = folder.appending(path: "input")
        let bundle = root.appending(path: "existing")
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        try Data("original".utf8).write(to: bundle)
        try Data().write(to: file)
        #expect(throws: CocoaError.self) { try FolderBundle.pack(folder, to: bundle) }
        #expect(try Data(contentsOf: bundle) == Data("original".utf8))
        #expect(throws: MacError.self) { try FolderBundle.pack(file, to: bundle) }
        #expect(throws: MacError.self) { try FolderBundle.unpack(folder, to: root.appending(path: "out")) }
        let handle = try FileHandle(forWritingTo: file)
        try handle.truncate(atOffset: UInt64(FolderBundle.maximumBytes + 1))
        try handle.close()
        #expect(throws: MacError.server("手机文件夹传输上限为 64 MB。")) { try FolderBundle.pack(folder, to: bundle) }
        try Data(repeating: 0, count: 12).write(to: bundle)
        #expect(throws: MacError.self) { try FolderBundle.unpack(bundle, to: root.appending(path: "out")) }
    }
}
