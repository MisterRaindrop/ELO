import MoshiCore
import Testing

struct TranscriptRecordWindowTests {
    private func event(_ index: Int, offset: Int) -> JSONValue {
        ["id": .string(String(index)), "kind": "assistant", "offset": .number(Double(offset))]
    }

    @Test func searchWindowAlignsItsFirstBubbleToTheStartOfTheJSONLRecord() throws {
        var transcript = AgentTranscript()
        try transcript.apply(["available": true, "identity": "log", "mode": "tail", "cursor": "live",
                              "beforeOffset": 5000, "events": []])
        let events = (0..<2124).map { event($0, offset: 100 + $0 / 2) }
        try transcript.apply(["available": true, "identity": "log", "mode": "older", "beforeOffset": 100,
                              "events": .array(events)])
        var window = transcript.historyWindow(limit: 2_000, including: "1001")
        #expect(window.entries.count == 2_000)
        #expect(window.entries.first?.id == "0")
        #expect(window.entries[1001].id == "1001")
        #expect(window.beforeOffset == 100)
        try window.apply(["available": true, "identity": "log", "mode": "older", "beforeOffset": 0,
                          "events": .array([event(-1, offset: 0)])])
        #expect(window.entries.prefix(3).map(\.id) == ["-1", "0", "1"])
        #expect(!window.hasOlder)
        let later = transcript.historyWindow(limit: 10, including: "12")
        #expect(later.beforeOffset == 103)
        #expect(later.entries.first?.id == "6")
    }

    @Test func oversizedFirstRecordCanBeReadToTheBeginningWithoutAnInvalidOffset() throws {
        var transcript = AgentTranscript()
        let events = (0..<25).map { event($0, offset: 0) }
        try transcript.apply(["available": true, "identity": "log", "mode": "tail", "cursor": "live",
                              "beforeOffset": 0, "events": .array(events)])
        var window = transcript.historyWindow(limit: 5, including: "24")
        #expect(window.entries.last?.id == "24")
        #expect(window.hasOlder && window.beforeOffset == 0)
        var found = Set(window.entries.map(\.id))
        while window.hasOlder {
            let previous = try #require(window.earlierRecordWindow(limit: 5))
            #expect(previous.entries.count <= 5)
            #expect(previous.beforeOffset == 0)
            #expect(previous.cursor == "live")
            let oldCount = found.count
            found.formUnion(previous.entries.map(\.id))
            try #require(found.count > oldCount)
            window = previous
        }
        #expect(found.count == 25)
        #expect(window.entries.first?.id == "0")
        #expect(window.earlierRecordWindow() == nil)
    }

    @Test func oversizedRecordInPreservedLiveWindowKeepsItsLocalPrefix() throws {
        let count = AgentTranscript.maxPreservedHistoryRecords + 10
        let events = (0..<count).map { event($0, offset: 0) }
        var transcript = AgentTranscript()
        try transcript.apply(["available": true, "identity": "log", "mode": "tail", "cursor": "live",
                              "beforeOffset": 0, "events": .array(events)], preservingHistory: true)
        #expect(transcript.entries.count == AgentTranscript.maxPreservedHistoryRecords)
        #expect(transcript.hasEarlierInRecord)
        #expect(transcript.earlierRecordWindow()?.entries.first?.id == "0")
        #expect(transcript.historyWindow(limit: 3, including: "3").entries.contains { $0.id == "3" })
    }

    @Test func remotePageBeforeAnOversizedRecordKeepsTheLocalPrefixInOrder() throws {
        var transcript = AgentTranscript()
        let events = (0..<25).map { event($0, offset: 50) }
        try transcript.apply(["available": true, "identity": "log", "mode": "tail", "cursor": "live",
                              "beforeOffset": 50, "events": .array(events)])
        var window = transcript.historyWindow(limit: 5, including: "24")
        #expect(window.hasEarlierInRecord)
        try window.apply(["available": true, "identity": "log", "mode": "older", "beforeOffset": 0,
                          "events": .array([event(-1, offset: 0)])])
        #expect(!window.hasOlder)
        #expect(window.entries.map(\.id) == (-1..<25).map(String.init))
        #expect(window.historyWindow(limit: 5, including: "24").beforeOffset == 50)
    }
}
