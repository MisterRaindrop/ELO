import Foundation
import Testing
import MoshiCore

struct AgentTranscriptTests {
    @Test func separateHistoryWindowKeepsTargetAndCursorWithoutChangingLiveEntries() throws {
        var live = AgentTranscript()
        let events: [JSONValue] = (1...10).map {
            ["id": .string(String($0)), "kind": "user", "offset": .number(Double($0 * 10))]
        }
        try live.apply(["available": true, "identity": "log", "mode": "tail", "cursor": "now",
                        "beforeOffset": 10, "events": .array(events)])
        var history = live.historyWindow(limit: 3, including: "8")
        #expect(history.entries.map(\.id) == ["7", "8", "9"])
        #expect(history.beforeOffset == 70)
        try history.apply(["available": true, "identity": "log", "mode": "older", "beforeOffset": 60,
                           "events": [["id": "6", "kind": "user"], ["id": "7", "kind": "user"]]])
        #expect(history.entries.map(\.id) == ["6", "7", "8", "9"])
        #expect(live.beforeOffset == 10)
        #expect(live.entries.count == 10)
        #expect(live.cursor == "now")
    }

    @Test(arguments: ["Read", "Read_File", "EDIT", "MultiEdit", "Write", "Write_File", "Replace", "NotebookEdit"])
    func previewPathSupportsTheSameFileTools(name: String) {
        let entry = AgentTranscriptEntry(["name": .string(name), "text": #"{"file_path":"/tmp/笔记 文件.md","path":"/tmp/other.swift"}"#])
        #expect(entry.previewFilePath == "/tmp/笔记 文件.md")
    }

    @Test func previewPathFollowsStructuredPrecedenceAndUpdatesWithText() {
        var entry = AgentTranscriptEntry(["name": "Edit", "text": #"{"path":"/tmp/source.swift","notebook_path":"/tmp/notes.md"}"#])
        #expect(entry.previewFilePath == "/tmp/source.swift")
        entry.text = #"{"notebook_path":"/tmp/notes.md"}"#
        #expect(entry.previewFilePath == "/tmp/notes.md")
        entry.text = #""reading /tmp/from-json.txt:42""#
        #expect(entry.previewFilePath == "/tmp/from-json.txt")
        entry.text = "reading /tmp/from-text.swift:9"
        #expect(entry.previewFilePath == "/tmp/from-text.swift")
        entry.text = #"{"file_path":"/tmp/no-preview.png","path":"/tmp/other.swift"}"#
        #expect(entry.previewFilePath == nil)
        entry.text = #"{"other":"/tmp/ignored.swift"}"#
        #expect(entry.previewFilePath == nil)
        let shell = AgentTranscriptEntry(["name": "Bash", "text": "cat /tmp/ignored.swift"])
        #expect(shell.previewFilePath == nil)
    }

    @Test func oldTranscriptCacheRecomputesPreviewAndEncodingPreservesWireKeys() throws {
        let data = Data(#"{"id":"tool","kind":"tool","text":"cat /tmp/cached.swift","name":"Read","callID":"call","model":"","result":"output","failed":false}"#.utf8)
        let decoded = try JSONDecoder().decode(AgentTranscriptEntry.self, from: data)
        #expect(decoded.previewFilePath == "/tmp/cached.swift")
        #expect(decoded.result == "output")
        let encoded = try JSONEncoder().encode(decoded)
        let fields = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        #expect(Set(fields.keys) == ["id", "kind", "text", "name", "callID", "model", "result", "failed"])
        #expect(try JSONDecoder().decode(AgentTranscriptEntry.self, from: encoded) == decoded)
    }

    private func page(_ events: [JSONValue], identity: String = "a") -> JSONValue {
        ["available": true, "identity": .string(identity), "cursor": "c", "state": "idle", "agent": "codex", "sequence": 2, "events": .array(events)]
    }
    @Test func preparedForwardOnlyPublishesNewRowsAndChangedCalls() throws {
        var log = AgentTranscript()
        let first: JSONValue = ["id": "old", "kind": "tool", "callID": "call"]
        try log.apply(page([first]))
        let forward = page([
            first, ["id": "result", "kind": "result", "callID": "call", "text": "first"],
            ["id": "new", "kind": "tool", "callID": "call"],
            ["id": "result-2", "kind": "result", "callID": "call", "text": "second"],
            ["id": "meta", "kind": "metadata", "model": "gpt-test"],
            ["id": "reply", "kind": "assistant", "text": "done"],
        ])
        let change = try #require(log.prepareForward(forward, preservingHistory: false))
        #expect(change.appended.map(\.id) == ["new", "reply"])
        #expect(change.updates[0]?.result == "first")
        #expect(change.appended.first?.result == "second")
        #expect(change.appended.last?.model == "gpt-test")
        #expect(log.entries[0].result == nil)
        var full = log
        try full.apply(forward)
        try log.applyForward(change)
        #expect(log == full)
        #expect(throws: MacError.self) { try log.applyForward(change) }
        let next = try #require(log.prepareForward(page([
            ["id": "r", "kind": "result", "callID": "call", "text": "third"]
        ]), preservingHistory: false))
        #expect(next.updates[1]?.result == "third")
        #expect(log.prepareForward(page([], identity: "rotated"), preservingHistory: false) == nil)
    }

    @Test func rollingReserveEvictsOnlySeekableWholeRecordsAndKeepsFollowingPagesIncremental() throws {
        var log = AgentTranscript()
        let events: [JSONValue] = (0..<2_000).map { i in
            ["id": .string(String(i)), "kind": "assistant", "offset": .number(Double(i / 3 * 10))]
        }
        try log.apply(["available": true, "identity": "a", "cursor": "tail", "mode": "tail", "beforeOffset": 0,
                       "events": .array(events)])
        try log.apply(page([["id": "new", "kind": "user", "offset": 7000]]),
                      preservingHistory: false, reserveForwardSpace: true)
        #expect(log.entries.first?.id == "63")
        #expect(log.beforeOffset == 210)
        let next = try #require(log.prepareForward(page([["id": "later", "kind": "user", "offset": 7020]]),
                                                  preservingHistory: false))
        try log.applyForward(next)
        #expect(log.entries.last?.id == "later")
        var old = AgentTranscript()
        try old.apply(page(events))
        try old.apply(page([["id": "new", "kind": "user"]]), preservingHistory: false, reserveForwardSpace: true)
        #expect(old.entries.count == 2_000)
    }

    @Test func indexedAppendDropsEvictedIDsAndReindexesAfterHistory() throws {
        var log = AgentTranscript()
        let events: [JSONValue] = (0..<2_000).map { ["id": .string(String($0)), "kind": "assistant"] }
        try log.apply(page(events))
        let overflow = page([["id": "new", "kind": "user"]])
        #expect(log.prepareForward(overflow, preservingHistory: false) == nil)
        try log.apply(overflow)
        try log.apply(page([events[0]]))
        #expect(log.entries.count == 2_000)
        #expect(log.entries.last?.id == "0")
        try log.apply(["available": true, "identity": "b", "cursor": "tail", "mode": "tail", "beforeOffset": 3,
                       "events": [["id": "call", "kind": "tool", "callID": "c"]]])
        try log.apply(["available": true, "identity": "b", "mode": "older", "beforeOffset": 0,
                       "events": [["id": "q", "kind": "user"]]])
        let completion = page([["id": "r", "kind": "result", "callID": "c", "text": "done"]], identity: "b")
        let update = try #require(log.prepareForward(completion, preservingHistory: true))
        #expect(update.updates[1]?.id == "call")
        try log.applyForward(update)
        #expect(log.entries[1].result == "done")
    }

    @Test func replayAndToolCompletionAreStableAndAnotherSessionResets() throws {
        var transcript = AgentTranscript()
        let tool: JSONValue = ["id": "tool", "kind": "tool", "callID": "call", "name": "Read", "text": "input"]
        try transcript.apply(page([tool])); try transcript.apply(page([tool]))
        #expect(transcript.entries.count == 1)
        try transcript.apply(page([["id": "result", "kind": "result", "callID": "call", "text": "output"]]))
        #expect(transcript.entries.count == 1); #expect(transcript.entries.first?.result == "output")
        try transcript.apply(page([["id": "new", "kind": "user", "text": "another session"]], identity: "b"))
        #expect(transcript.entries.count == 1); #expect(transcript.entries.first?.id == "new")
    }

    @Test func resultsMatchTheLatestToolAlreadySeenWithTheSameCallID() throws {
        var transcript = AgentTranscript()
        try transcript.apply(page([["id": "old", "kind": "tool", "callID": "call"]]))
        try transcript.apply(page([
            ["id": "old-result", "kind": "result", "callID": "call", "text": "first"],
            ["id": "current", "kind": "tool", "callID": "call"],
            ["id": "current-result", "kind": "result", "callID": "call", "text": "newest", "failed": true],
        ]))
        #expect(transcript.entries.map(\.id) == ["old", "current"])
        #expect(transcript.entries.map(\.result) == ["first", "newest"])
        #expect(transcript.entries.map(\.failed) == [false, true])
    }
    @Test func projectionIsBoundedAndUnavailableNeverErasesExistingMessages() throws {
        var transcript = AgentTranscript()
        try transcript.apply(page((0..<2_010).map { ["id": .string(String($0)), "kind": "user", "text": "text"] }))
        #expect(transcript.truncated); #expect(transcript.entries.count == 2_000)
        #expect(throws: MacError.self) { try transcript.apply(["available": false, "reason": "offline"]) }
        #expect(transcript.entries.count == 2_000)
    }
    @Test func assistantLabelsFollowRecordedModelChangesWithoutAddingMetadataBubbles() throws {
        var transcript = AgentTranscript()
        try transcript.apply(page([["id": "m1", "kind": "metadata", "model": "gpt-6-sol"],
                                   ["id": "a1", "kind": "assistant", "text": "first"]]))
        try transcript.apply(page([["id": "m2", "kind": "metadata", "model": "other-model"],
                                   ["id": "a2", "kind": "assistant", "text": "second"]]))
        #expect(transcript.entries.map(\.model) == ["gpt-6-sol", "other-model"])
        try transcript.apply(page([["id": "new", "kind": "assistant", "text": "new"]], identity: "new-session"))
        #expect(transcript.entries.first?.model == "")
    }

    @Test func metadataExposesCurrentModelBeforeAnyAssistantMessage() throws {
        var transcript = AgentTranscript()
        #expect(transcript.currentModel.isEmpty)
        try transcript.apply(page([["id": "m1", "kind": "metadata", "model": "gpt-6.2-sol"]]))
        #expect(transcript.currentModel == "gpt-6.2-sol")
        #expect(transcript.entries.isEmpty)
    }

    @Test func toolOnlyModelUpdateTakesPrecedenceOverAnEarlierAssistantMessage() throws {
        var transcript = AgentTranscript()
        let assistant: JSONValue = ["id": "a1", "kind": "assistant", "text": "first", "model": "gemini-4-neon-high"]
        try transcript.apply(page([assistant]))
        #expect(transcript.currentModel == "gemini-4-neon-high")
        try transcript.apply(page([["id": "m1", "kind": "metadata", "model": "gemini-4-neon-low"]]))
        try transcript.apply(page([assistant]))
        #expect(transcript.currentModel == "gemini-4-neon-low")
        #expect(transcript.entries.map(\.model) == ["gemini-4-neon-high"])
    }

    @Test(arguments: [
        ("claude-opus-5-5", "Opus 5.5"),
        ("claude-sonnet-4-5-20250929", "Sonnet 4.5"),
        ("gpt-6.2-sol", "6.2 Sol"),
        ("gemini-2.5-pro", "Gemini 2.5 Pro"),
        ("gemini-4-neon-high", "Gemini 4 Neon High"),
        ("", ""),
        (" \n\t ", ""),
        ("  custom-model  ", "custom-model"),
    ])
    func shortModelNameFormatsKnownModelsAndHandlesOtherNames(raw: String, expected: String) {
        #expect(AgentTranscript.shortModelName(raw) == expected)
    }

    @Test func shortcutsValidateWholeSequenceBeforeUseAndPathsCannotInjectCommands() throws {
        #expect(try TerminalShortcut(title: "历史", sequence: "ctrl+b,[").chords().map(\.key) == ["b", "["])
        #expect(throws: MacError.self) { try TerminalShortcut(title: "bad", sequence: "ctrl+b,rm -rf").chords() }
        #expect(throws: MacError.self) { try TerminalShortcut(title: "bad", sequence: "ctrl+ctrl+b").chords() }
        #expect(throws: MacError.self) { try TerminalShortcut.quotedPath("/tmp/file\nbad") }
        #expect(try TerminalShortcut.quotedPath("/tmp/a'b $(x)") == "'/tmp/a'\\''b $(x)'")
    }
}
