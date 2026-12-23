import Foundation
import MoshiCore
import Testing

struct W02ChatCoreOptTests {
    private func page(_ events: [JSONValue], mode: String = "tail", before: Int = 80,
                      identity: String = "log", cursor: String = "live") -> JSONValue {
        ["available": true, "identity": .string(identity), "cursor": .string(cursor), "mode": .string(mode),
         "beforeOffset": .number(Double(before)), "events": .array(events), "state": "working", "sequence": 3]
    }

    @Test func olderPageJoinsOrphanResultWithoutRewindingNewerPaneOrModel() throws {
        var log = AgentTranscript()
        let answer: JSONValue = ["id": "answer", "kind": "assistant", "text": "answer"]
        try log.apply(page([
            ["id": "result", "kind": "result", "callID": "read", "text": "oops", "failed": true], answer,
            ["id": "model", "kind": "metadata", "model": "gpt-new"]
        ]))
        #expect(log.hasOlder)
        try log.apply(["available": true, "identity": "log", "cursor": "newest", "agent": "codex",
                       "state": "idle", "hasMore": true, "sequence": 54,
                       "events": [["id": "last", "kind": "assistant", "text": "done"]]])
        let history = page([
            ["id": "meta", "kind": "metadata", "model": "gpt-old"],
            ["id": "q", "kind": "user", "text": "question"],
            ["id": "tool", "kind": "tool", "name": "Read", "callID": "read"], answer,
        ], mode: "older", before: 20, cursor: "stale")
        try log.apply(history)
        #expect(log.entries.map(\.id) == ["q", "tool", "answer", "last"])
        #expect(log.entries[1].result == "oops" && log.entries[1].failed)
        #expect(log.entries.suffix(2).map(\.model) == ["gpt-old", "gpt-new"])
        #expect(log.currentModel == "gpt-new")
        #expect(log.cursor == "newest" && log.sequence == 54 && log.hasMore)
        #expect(log.state == "idle" && log.agent == "codex")
        let snapshot = log
        try log.apply(history)
        try log.apply(page([], mode: "older", before: 0, identity: "other"))
        #expect(log == snapshot)
        try log.apply(page([], mode: "older", before: 0))
        #expect(!log.hasOlder)
        #expect(log.entries == snapshot.entries)
        try log.apply(page([], before: 0, identity: "new"))
        try log.apply(history)
        #expect(log.entries.isEmpty && log.currentModel.isEmpty && log.identity == "new")
    }

    @Test func historyHandlesCallIDReuseAndMetadataOnlyPages() throws {
        var log = AgentTranscript()
        try log.apply(page([
            ["id": "ignored"], ["kind": "notice"], ["id": "new", "kind": "tool", "callID": "same"],
            ["id": "result", "kind": "result", "callID": "same", "text": "new output"]
        ]))
        try log.apply(page([["id": "m", "kind": "metadata", "model": "earlier"],
                            ["id": "old", "kind": "tool", "callID": "same"]], mode: "older", before: 8))
        #expect(log.entries.map(\.id) == ["old", "ignored", "new"])
        #expect(log.entries.first?.result == nil)
        #expect(log.entries.last?.result == "new output")
        #expect(log.currentModel == "earlier")
        try log.apply(page([["id": "m0", "kind": "metadata", "model": "oldest"]], mode: "older", before: 0))
        #expect(log.currentModel == "earlier")
        #expect(throws: MacError.self) { try log.apply(["available": true, "identity": "log"]) }
        #expect(throws: MacError.self) { try log.apply(["available": false]) }
        #expect(log.entries.count == 3)
    }

    @Test func trimsOnlyAtRecordBoundariesAndCanReadBeyondTwoThousand() throws {
        var log = AgentTranscript()
        let events: [JSONValue] = (0..<2_003).map { index in
            ["id": .string(String(index)), "kind": "user", "offset": .number(Double(index / 2 * 10))]
        }
        try log.apply(page(events, before: 0))
        #expect(log.beforeOffset == 10 && log.hasOlder)
        #expect(log.entries.first?.id == "2" && log.entries.count == 2_001)
        try log.apply(page(Array(events.prefix(2)), mode: "older", before: 0))
        #expect(log.entries.count == 2_003 && !log.hasOlder)
        let live: JSONValue = ["available": true, "identity": "log", "cursor": "more",
                               "events": [["id": "latest", "kind": "assistant", "offset": 20000]]]
        try log.apply(live, preservingHistory: true)
        #expect(log.entries.count == 2_004 && log.entries.first?.id == "0")
        try log.apply(live)
        #expect(log.entries.count == 2_000 && log.beforeOffset == 20)
        #expect(!log.truncated)
        let preview = AgentTranscript(previewEntries: Array(log.entries.suffix(2)), identity: log.identity)
        #expect(preview.cursor.isEmpty && preview.beforeOffset == nil)
    }

    @Test func preservingHistoryHasABoundedWindowAndKeepsAnOlderBoundary() throws {
        var log = AgentTranscript()
        let events: [JSONValue] = (0..<8_100).map { index in
            ["id": .string("history-\(index)"), "kind": .string("assistant"), "text": .string("row \(index)"),
             "offset": .number(Double(index))]
        }
        try log.apply(page(events, before: 10), preservingHistory: true)
        #expect(log.entries.count == AgentTranscript.maxPreservedHistoryRecords)
        #expect(log.entries.first?.id == "history-100")
        #expect(log.beforeOffset == 100 && log.hasOlder)
    }

    @Test func labelsTimelineAndToolGroups() throws {
        #expect(AgentTranscript.shortModelName("claude-sonnet") == "Sonnet")
        #expect(AgentTranscript.shortModelName("claude-opus-latest") == "Opus latest")
        for name in ["claude-", "gpt-", "gemini-"] { #expect(AgentTranscript.shortModelName(name) == name) }
        var log = AgentTranscript()
        try log.apply(page([
            ["id": "q", "kind": "user", "text": "  summary "],
            ["id": "t", "kind": "tool", "name": "Custom", "text": "inspect `src/a.swift:8`"],
            ["id": "notice", "kind": "notice"],
            ["id": "s", "kind": "tool", "name": "Grep", "text": #"{"path":"src/app.swift"}"#],
            ["id": "c", "kind": "tool", "text": #"{"command":["apply_patch","*** Begin Patch\n*** Add File: hello.txt\n*** End Patch"]}"#],
            ["id": "p", "kind": "tool", "text": #"{"files":["","https://example.org","ok.txt"]}"#],
            ["id": "a", "kind": "assistant", "text": .string(String(repeating: "测", count: 180))]
        ]))
        let time = Date(timeIntervalSince1970: 123)
        let first = try #require(SessionTimelineBuilder.build(transcript: log, timestampsByMessageID: ["q": time]).first)
        #expect(first.timestamp == time && first.id == "q" && first.toolCount == 4)
        #expect(first.assistantSummary == String(repeating: "测", count: 159) + "…")
        #expect(first.touchedFiles == ["src/a.swift", "src/app.swift", "hello.txt", "ok.txt"])
        let run = try #require(ChatOutline.summarizeToolRun([log.entries[1]], working: true))
        #expect(run.label == "调用 1 次工具" && run.isRunning)
        #expect(run.withSessionWorking(true) == run)
        #expect(!run.withSessionWorking(false).isRunning)
        #expect(ChatOutline.summarizeToolRun([], working: true) == nil)
        #expect(ChatOutline.toolGroups(in: [log.entries[1]], working: true).first?.isRunning == true)
        #expect(ChatOutline.specialBlocks(in: "$$ stray\n```bad`info\n$$\nx\n$$") == [.math("x")])
    }

    @Test func linksKeepEncodedPathsAndRejectAmbiguousDestinations() throws {
        func link(_ text: String) throws -> ChatLink? { ChatLink(url: try #require(URL(string: text))) }
        #expect(try link("src/App%20Main.swift#L8") == .file("src/App Main.swift"))
        #expect(try link("~/my%20file") == .file("~/my file"))
        #expect(try link("file://localhost/tmp/test.swift") == .file("/tmp/test.swift"))
        for invalid in ["//example.org/file.swift", "unknown", "moshi-chat-file://preview?path=",
                        "file://remote/tmp/test", "javascript:alert(1)", "https://x:0"] {
            #expect(try link(invalid) == nil)
        }
        let origin = try #require(URL(string: "https://localhost"))
        #expect(ChatLink(url: origin) == .localWeb(origin, port: 443))
        #expect(ChatLink.browserURL("3000/path?q=1")?.absoluteString == "http://localhost:3000/path?q=1")
        #expect(ChatLink.browserURL("file:///tmp/a") == nil)
        #expect(ChatLink.replacingOrigin(of: origin, with: origin)?.absoluteString == "https://localhost/")
        let attributed = ChatLink.markdownText("`file:///tmp/file.swift` `plain` file.txt https://example.org/page).")
        let links = attributed.runs.compactMap { $0.link }.compactMap(ChatLink.init(url:))
        #expect(links.contains(.file("/tmp/file.swift")))
        #expect(links.count == 2)
        let balanced = ChatLink.markdownText("https://example.org/a(b))). http://[::1]:8080/test]]! http://[::1]")
        #expect(balanced.runs.compactMap { $0.link?.absoluteString } == [
            "https://example.org/a(b)", "http://[::1]:8080/test", "http://[::1]"
        ])
    }

    @Test func tokenizationPreservesSpansRadicesAndHunkBoundaries() {
        func tokens(_ source: String, _ language: String) -> [CodeToken] {
            let lines = CodeHighlighter.tokenize(source, language: language)
            #expect(lines.map { $0.map(\.text).joined() }.joined(separator: "\n") == source)
            return lines.flatMap { $0 }
        }
        let values = tokens("const x: number = 0b10_10 + 0o71 + 0xf + 0x", "test.ts")
        #expect(values.filter { $0.kind == .number }.map(\.text) == ["0b10_10", "0o71", "0xf", "0"])
        #expect(tokens("let a = `foo\nbar`", "mjs").last?.kind == .string)
        #expect(tokens("var x = `raw\\`", "go").last?.kind == .string)
        #expect(tokens("SELECT 'it''s'", "psql").last?.kind == .string)
        #expect(tokens("<svg width=auto>", "svg").contains(.init(kind: .string, text: "auto")))
        #expect(tokens("a { margin-left: -2px; }", "scss").contains(.init(kind: .property, text: "margin-left")))
        #expect(tokens("type Widget = A", "tsx").contains(.init(kind: .type, text: "Widget")))
        #expect(tokens("a: 'it''s'", "yaml").last?.kind == .string)
        #expect(tokens("1", "").first?.kind == .plain)
        #expect(tokens("@@ -1 +1 @@\n?\n-x\n+y\n+z\n-w", "patch").map(\.kind)
                == [.diffHeader, .plain, .diffRemoved, .diffAdded, .diffAdded, .diffRemoved])
    }
}
