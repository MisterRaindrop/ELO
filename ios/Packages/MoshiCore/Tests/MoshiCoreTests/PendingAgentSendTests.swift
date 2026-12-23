import Testing
import MoshiCore

struct PendingAgentSendTests {
    private func entry(_ id: String, _ text: String, kind: String = "user") -> AgentTranscriptEntry {
        AgentTranscriptEntry(["id": .string(id), "kind": .string(kind), "text": .string(text)])
    }

    @Test func arrivesWhenANewUserEntryMatchesIgnoringWhitespace() {
        let before = [entry("1", "看看日志")]
        var pending = PendingAgentSend(text: "看看日志", before: before)
        #expect(pending.check(before + [entry("2", "看看日志", kind: "assistant")]) == .waiting)
        #expect(pending.check([entry("3", "别看看日志了")]) == .waiting)
        #expect(pending.check([entry("4", "看看\u{3000}日志\n")]) == .arrived)
        #expect(pending.reads == 3)
    }

    @Test func recognizesCodexBindingMarker() {
        var pending = PendingAgentSend(text: "Run tests", before: [])
        pending.unconfirmed = true
        #expect(pending.check([entry("1", "Run tests\n\n[moshi:wrong]")]) == .waiting)
        #expect(pending.check([entry("2", "Run tests\n\n[moshi:012345abcdef]")]) == .arrived)
    }

    @Test func matchesUserMessageOrMarkerClippedAtTheBridgeLimit() {
        let visiblePrefix = String(repeating: "a", count: 23_998) + "🧪"
        var long = PendingAgentSend(text: visiblePrefix + " clipped", before: [])
        #expect(long.check([entry("1", visiblePrefix)]) == .arrived)

        let nearLimit = String(repeating: "a", count: 23_990)
        var partialMarker = PendingAgentSend(text: nearLimit, before: [])
        #expect(partialMarker.check([entry("2", nearLimit + "\n\n[moshi:a")]) == .arrived)
    }

    @Test func unconfirmedGoesBackAfterEnoughReads() {
        var pending = PendingAgentSend(text: "重跑测试", before: [])
        pending.unconfirmed = true
        for _ in 1..<PendingAgentSend.unconfirmedReads { #expect(pending.check([]) == .waiting) }
        #expect(pending.check([]) == .handBack)
        #expect(pending.reads == PendingAgentSend.unconfirmedReads)
    }

    @Test func confirmedWithoutEchoDropsAndBlankTextMatchesNothing() {
        var confirmed = PendingAgentSend(text: "/compact", before: [])
        var blank = PendingAgentSend(text: "\n\t", before: [])
        for _ in 1..<PendingAgentSend.confirmedReads {
            #expect(confirmed.check([]) == .waiting)
            #expect(blank.check([entry("1", "hello")]) == .waiting)
        }
        #expect(confirmed.check([]) == .drop)
        #expect(blank.check([entry("1", "hello")]) == .drop)
    }
}
